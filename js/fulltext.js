/**
 * Pure-Browser Full-Text Article Extractor
 * 1. Fetches raw HTML via CORS proxy waterfall & extracts main article content (Readability-style DOM scoring)
 * 2. Falls back to Jina Reader (r.jina.ai) Markdown extraction if direct HTML fetch is blocked or JS-rendered
 * 3. Caches extracted HTML in IndexedDB for instant repeat access
 */

import { fetchHtmlViaProxy, sanitizeArticleHtml } from './rss-fetcher.js';
import { getFullTextCache, setFullTextCache } from './storage.js';

const NEGATIVE_RE =
  /(?:^|[\s_-])(comment|comments|combx|disqus|footer|site-header|navbar|menu|nav|pager|pagination|popup|related|remark|share|social|sidebar|skyscraper|sponsor|subscribe|newsletter|advert|ads|banner|breadcrumb|cookie|consent|recommend|trending|author-box|post-nav|tag-list|widget|modal|overlay)(?:$|[\s_-])/i;

const POSITIVE_RE =
  /article|body|content|entry|hentry|main|page|post|text|blog|story|markdown|prose|field-name-body|article-detail|news-content|post-body|entry-content|article-content|article-body/i;

const PRIORITY_SELECTORS = [
  '[itemprop="articleBody"]',
  'article .entry-content',
  'article .post-content',
  'article .article-content',
  'article .article-body',
  '.markdown-body',
  '.entry-content',
  '.post-content',
  '.article-content',
  '.article-body',
  '.field-name-body',
  '.news-content',
  '.post-body',
  '.available-content', // Substack
  'article',
  'main',
];

/**
 * Heuristic: returns true if the RSS content looks like a short excerpt rather than a full post.
 */
export function isLikelyExcerpt(article) {
  if (!article || !article.link) return false;
  const div = document.createElement('div');
  div.innerHTML = article.contentHtml || '';
  const text = (div.textContent || '').replace(/\s+/g, ' ').trim();
  if (text.length < 480) return true;
  if (/(read more|continue reading|閱讀更多|繼續閱讀|查看全文|點擊閱讀|\[…\]|\.\.\.)$/i.test(text)) {
    return true;
  }
  return false;
}

/**
 * Fetch and extract full article HTML (with IndexedDB cache).
 */
export async function fetchFullArticle(article, options = {}) {
  const { forceRefresh = false, customProxyUrl = '', timeoutMs = 14000, signal = null } = options;

  if (!article || !article.link) {
    throw new Error('此文章沒有原始網頁連結，無法載入全文。');
  }

  if (!forceRefresh) {
    const cached = await getFullTextCache(article.id);
    if (cached && cached.html) {
      return { html: cached.html, source: 'cache' };
    }
  }

  let extractedHtml = '';
  let source = '';
  let firstError = null;

  // Strategy 1: Direct HTML via CORS proxy + Readability DOM extraction
  try {
    const { html, proxyUsed } = await fetchHtmlViaProxy(article.link, {
      customProxyUrl,
      timeoutMs,
      signal,
    });
    const candidate = extractMainContentFromHtml(html, article.link);
    if (candidate && getPlainLength(candidate) >= 220) {
      extractedHtml = candidate;
      source = `proxy:${proxyUsed}`;
    } else {
      firstError = new Error('網頁主文內容過短（可能需要 JS 渲染或受防護）');
    }
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    firstError = err;
  }

  // Strategy 2: Fallback to Jina Reader (handles JS-rendered & Cloudflare-guarded sites)
  if (!extractedHtml) {
    try {
      const mdHtml = await fetchViaJinaReader(article.link, timeoutMs, signal);
      if (mdHtml && getPlainLength(mdHtml) >= 120) {
        extractedHtml = mdHtml;
        source = 'jina-reader';
      }
    } catch (jinaErr) {
      if (jinaErr.name === 'AbortError') throw jinaErr;
      throw new Error(
        `載入完整內容失敗：${firstError ? firstError.message : jinaErr.message}`
      );
    }
  }

  if (!extractedHtml) {
    throw new Error('無法從原文頁面擷取正文，建議直接點擊「開啟原文」閱讀。');
  }

  await setFullTextCache(article.id, extractedHtml);
  return { html: extractedHtml, source };
}

