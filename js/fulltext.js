/**
 * Pure-Browser Full-Text Article Extractor (Multi-Tier Waterfall)
 * 0. Custom CORS proxy (if user configured one) + Readability DOM extraction
 * 1. Direct WordPress REST API (/wp-json/wp/v2/posts) — instant, native full HTML + images, zero proxy needed
 * 2. Jina Reader (r.jina.ai) — fast CORS-enabled full-text Markdown extraction (works on JS-rendered & Cloudflare sites)
 * 3. Public CORS proxy waterfall + Readability DOM extraction fallback
 * 4. IndexedDB cache for instant repeat opens
 */

import { fetchHtmlViaProxy, sanitizeArticleHtml } from './rss-fetcher.js?v=20261217b';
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
  if (text.length < 900) return true;
  if (
    /(read more|continue reading|閱讀更多|繼續閱讀|查看全文|點擊閱讀|\[…\]|\.\.\.|…|appeared first on .+\.?)$/i.test(
      text
    )
  ) {
    return true;
  }
  const blockCount = div.querySelectorAll('p, h2, h3, li, blockquote, pre').length;
  if (blockCount < 3) return true;
  return false;
}

/**
 * Fetch and extract full article HTML (with IndexedDB cache).
 */
export async function fetchFullArticle(article, options = {}) {
  const { forceRefresh = false, customProxyUrl = '', timeoutMs = 15000, signal = null } = options;

  if (!article || !article.link) {
    throw new Error('此文章沒有原始網頁連結，無法載入全文。');
  }

  if (!forceRefresh) {
    const cached = await getFullTextCache(article.id);
    if (cached && cached.html) {
      return { html: cached.html, source: 'cache' };
    }
  }

  const errors = [];
  let extractedHtml = '';
  let source = '';

  // Tier 0: User's own Custom Proxy (highest priority if configured)
  if (customProxyUrl && customProxyUrl.trim()) {
    try {
      const { html } = await fetchHtmlViaProxy(article.link, {
        customProxyUrl,
        timeoutMs,
        signal,
      });
      const candidate = extractMainContentFromHtml(html, article.link);
      if (candidate && getPlainLength(candidate) >= 200) {
        extractedHtml = candidate;
        source = 'proxy:custom';
      }
    } catch (err) {
      if (err.name === 'AbortError' && signal && signal.aborted) throw err;
      errors.push(`自訂代理: ${err.message}`);
    }
  }

  // Tier 1: Direct WordPress REST API (fast, CORS-enabled on many tech blogs like kocpc / newmobilelife)
  if (!extractedHtml) {
    try {
      const wpHtml = await tryWordPressRestApi(article.link, signal);
      if (wpHtml && getPlainLength(wpHtml) >= 180) {
        extractedHtml = wpHtml;
        source = 'wordpress-api';
      }
    } catch (err) {
      if (err.name === 'AbortError' && signal && signal.aborted) throw err;
      // Non-WordPress sites are expected to miss here; keep quiet unless all fail
    }
  }

  // Tier 2a: Jina Reader HTML (X-Return-Format: html) + Readability DOM extraction
  // Preserves embedded X/Twitter videos, YouTube/Vimeo/Bilibili iframes, <video>, and original formatting!
  if (!extractedHtml) {
    try {
      const rawHtml = await fetchHtmlViaJinaReader(article.link, timeoutMs, signal);
      const candidate = extractMainContentFromHtml(rawHtml, article.link);
      if (candidate && getPlainLength(candidate) >= 180) {
        extractedHtml = candidate;
        source = 'jina-html';
      }
    } catch (err) {
      if (err.name === 'AbortError' && signal && signal.aborted) throw err;
      // Fall through cleanly to Jina Markdown
    }
  }

  // Tier 2b: Jina Reader Markdown fallback (handles edge sites whose DOM doesn't score well in Readability)
  if (!extractedHtml) {
    try {
      const mdHtml = await fetchViaJinaReader(article.link, timeoutMs, signal);
      if (mdHtml && getPlainLength(mdHtml) >= 120) {
        extractedHtml = mdHtml;
        source = 'jina-reader';
      } else {
        errors.push('Jina Reader 回傳正文過短');
      }
    } catch (err) {
      if (err.name === 'AbortError' && signal && signal.aborted) throw err;
      errors.push(`Jina Reader: ${err.message}`);
    }
  }

  // Tier 3: Public CORS Proxy + Readability DOM Extractor fallback
  if (!extractedHtml && !(customProxyUrl && customProxyUrl.trim())) {
    try {
      const { html, proxyUsed } = await fetchHtmlViaProxy(article.link, {
        customProxyUrl: '',
        timeoutMs: 8000,
        signal,
      });
      const candidate = extractMainContentFromHtml(html, article.link);
      if (candidate && getPlainLength(candidate) >= 200) {
        extractedHtml = candidate;
        source = `proxy:${proxyUsed}`;
      } else {
        errors.push('代理回傳頁面無法辨識主文');
      }
    } catch (err) {
      if (err.name === 'AbortError' && signal && signal.aborted) throw err;
      errors.push(err.message);
    }
  }

  if (!extractedHtml) {
    const detail = errors.length ? `（${errors.slice(0, 2).join('；')}）` : '';
    throw new Error(`無法擷取完整內容${detail}，請點擊「開啟原文」閱讀。`);
  }

  await setFullTextCache(article.id, extractedHtml);
  return { html: extractedHtml, source };
}