// ---------------- DOM Readability-style Extractor ----------------

function extractMainContentFromHtml(rawHtml, pageUrl) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, 'text/html');

  // Unwrap <noscript> containing lazy-loaded <img> before stripping noscript
  doc.querySelectorAll('noscript').forEach((ns) => {
    const inner = ns.textContent || ns.innerHTML || '';
    if (inner.includes('<img')) {
      const span = doc.createElement('span');
      span.innerHTML = inner;
      const img = span.querySelector('img');
      if (img) {
        ns.replaceWith(img);
        return;
      }
    }
    ns.remove();
  });

  // Fix common lazy-loaded image attributes before scoring/sanitizing
  doc.querySelectorAll('img').forEach((img) => {
    const lazySrc =
      img.getAttribute('data-src') ||
      img.getAttribute('data-original') ||
      img.getAttribute('data-lazy-src') ||
      img.getAttribute('data-actualsrc') ||
      img.getAttribute('data-url');
    const curSrc = img.getAttribute('src') || '';
    if (lazySrc && (!curSrc || curSrc.startsWith('data:') || curSrc.includes('placeholder') || curSrc.includes('blank'))) {
      img.setAttribute('src', lazySrc);
    }
    // Fallback to first URL in srcset if src missing
    if (!img.getAttribute('src') && img.getAttribute('srcset')) {
      const firstSrc = img.getAttribute('srcset').split(',')[0]?.trim().split(/\s+/)[0];
      if (firstSrc) img.setAttribute('src', firstSrc);
    }
  });

  // Remove obvious non-content chrome
  doc
    .querySelectorAll(
      'script, style, link, meta, svg, canvas, iframe, form, nav, footer, aside, button, input, select, textarea, [aria-hidden="true"], [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"]'
    )
    .forEach((el) => el.remove());

  // Strip noise blocks by class/id pattern (skipping body/html/main/article and containers wrapping them)
  doc.querySelectorAll('div, section, ul, ol, header, p').forEach((el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'article' || tag === 'main' || tag === 'body') return;
    if (el.querySelector('article, main')) return;
    const ident = `${el.className || ''} ${el.id || ''}`;
    if (!ident.trim()) return;
    if (NEGATIVE_RE.test(ident) && !POSITIVE_RE.test(ident)) {
      const textLen = (el.textContent || '').trim().length;
      if (textLen < 900) {
        el.remove();
      }
    }
  });

  // Try priority semantic selectors first
  let bestNode = null;
  let bestScore = 0;

  for (const sel of PRIORITY_SELECTORS) {
    const matches = Array.from(doc.querySelectorAll(sel));
    for (const el of matches) {
      const score = scoreContainer(el) * 1.25;
      if (score > bestScore) {
        bestScore = score;
        bestNode = el;
      }
    }
  }

  // Also score general containers in case site uses non-standard markup
  const candidates = Array.from(doc.querySelectorAll('div, section, td'));
  for (const el of candidates) {
    if (el.querySelectorAll('p, pre, blockquote').length < 2) continue;
    const score = scoreContainer(el);
    if (score > bestScore) {
      bestScore = score;
      bestNode = el;
    }
  }

  if (!bestNode) return '';

  // Remove duplicate leading H1 (we already render the article title in the header)
  const clone = bestNode.cloneNode(true);
  const firstH1 = clone.querySelector('h1');
  if (firstH1 && clone.firstElementChild === firstH1) {
    firstH1.remove();
  }

  return sanitizeArticleHtml(clone.innerHTML, pageUrl);
}