// ---------------- Tier 1: Direct WordPress REST API ----------------

async function tryWordPressRestApi(pageUrl, externalSignal = null) {
  let u;
  try {
    u = new URL(pageUrl);
  } catch {
    return '';
  }

  const origin = u.origin;
  const path = u.pathname.replace(/\/+$/, '');
  const apiUrls = [];

  // Pattern A: /archives/707409 or /?p=707409 (very common on TW/JP WordPress sites like kocpc)
  const archivesMatch = path.match(/\/archives\/(\d+)$/);
  const pParam = u.searchParams.get('p');
  const postId = archivesMatch ? archivesMatch[1] : pParam && /^\d+$/.test(pParam) ? pParam : null;

  if (postId) {
    apiUrls.push(`${origin}/wp-json/wp/v2/posts/${postId}`);
  } else {
    // Pattern B: slug-based URL like /2026/12/16/some-article-slug/
    const segments = path.split('/').filter(Boolean);
    const lastSeg = segments[segments.length - 1];
    if (lastSeg && !/^\d+$/.test(lastSeg) && !lastSeg.includes('.')) {
      apiUrls.push(`${origin}/wp-json/wp/v2/posts?slug=${encodeURIComponent(lastSeg)}&_fields=content`);
    }
  }

  if (apiUrls.length === 0) return '';

  for (const apiUrl of apiUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const onAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        throw new DOMException('Aborted', 'AbortError');
      }
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const res = await fetch(apiUrl, { signal: controller.signal });
      if (!res.ok) continue;
      const data = await res.json();
      const post = Array.isArray(data) ? data[0] : data;
      const rawHtml = post?.content?.rendered || '';
      if (rawHtml && rawHtml.length > 180) {
        return cleanWordPressHtml(rawHtml, pageUrl);
      }
    } catch (err) {
      if (err.name === 'AbortError' && externalSignal && externalSignal.aborted) throw err;
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
    }
  }

  return '';
}

function cleanWordPressHtml(rawHtml, pageUrl) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${rawHtml}</div>`, 'text/html');
  const root = doc.body.firstElementChild;
  if (!root) return sanitizeArticleHtml(rawHtml, pageUrl);

  // Repair lazy-loaded images inside WP content
  root.querySelectorAll('img').forEach((img) => {
    const lazySrc =
      img.getAttribute('data-src') ||
      img.getAttribute('data-original') ||
      img.getAttribute('data-lazy-src') ||
      img.getAttribute('data-actualsrc');
    const curSrc = img.getAttribute('src') || '';
    if (lazySrc && (!curSrc || curSrc.startsWith('data:') || curSrc.includes('placeholder') || curSrc.includes('blank'))) {
      img.setAttribute('src', lazySrc);
    }
  });

  // Strip inline ad containers that WP themes sometimes inject into content.rendered
  root.querySelectorAll('.adsbygoogle, .code-block, .sharedaddy, .jp-relatedposts, ins').forEach((el) => el.remove());

  return sanitizeArticleHtml(root.innerHTML, pageUrl);
}

// ---------------- Tier 2: Jina Reader (HTML + Markdown) ----------------

async function fetchHtmlViaJinaReader(pageUrl, timeoutMs = 15000, externalSignal = null) {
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
        'X-Return-Format': 'html',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    if (!html || html.trim().length < 300) throw new Error('HTML 內容過短');
    return html;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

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
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const mdMarker = 'Markdown Content:';
    const idx = text.indexOf(mdMarker);
    let markdown = idx !== -1 ? text.slice(idx + mdMarker.length).trim() : text.trim();
    markdown = cleanJinaMarkdown(markdown);
    const html = simpleMarkdownToHtml(markdown);
    return sanitizeArticleHtml(html, pageUrl);
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

/**
 * Clean up Jina Reader Markdown noise:
 * - Strip site navbar boilerplate appearing before the main `# Title` heading
 * - Remove empty/icon-only markdown links `[](https://... "Title")` (social share buttons, nav icons)
 * - Remove common ad/cookie/legal footer boilerplate
 */