function scoreContainer(el) {
  const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
  if (text.length < 150) return 0;

  // Penalize high link density (typical of navigation or post lists)
  const links = Array.from(el.querySelectorAll('a'));
  const linkTextLen = links.reduce((sum, a) => sum + (a.textContent || '').trim().length, 0);
  const linkDensity = linkTextLen / Math.max(text.length, 1);
  if (linkDensity > 0.55) return 0;

  // Count substantial paragraphs
  const paragraphs = Array.from(el.querySelectorAll('p, pre, blockquote, li'));
  let score = 0;
  for (const p of paragraphs) {
    const pt = (p.textContent || '').trim();
    if (pt.length < 25) continue;
    const commas = (pt.match(/[,，。！？.!?;；]/g) || []).length;
    score += 1 + commas * 1.5 + Math.min(pt.length / 80, 6);
  }

  // Fallback for sites that put text directly inside <div><br><br></div>
  if (score === 0) {
    const commas = (text.match(/[,，。！？.!?;；]/g) || []).length;
    score = commas * 1.2 + Math.min(text.length / 120, 15);
  }

  // Class/ID weight boost
  const ident = `${el.className || ''} ${el.id || ''}`;
  if (POSITIVE_RE.test(ident)) score *= 1.35;
  if (NEGATIVE_RE.test(ident)) score *= 0.4;

  // Apply link density penalty
  score *= 1 - linkDensity * 0.8;

  return score;
}

// ---------------- Jina Reader Fallback (Markdown -> Clean HTML) ----------------

async function fetchViaJinaReader(pageUrl, timeoutMs = 15000, externalSignal = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    externalSignal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const url = `https://r.jina.ai/${pageUrl}`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'text/plain',
      },
    });
    if (!res.ok) throw new Error(`Jina Reader HTTP ${res.status}`);
    const text = await res.text();
    const mdMarker = 'Markdown Content:';
    const idx = text.indexOf(mdMarker);
    const markdown = idx !== -1 ? text.slice(idx + mdMarker.length).trim() : text.trim();
    const html = simpleMarkdownToHtml(markdown);
    return sanitizeArticleHtml(html, pageUrl);
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderInlineMarkdown(line) {
  let out = escapeHtml(line);
  // Images: ![alt](url)
  out = out.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, '<img src="$2" alt="$1" />');
  // Links: [text](url)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  // Inline code
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  // Bold
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Italic
  out = out.replace(/(^|\s)\*([^*]+)\*(?=\s|$|[.,!?])/g, '$1<em>$2</em>');
  return out;
}

function simpleMarkdownToHtml(md) {
  const lines = md.split(/\r?\n/);
  const blocks = [];
  let inCode = false;
  let codeLines = [];
  let listItems = [];

  function flushList() {
    if (listItems.length) {
      blocks.push(`<ul>${listItems.map((li) => `<li>${renderInlineMarkdown(li)}</li>`).join('')}</ul>`);
      listItems = [];
    }
  }

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();

    if (/^```/.test(line.trim())) {
      flushList();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        inCode = false;
        blocks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      }
      continue;
    }

    if (inCode) {
      codeLines.push(rawLine);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      flushList();
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flushList();
      const level = Math.min(Math.max(headingMatch[1].length, 2), 6);
      blocks.push(`<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
      continue;
    }

    const listMatch = trimmed.match(/^[-*+]\s+(.+)$/) || trimmed.match(/^\d+\.\s+(.+)$/);
    if (listMatch) {
      listItems.push(listMatch[1]);
      continue;
    }

    flushList();

    if (trimmed.startsWith('>')) {
      blocks.push(`<blockquote><p>${renderInlineMarkdown(trimmed.replace(/^>\s?/, ''))}</p></blockquote>`);
      continue;
    }

    if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
      blocks.push('<hr />');
      continue;
    }

    blocks.push(`<p>${renderInlineMarkdown(trimmed)}</p>`);
  }

  flushList();
  return blocks.join('\n');
}

function getPlainLength(html) {
  const div = document.createElement('div');
  div.innerHTML = html;
  return (div.textContent || '').replace(/\s+/g, ' ').trim().length;
}