function cleanJinaMarkdown(md) {
  let text = md;

  // 1. If there is a top-level `# Heading` in the first 45% of the doc preceded by nav clutter, slice past it
  const h1Match = text.match(/(?:^|\n)#\s+[^\n]+\n+/);
  if (h1Match && h1Match.index > 80 && h1Match.index < text.length * 0.45) {
    const before = text.slice(0, h1Match.index);
    // Confirm the preamble looks like site nav (multiple markdown links / short lines)
    const linkCount = (before.match(/\]\(https?:\/\//g) || []).length;
    if (linkCount >= 4) {
      text = text.slice(h1Match.index + h1Match[0].length);
    }
  }

  // 2. Strip empty/icon-only markdown links like [](https://twitter.com/intent/tweet?... "X")
  text = text.replace(/\[\s*\]\((?:https?:\/\/|mailto:|#)[^)\n]*\)/g, '');

  // 3. Remove lines that are purely standalone "Share" / social widget labels or ad/cookie notices
  const lines = text.split(/\r?\n/);
  const cleanedLines = [];
  for (const line of lines) {
    const trimmed = line.trim();
    // Stop before Raptive / copyright / terms footer boilerplate near the end
    if (
      cleanedLines.length > 8 &&
      /^(A Raptive Partner Site|Do not sell or share my personal information|Information from your device can be used to personalize your ad experience|This Service is protected by copyright)/i.test(
        trimmed
      )
    ) {
      break;
    }
    if (/^(Share|Tweet|Copy Link|Print)$/i.test(trimmed)) {
      continue;
    }
    cleanedLines.push(line);
  }

  return cleanedLines.join('\n').trim();
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderInlineMarkdown(line) {
  // Strip any leftover empty markdown links [](url "optional title") before escaping
  let cleaned = line.replace(/\[\s*\]\((?:https?:\/\/|mailto:|#)[^)\n]*\)/g, '');
  let out = escapeHtml(cleaned);

  // Linked images: [![alt](imgUrl "title")](linkUrl "title")
  out = out.replace(
    /\[!\[([^\]]*)\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/g,
    '<a href="$3" target="_blank" rel="noopener noreferrer"><img src="$2" alt="$1" /></a>'
  );
  // Standalone images: ![alt](url "optional title")
  out = out.replace(
    /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/g,
    '<img src="$2" alt="$1" />'
  );
  // Links: [text](url "optional title")
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  );
  // Inline code
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  // Bold
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Italic
  out = out.replace(/(^|\s)\*([^*]+)\*(?=\s|$|[.,!?，。！？])/g, '$1<em>$2</em>');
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

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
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

    // Setext headings (Title\n=== or ---)
    const nextTrimmed = (lines[i + 1] || '').trim();
    if (/^===+$/.test(nextTrimmed)) {
      flushList();
      blocks.push(`<h2>${renderInlineMarkdown(trimmed)}</h2>`);
      i++;
      continue;
    }
    if (/^---+$/.test(nextTrimmed) && trimmed.length < 120) {
      flushList();
      blocks.push(`<h3>${renderInlineMarkdown(trimmed)}</h3>`);
      i++;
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

    const rendered = renderInlineMarkdown(trimmed).trim();
    if (rendered) {
      blocks.push(`<p>${rendered}</p>`);
    }
  }

  flushList();
  return blocks.join('\n');
}

// ---------------- Tier 3: DOM Readability-style Extractor ----------------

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
    if (!img.getAttribute('src') && img.getAttribute('srcset')) {
      const firstSrc = img.getAttribute('srcset').split(',')[0]?.trim().split(/\s+/)[0];
      if (firstSrc) img.setAttribute('src', firstSrc);
    }
  });

  // Remove obvious non-content chrome (keep <iframe> so safe video/X embeds survive into sanitizer!)
  doc
    .querySelectorAll(
      'script, style, link, meta, svg, canvas, form, nav, footer, aside, button, input, select, textarea, [aria-hidden="true"], [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"]'
    )
    .forEach((el) => el.remove());

  // Strip noise blocks by class/id pattern (never remove containers wrapping main/article or real embeds!)
  doc.querySelectorAll('div, section, ul, ol, header, p').forEach((el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'article' || tag === 'main' || tag === 'body') return;
    if (
      el.querySelector(
        'article, main, iframe[data-tweet-id], iframe[src*="twitter.com"], iframe[src*="youtube"], iframe[src*="vimeo"], iframe[src*="bilibili"], blockquote.twitter-tweet, video'
      )
    ) {
      return;
    }
    const ident = `${el.className || ''} ${el.id || ''}`;
    if (!ident.trim()) return;
    if (NEGATIVE_RE.test(ident) && !POSITIVE_RE.test(ident)) {
      const textLen = (el.textContent || '').trim().length;
      if (textLen < 900) {
        el.remove();
      }
    }
  });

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

  const links = Array.from(el.querySelectorAll('a'));
  const linkTextLen = links.reduce((sum, a) => sum + (a.textContent || '').trim().length, 0);
  const linkDensity = linkTextLen / Math.max(text.length, 1);
  if (linkDensity > 0.55) return 0;

  const paragraphs = Array.from(el.querySelectorAll('p, pre, blockquote, li'));
  let score = 0;
  for (const p of paragraphs) {
    const pt = (p.textContent || '').trim();
    if (pt.length < 25) continue;
    const commas = (pt.match(/[,，。！？.!?;；]/g) || []).length;
    score += 1 + commas * 1.5 + Math.min(pt.length / 80, 6);
  }

  if (score === 0) {
    const commas = (text.match(/[,，。！？.!?;；]/g) || []).length;
    score = commas * 1.2 + Math.min(text.length / 120, 15);
  }

  const ident = `${el.className || ''} ${el.id || ''}`;
  if (POSITIVE_RE.test(ident)) score *= 1.35;
  if (NEGATIVE_RE.test(ident)) score *= 0.4;

  score *= 1 - linkDensity * 0.8;

  return score;
}

function getPlainLength(html) {
  const div = document.createElement('div');
  div.innerHTML = html;
  return (div.textContent || '').replace(/\s+/g, ' ').trim().length;
}
