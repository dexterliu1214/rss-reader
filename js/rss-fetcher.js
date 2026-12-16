/**
 * Pure-Browser RSS / Atom Fetcher, Multi-Proxy Waterfall & HTML Sanitizer
 */

const BUILTIN_PROXIES = [
  {
    name: 'rss2json',
    type: 'rss2json',
    buildUrl: (url) => `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}`,
  },
  {
    name: 'allorigins',
    type: 'raw',
    buildUrl: (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  },
  {
    name: 'allorigins-json',
    type: 'allorigins-json',
    buildUrl: (url) => `https://api.allorigins.win/get?url=${encodeURIComponent(url)}`,
  },
  {
    name: 'codetabs',
    type: 'raw',
    buildUrl: (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
  },
];

// Session-level health scores to prefer fast, working proxies automatically
const proxyHealth = new Map([
  ['rss2json', 3],
  ['allorigins', 0],
  ['allorigins-json', -1],
  ['codetabs', -1],
]);

function getOrderedProxies(customProxyUrl) {
  const list = [];
  if (customProxyUrl && customProxyUrl.trim()) {
    const trimmed = customProxyUrl.trim();
    list.push({
      name: 'custom',
      type: 'raw',
      buildUrl: (url) =>
        trimmed.includes('{url}')
          ? trimmed.replace('{url}', encodeURIComponent(url))
          : `${trimmed}${encodeURIComponent(url)}`,
    });
  }
  const sorted = [...BUILTIN_PROXIES].sort(
    (a, b) => (proxyHealth.get(b.name) || 0) - (proxyHealth.get(a.name) || 0)
  );
  return [...list, ...sorted];
}

async function fetchWithTimeout(url, timeoutMs = 12000, acceptHeader = null, externalSignal = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept:
          acceptHeader ||
          'application/rss+xml, application/atom+xml, application/xml, text/xml, application/json, */*',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Fetch an arbitrary web page (HTML) via raw CORS proxies with fallback.
 */
export async function fetchHtmlViaProxy(pageUrl, options = {}) {
  const { customProxyUrl = '', timeoutMs = 8000, signal = null } = options;
  const proxies = getOrderedProxies(customProxyUrl).filter(
    (p) => p.type === 'raw' || p.type === 'allorigins-json'
  );
  const errors = [];

  for (const proxy of proxies) {
    if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const targetUrl = proxy.buildUrl(pageUrl);
      const raw = await fetchWithTimeout(
        targetUrl,
        proxy.name === 'custom' ? Math.max(timeoutMs, 12000) : timeoutMs,
        proxy.type === 'allorigins-json'
          ? 'application/json, */*'
          : 'text/html, application/xhtml+xml, */*',
        signal
      );
      const html = proxy.type === 'allorigins-json' ? JSON.parse(raw)?.contents || '' : raw;
      if (!html || html.trim().length < 200) {
        throw new Error('回傳內容過短');
      }
      if (proxy.name !== 'custom') {
        proxyHealth.set(proxy.name, Math.min((proxyHealth.get(proxy.name) || 0) + 1, 10));
      }
      return { html, proxyUsed: proxy.name };
    } catch (err) {
      if (err.name === 'AbortError' && signal && signal.aborted) throw err;
      errors.push(`${proxy.name}: ${err.message}`);
      if (proxy.name !== 'custom') {
        proxyHealth.set(proxy.name, Math.max((proxyHealth.get(proxy.name) || 0) - 1, -10));
      }
    }
  }
  throw new Error(`無法透過代理抓取原文頁面（${errors.join(' | ')}）`);
}

/**
 * Fetch and parse a single RSS/Atom feed using the multi-proxy waterfall.
 */
export async function fetchFeed(feed, options = {}) {
  const { customProxyUrl = '', timeoutMs = 9000 } = options;
  const proxies = getOrderedProxies(customProxyUrl);
  const errors = [];

  for (const proxy of proxies) {
    try {
      const targetUrl = proxy.buildUrl(feed.xmlUrl);
      const text = await fetchWithTimeout(targetUrl, timeoutMs);

      let items;
      if (proxy.type === 'rss2json') {
        const json = JSON.parse(text);
        if (json.status !== 'ok' || !Array.isArray(json.items)) {
          throw new Error(json.message || 'rss2json returned non-ok status');
        }
        items = normalizeRss2JsonItems(json.items, feed);
      } else {
        const xmlRaw =
          proxy.type === 'allorigins-json' ? JSON.parse(text)?.contents || '' : text;
        // Basic validation that response isn't an HTML error page
        const trimmed = xmlRaw.trim();
        if (
          !trimmed ||
          (/^<!doctype html/i.test(trimmed) && !trimmed.includes('<rss') && !trimmed.includes('<feed'))
        ) {
          throw new Error('Proxy returned HTML instead of XML');
        }
        items = parseFeedXml(trimmed, feed);
      }

      if (proxy.name !== 'custom') {
        proxyHealth.set(proxy.name, Math.min((proxyHealth.get(proxy.name) || 0) + 1, 10));
      }

      return {
        ok: true,
        feedId: feed.id,
        proxyUsed: proxy.name,
        items,
      };
    } catch (err) {
      errors.push(`${proxy.name}: ${err.message}`);
      if (proxy.name !== 'custom') {
        proxyHealth.set(proxy.name, Math.max((proxyHealth.get(proxy.name) || 0) - 2, -10));
      }
    }
  }

  return {
    ok: false,
    feedId: feed.id,
    error: errors.join(' | '),
    items: [],
  };
}

/**
 * Fetch multiple feeds with controlled concurrency so we don't trigger proxy rate limits.
 */
export async function fetchFeedsBatch(feeds, options = {}, onProgress = () => {}) {
  const concurrency = options.concurrency || 3;
  const results = [];
  let completed = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < feeds.length) {
      const idx = cursor++;
      const feed = feeds[idx];
      const res = await fetchFeed(feed, options);
      results.push(res);
      completed++;
      onProgress({
        completed,
        total: feeds.length,
        feed,
        result: res,
      });
      if (cursor < feeds.length) {
        await new Promise((r) => setTimeout(r, 180));
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, feeds.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

// ---------------- XML & JSON Parsers ----------------

function getElementText(parent, selectors) {
  for (const sel of selectors) {
    // Handle namespaced tags like content:encoded or dc:creator reliably
    if (sel.includes(':')) {
      const [prefix, local] = sel.split(':');
      const byTag = parent.getElementsByTagName(sel);
      if (byTag.length && byTag[0].textContent) return byTag[0].textContent.trim();
      const byNS = parent.getElementsByTagNameNS('*', local);
      if (byNS.length && byNS[0].textContent) return byNS[0].textContent.trim();
    } else {
      const el = parent.querySelector(sel);
      if (el && el.textContent) return el.textContent.trim();
    }
  }
  return '';
}

function getAtomLink(entry) {
  const links = Array.from(entry.querySelectorAll('link'));
  const alternate = links.find((l) => l.getAttribute('rel') === 'alternate' && l.getAttribute('href'));
  if (alternate) return alternate.getAttribute('href').trim();
  const anyHref = links.find((l) => l.getAttribute('href'));
  if (anyHref) return anyHref.getAttribute('href').trim();
  const textLink = links.find((l) => l.textContent && l.textContent.trim());
  return textLink ? textLink.textContent.trim() : '';
}

function extractMediaThumbnail(node) {
  const mediaThumb = node.getElementsByTagNameNS('*', 'thumbnail');
  if (mediaThumb.length) {
    const u = mediaThumb[0].getAttribute('url');
    if (u) return u;
  }
  const mediaContent = node.getElementsByTagNameNS('*', 'content');
  for (const el of Array.from(mediaContent)) {
    const type = el.getAttribute('type') || '';
    const medium = el.getAttribute('medium') || '';
    const u = el.getAttribute('url');
    if (u && (medium === 'image' || type.startsWith('image/'))) return u;
  }
  const enclosure = node.querySelector('enclosure');
  if (enclosure) {
    const type = enclosure.getAttribute('type') || '';
    const u = enclosure.getAttribute('url');
    if (u && type.startsWith('image/')) return u;
  }
  return '';
}

export function parseFeedXml(xmlText, feed) {
  // Strip UTF-8 BOM & leading noise before <?xml or root tag
  const cleaned = xmlText.replace(/^\uFEFF/, '').trim();
  const parser = new DOMParser();
  let doc = parser.parseFromString(cleaned, 'text/xml');

  if (doc.querySelector('parsererror')) {
    // Fallback: sanitize stray bare ampersands and retry
    const fixed = cleaned.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;');
    doc = parser.parseFromString(fixed, 'text/xml');
    if (doc.querySelector('parsererror')) {
      throw new Error('XML parse error');
    }
  }

  const isAtom = doc.documentElement && doc.documentElement.localName === 'feed';
  const nodes = isAtom
    ? Array.from(doc.querySelectorAll('entry'))
    : Array.from(doc.querySelectorAll('item'));

  const baseUrl = feed.htmlUrl || feed.xmlUrl;

  return nodes.slice(0, 100).map((node, index) => {
    const rawTitle = decodeHtmlEntities(getElementText(node, ['title'])) || '（無標題）';
    const link = resolveUrl(
      isAtom ? getAtomLink(node) : getElementText(node, ['link', 'guid']),
      baseUrl
    );
    const guid =
      getElementText(node, ['id', 'guid']) || link || `${feed.id}-${index}-${rawTitle.slice(0, 32)}`;

    let rawContent = '';
    if (isAtom) {
      const contentEl = node.querySelector('content');
      const summaryEl = node.querySelector('summary');
      rawContent =
        (contentEl && contentEl.textContent) || (summaryEl && summaryEl.textContent) || '';
    } else {
      rawContent =
        getElementText(node, ['content:encoded', 'description', 'summary']) || '';
    }

    const author =
      getElementText(node, ['dc:creator', 'author > name', 'author', 'creator']) || feed.title;

    const dateStr = getElementText(node, [
      'pubDate',
      'published',
      'updated',
      'dc:date',
      'date',
    ]);
    const publishedAt = parseDateSafe(dateStr);

    const sanitizedHtml = sanitizeArticleHtml(rawContent, link || baseUrl);
    const plainText = extractPlainText(sanitizedHtml);
    const excerpt = plainText.slice(0, 200) + (plainText.length > 200 ? '…' : '');
    const thumbnail = resolveUrl(
      extractMediaThumbnail(node) || extractFirstImage(sanitizedHtml),
      link || baseUrl
    );

    const lang = detectTextLanguage(`${rawTitle} ${plainText.slice(0, 400)}`);
    const readingMinutes = estimateReadingMinutes(plainText);

    return {
      id: hashId(`${feed.id}::${guid}`),
      feedId: feed.id,
      feedTitle: feed.title,
      feedCategory: feed.category || '未分類',
      title: rawTitle.trim(),
      link,
      author: cleanAuthor(author),
      publishedAt,
      contentHtml: sanitizedHtml,
      excerpt,
      thumbnail,
      lang,
      readingMinutes,
    };
  });
}

function normalizeRss2JsonItems(items, feed) {
  const baseUrl = feed.htmlUrl || feed.xmlUrl;
  return items.slice(0, 40).map((item, index) => {
    const rawTitle = decodeHtmlEntities(item.title || '') || '（無標題）';
    const link = resolveUrl(item.link || '', baseUrl);
    const guid = item.guid || link || `${feed.id}-${index}`;
    const rawContent = item.content || item.description || '';
    const sanitizedHtml = sanitizeArticleHtml(rawContent, link || baseUrl);
    const plainText = extractPlainText(sanitizedHtml);
    const excerpt = plainText.slice(0, 200) + (plainText.length > 200 ? '…' : '');
    const thumbnail = resolveUrl(
      item.thumbnail ||
        (item.enclosure && item.enclosure.link && (item.enclosure.type || '').startsWith('image/')
          ? item.enclosure.link
          : '') ||
        extractFirstImage(sanitizedHtml),
      link || baseUrl
    );
    const lang = detectTextLanguage(`${rawTitle} ${plainText.slice(0, 400)}`);
    const readingMinutes = estimateReadingMinutes(plainText);

    return {
      id: hashId(`${feed.id}::${guid}`),
      feedId: feed.id,
      feedTitle: feed.title,
      feedCategory: feed.category || '未分類',
      title: rawTitle.trim(),
      link,
      author: cleanAuthor(item.author || feed.title),
      publishedAt: parseDateSafe(item.pubDate),
      contentHtml: sanitizedHtml,
      excerpt,
      thumbnail,
      lang,
      readingMinutes,
    };
  });
}

// ---------------- Sanitization & Utilities ----------------

const ALLOWED_TAGS = new Set([
  'p', 'br', 'hr',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'code', 'kbd', 'samp',
  'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'sub', 'sup', 'small',
  'a', 'img', 'figure', 'figcaption', 'picture', 'source',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
  'div', 'section', 'article', 'span', 'details', 'summary', 'video', 'audio',
]);

const DROP_WITH_CONTENT_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'noscript', 'svg',
]);

export function sanitizeArticleHtml(html, baseUrl = '') {
  if (!html) return '';
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${html}</div>`, 'text/html');
  const root = doc.body.firstElementChild;
  if (!root) return '';

  function cleanNode(node) {
    const children = Array.from(node.childNodes);
    for (const child of children) {
      if (child.nodeType === Node.COMMENT_NODE) {
        child.remove();
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;

      const tag = child.tagName.toLowerCase();
      if (DROP_WITH_CONTENT_TAGS.has(tag)) {
        child.remove();
        continue;
      }

      if (!ALLOWED_TAGS.has(tag)) {
        // Unwrap disallowed container tags while preserving their text/safe children
        cleanNode(child);
        while (child.firstChild) {
          node.insertBefore(child.firstChild, child);
        }
        child.remove();
        continue;
      }

      // Filter attributes
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim();
        if (name.startsWith('on') || name === 'style' || name === 'class' || name === 'id') {
          child.removeAttribute(attr.name);
          continue;
        }
        if (tag === 'a' && name === 'href') {
          if (/^\s*javascript:/i.test(val) || /^\s*data:/i.test(val)) {
            child.removeAttribute('href');
          } else {
            child.setAttribute('href', resolveUrl(val, baseUrl));
          }
          continue;
        }
        if ((tag === 'img' || tag === 'source' || tag === 'video' || tag === 'audio') && name === 'src') {
          if (/^\s*javascript:/i.test(val)) {
            child.removeAttribute('src');
          } else {
            child.setAttribute('src', resolveUrl(val, baseUrl));
          }
          continue;
        }
        if (tag === 'img' && (name === 'data-src' || name === 'data-original')) {
          if (!child.getAttribute('src') && val) {
            child.setAttribute('src', resolveUrl(val, baseUrl));
          }
          child.removeAttribute(attr.name);
          continue;
        }
        const safeAttrs = new Set(['alt', 'title', 'width', 'height', 'colspan', 'rowspan', 'controls', 'type']);
        if (!safeAttrs.has(name)) {
          child.removeAttribute(attr.name);
        }
      }

      if (tag === 'a' && child.hasAttribute('href')) {
        child.setAttribute('target', '_blank');
        child.setAttribute('rel', 'noopener noreferrer');
      }

      if (tag === 'img') {
        const src = child.getAttribute('src') || '';
        const w = parseInt(child.getAttribute('width') || '0', 10);
        const h = parseInt(child.getAttribute('height') || '0', 10);
        // Strip 1x1 tracking pixels and feedburner trackers
        if (!src || (w > 0 && w <= 2 && h > 0 && h <= 2) || src.includes('feeds.feedburner.com/~r/')) {
          child.remove();
          continue;
        }
        child.setAttribute('loading', 'lazy');
        child.setAttribute('referrerpolicy', 'no-referrer');
        child.removeAttribute('width');
        child.removeAttribute('height');
      }

      cleanNode(child);
    }
  }

  cleanNode(root);
  return root.innerHTML.trim();
}

function extractFirstImage(sanitizedHtml) {
  if (!sanitizedHtml) return '';
  const match = sanitizedHtml.match(/<img[^>]+src="([^"]+)"/i);
  if (!match) return '';
  const url = match[1];
  if (url.startsWith('data:image/gif') || url.includes('emoji') || url.includes('avatar')) {
    return '';
  }
  return url;
}

function extractPlainText(html) {
  if (!html) return '';
  const div = document.createElement('div');
  div.innerHTML = html;
  return (div.textContent || '').replace(/\s+/g, ' ').trim();
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  const txt = document.createElement('textarea');
  txt.innerHTML = str;
  return txt.value;
}

function resolveUrl(url, base) {
  if (!url) return '';
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('//')) return 'https:' + trimmed;
  try {
    return new URL(trimmed, base).href;
  } catch {
    return trimmed;
  }
}

function parseDateSafe(str) {
  if (!str) return Date.now();
  // rss2json sometimes uses "YYYY-MM-DD HH:mm:ss" (UTC)
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str.trim())
    ? str.trim().replace(' ', 'T') + 'Z'
    : str;
  const ts = Date.parse(normalized);
  return Number.isNaN(ts) ? Date.now() : ts;
}

function cleanAuthor(author) {
  if (!author) return '';
  return author.replace(/\s*<[^>]+>\s*/g, '').trim().slice(0, 60);
}

export function detectTextLanguage(text) {
  if (!text) return 'en';
  const cleaned = text.replace(/https?:\/\/\S+/g, '').replace(/[\d\s\p{P}\p{S}]/gu, '');
  if (!cleaned) return 'en';
  const kana = (cleaned.match(/[\u3040-\u30ff]/g) || []).length;
  const cjk = (cleaned.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  if (kana >= 4 && kana / cleaned.length > 0.08) return 'ja';
  if (cjk >= 4 && cjk / cleaned.length > 0.15) return 'zh';
  return 'en';
}

function estimateReadingMinutes(text) {
  if (!text) return 1;
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const words = text
    .replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
  const minutes = cjk / 350 + words / 220;
  return Math.max(1, Math.round(minutes));
}

/**
 * Merge newly fetched articles into existing cached articles without duplicates.
 * Deduplicates by normalized link (fallback to id), keeps richer content, and retains up to maxItems.
 */
export function mergeFeedArticles(existingItems = [], newItems = [], maxItems = 300) {
  const byKey = new Map();

  const normalizeKey = (item) => {
    if (item.link) {
      try {
        const u = new URL(item.link.trim());
        u.protocol = 'https:';
        u.hash = '';
        for (const k of Array.from(u.searchParams.keys())) {
          if (/^(utm_|fbclid|gclid|ref|source|snr)$/i.test(k)) {
            u.searchParams.delete(k);
          }
        }
        return u.href.replace(/\/+$/, '').toLowerCase();
      } catch {
        return item.link.trim().replace(/^http:\/\//i, 'https://').replace(/\/+$/, '').toLowerCase();
      }
    }
    return item.id;
  };

  for (const item of existingItems) {
    byKey.set(normalizeKey(item), item);
  }

  let addedCount = 0;
  for (const item of newItems) {
    const key = normalizeKey(item);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, item);
      addedCount++;
    } else {
      // Preserve existing id (so read/starred states stay intact!) while upgrading content if newer is richer
      const keepHtml =
        (item.contentHtml || '').length > (prev.contentHtml || '').length
          ? item.contentHtml
          : prev.contentHtml;
      byKey.set(key, {
        ...prev,
        title: item.title || prev.title,
        contentHtml: keepHtml,
        excerpt: prev.excerpt || item.excerpt,
        thumbnail: prev.thumbnail || item.thumbnail,
        publishedAt: prev.publishedAt || item.publishedAt,
      });
    }
  }

  const merged = Array.from(byKey.values())
    .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0))
    .slice(0, maxItems);

  return { merged, addedCount };
}

/**
 * Fetch older/historical articles for a single feed using fast, CORS-verified strategies:
 * 1. GitHub Releases API (paginated, direct CORS, 25/page)
 * 2. WordPress REST API (paginated, direct CORS, 20/page, full native HTML)
 * 3. Direct CORS Raw RSS/Atom XML or Custom Proxy (up to 100 items)
 * 4. Jina Reader RSS Parser (breaks rss2json's 10-item cap: 20-128 items in <1s) + ?paged=2,3...
 */
export async function fetchOlderArticles(feed, existingItems = [], cursor = {}, options = {}) {
  const { customProxyUrl = '', timeoutMs = 8000 } = options;
  const nextCursor = {
    wpPage: cursor.wpPage || 1,
    wpUnsupported: Boolean(cursor.wpUnsupported),
    ghPage: cursor.ghPage || 1,
    rawXmlDone: Boolean(cursor.rawXmlDone),
    jinaRssDone: Boolean(cursor.jinaRssDone),
    rssPaged: cursor.rssPaged || 1,
    rssPagedExhausted: Boolean(cursor.rssPagedExhausted),
    archiveStarted: Boolean(cursor.archiveStarted),
    archiveNextUrl: cursor.archiveNextUrl || '',
    archiveVisited: Array.isArray(cursor.archiveVisited) ? [...cursor.archiveVisited] : [],
    exhausted: Boolean(cursor.exhausted),
  };

  if (nextCursor.exhausted) {
    return { ok: true, addedCount: 0, merged: existingItems, cursor: nextCursor, source: 'exhausted' };
  }

  // 1. GitHub Releases Atom -> GitHub REST API (direct CORS, 25/page)
  const ghMatch = (feed.xmlUrl || '').match(/github\.com\/([^/]+)\/([^/]+)\/releases\.atom/i);
  if (ghMatch) {
    const [, owner, repo] = ghMatch;
    while (nextCursor.ghPage <= 10) {
      const page = nextCursor.ghPage++;
      const url = `https://api.github.com/repos/${owner}/${repo}/releases?per_page=25&page=${page}`;
      try {
        const txt = await fetchWithTimeout(url, timeoutMs, 'application/vnd.github+json');
        const releases = JSON.parse(txt);
        if (!Array.isArray(releases) || releases.length === 0) {
          nextCursor.exhausted = true;
          return { ok: true, addedCount: 0, merged: existingItems, cursor: nextCursor, source: 'github-api' };
        }
        const items = normalizeGitHubReleases(releases, feed);
        const { merged, addedCount } = mergeFeedArticles(existingItems, items);
        if (releases.length < 25) nextCursor.exhausted = true;
        if (addedCount > 0 || nextCursor.exhausted) {
          return { ok: true, addedCount, merged, cursor: nextCursor, source: 'github-api' };
        }
        existingItems = merged;
      } catch (err) {
        return { ok: false, addedCount: 0, merged: existingItems, cursor: nextCursor, error: err.message };
      }
    }
    nextCursor.exhausted = true;
    return { ok: true, addedCount: 0, merged: existingItems, cursor: nextCursor, source: 'github-api' };
  }

  // 2. WordPress REST API Pagination (direct CORS, 20/page, full native HTML)
  if (!nextCursor.wpUnsupported) {
    const origin = getFeedOrigin(feed);
    if (origin) {
      for (let tries = 0; tries < 2; tries++) {
        const page = nextCursor.wpPage;
        const wpUrl = `${origin}/wp-json/wp/v2/posts?per_page=20&page=${page}&_fields=id,date_gmt,link,title,excerpt,content`;
        try {
          const txt = await fetchWithTimeout(wpUrl, 4500, 'application/json');
          const posts = JSON.parse(txt);
          if (!Array.isArray(posts) || posts.length === 0) {
            nextCursor.exhausted = true;
            return { ok: true, addedCount: 0, merged: existingItems, cursor: nextCursor, source: 'wp-api' };
          }
          nextCursor.wpPage = page + 1;
          const items = normalizeWpPosts(posts, feed);
          const { merged, addedCount } = mergeFeedArticles(existingItems, items);
          if (posts.length < 20) nextCursor.exhausted = true;
          if (addedCount > 0 || nextCursor.exhausted) {
            return { ok: true, addedCount, merged, cursor: nextCursor, source: 'wp-api' };
          }
          existingItems = merged;
        } catch (err) {
          if (page > 1 && /HTTP 400/.test(err.message)) {
            nextCursor.exhausted = true;
            return { ok: true, addedCount: 0, merged: existingItems, cursor: nextCursor, source: 'wp-api' };
          }
          nextCursor.wpUnsupported = true;
          break;
        }
      }
    } else {
      nextCursor.wpUnsupported = true;
    }
  }

  // 3. Direct CORS Raw XML or Custom Proxy (fast: 3.5s direct, no hanging on dead public proxies)
  if (!nextCursor.rawXmlDone) {
    nextCursor.rawXmlDone = true;
    const rawItems = await tryFetchDirectOrCustomXml(feed.xmlUrl, feed, { customProxyUrl, timeoutMs });
    if (rawItems && rawItems.length > 0) {
      const { merged, addedCount } = mergeFeedArticles(existingItems, rawItems);
      if (addedCount > 0) {
        return { ok: true, addedCount, merged, cursor: nextCursor, source: 'raw-xml' };
      }
      existingItems = merged;
    }
  }

  // 4. Jina Reader RSS Full Feed Fetch (breaks rss2json's 10-item limit: 20-128 items in <1s!)
  if (!nextCursor.jinaRssDone) {
    const jinaRes = await tryFetchFeedViaJina(feed.xmlUrl, feed, timeoutMs);
    if (jinaRes.rateLimited) {
      return {
        ok: false,
        rateLimited: true,
        addedCount: 0,
        merged: existingItems,
        cursor: nextCursor,
        source: 'rate-limited',
        error: '請求過於頻繁（暫時限流），請稍候幾秒再重試',
      };
    }
    nextCursor.jinaRssDone = true;
    if (jinaRes.ok && jinaRes.items.length > 0) {
      const { merged, addedCount } = mergeFeedArticles(existingItems, jinaRes.items);
      if (addedCount > 0) {
        return { ok: true, addedCount, merged, cursor: nextCursor, source: 'jina-rss' };
      }
      existingItems = merged;
    }
  }

  // 5. Paginated RSS (?paged=2, 3, 4...) for WordPress / paginated feeds
  if (!nextCursor.rssPagedExhausted && nextCursor.rssPaged < 8) {
    const nextPage = nextCursor.rssPaged + 1;
    const sep = feed.xmlUrl.includes('?') ? '&' : '?';
    const pagedUrl = `${feed.xmlUrl}${sep}paged=${nextPage}`;
    let pagedItems = null;
    if (customProxyUrl && customProxyUrl.trim()) {
      pagedItems = await tryFetchDirectOrCustomXml(pagedUrl, feed, { customProxyUrl, timeoutMs });
    }
    if (!pagedItems || pagedItems.length === 0) {
      const jinaPaged = await tryFetchFeedViaJina(pagedUrl, feed, timeoutMs);
      if (jinaPaged.rateLimited) {
        return {
          ok: false,
          rateLimited: true,
          addedCount: 0,
          merged: existingItems,
          cursor: nextCursor,
          source: 'rate-limited',
          error: '請求過於頻繁（暫時限流），請稍候幾秒再重試',
        };
      }
      pagedItems = jinaPaged.ok ? jinaPaged.items : null;
    }
    if (pagedItems && pagedItems.length > 0) {
      const { merged, addedCount } = mergeFeedArticles(existingItems, pagedItems);
      if (addedCount > 0) {
        nextCursor.rssPaged = nextPage;
        return { ok: true, addedCount, merged, cursor: nextCursor, source: 'rss-paged' };
      }
    }
    nextCursor.rssPagedExhausted = true;
  }

  // 6. Generic Blog Homepage / Archive Pagination via Jina Reader (works on Darkthread, Solidot, OneV's Den, etc.)
  const archiveUrl = nextCursor.archiveStarted
    ? nextCursor.archiveNextUrl
    : getInitialArchiveUrl(feed);

  if (archiveUrl && !nextCursor.archiveVisited.includes(archiveUrl) && nextCursor.archiveVisited.length < 24) {
    // Try up to 2 consecutive archive pages in one click if page 1 overlapped with RSS items
    let currentUrl = archiveUrl;
    for (let step = 0; step < 2 && currentUrl; step++) {
      if (nextCursor.archiveVisited.includes(currentUrl)) break;
      const arcRes = await tryFetchArchivePageViaJina(currentUrl, feed, timeoutMs);
      if (arcRes.rateLimited) {
        return {
          ok: false,
          rateLimited: true,
          addedCount: 0,
          merged: existingItems,
          cursor: nextCursor,
          source: 'rate-limited',
          error: '請求過於頻繁（暫時限流），請稍候幾秒再重試',
        };
      }
      nextCursor.archiveStarted = true;
      nextCursor.archiveVisited.push(currentUrl);
      nextCursor.archiveNextUrl =
        arcRes.nextUrl && !nextCursor.archiveVisited.includes(arcRes.nextUrl) ? arcRes.nextUrl : '';

      if (arcRes.ok && arcRes.items.length > 0) {
        const { merged, addedCount } = mergeFeedArticles(existingItems, arcRes.items);
        if (addedCount > 0) {
          return { ok: true, addedCount, merged, cursor: nextCursor, source: 'web-archive' };
        }
        existingItems = merged;
      }
      currentUrl = nextCursor.archiveNextUrl;
    }
  }

  nextCursor.exhausted = true;
  return {
    ok: true,
    addedCount: 0,
    merged: existingItems,
    cursor: nextCursor,
    source: 'exhausted',
  };
}

async function tryFetchDirectOrCustomXml(xmlUrl, feed, { customProxyUrl = '', timeoutMs = 8000 } = {}) {
  // Custom user proxy first if configured
  if (customProxyUrl && customProxyUrl.trim()) {
    try {
      const trimmedProxy = customProxyUrl.trim();
      const targetUrl = trimmedProxy.includes('{url}')
        ? trimmedProxy.replace('{url}', encodeURIComponent(xmlUrl))
        : `${trimmedProxy}${encodeURIComponent(xmlUrl)}`;
      const text = await fetchWithTimeout(targetUrl, timeoutMs);
      if (text && (text.includes('<rss') || text.includes('<feed') || text.includes('<rdf'))) {
        return parseFeedXml(text, feed);
      }
    } catch {
      // fall through
    }
  }

  // Direct fetch (succeeds quickly for CORS-enabled feeds like Fret Science)
  try {
    const directXml = await fetchWithTimeout(xmlUrl, 3500);
    if (directXml && (directXml.includes('<rss') || directXml.includes('<feed') || directXml.includes('<rdf'))) {
      return parseFeedXml(directXml, feed);
    }
  } catch {
    // Expected CORS error on non-CORS domains
  }

  return null;
}

/**
 * Fetch an RSS/Atom feed via Jina Reader (r.jina.ai) which converts the full XML feed
 * into uniform `### [Title](link)` blocks with excerpts and RFC-2822/ISO timestamps.
 */
async function tryFetchFeedViaJina(xmlUrl, feed, timeoutMs = 9000) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`https://r.jina.ai/${xmlUrl}`, { signal: controller.signal });
      if (res.status === 429) {
        return { ok: false, rateLimited: true, items: [] };
      }
      if (!res.ok) return { ok: false, rateLimited: false, items: [] };
      const md = await res.text();
      return { ok: true, rateLimited: false, items: parseJinaRssMarkdown(md, feed, xmlUrl) };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { ok: false, rateLimited: false, items: [] };
  }
}

function normalizeUrlForCompare(url = '') {
  return String(url)
    .trim()
    .replace(/^http:\/\//i, 'https://')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function parseJinaRssMarkdown(md, feed, requestUrl = '') {
  if (!md) return [];
  const marker = 'Markdown Content:';
  const idx = md.indexOf(marker);
  const body = idx !== -1 ? md.slice(idx + marker.length).trim() : md.trim();
  const sections = body.split(/\n(?=###\s+\[)/);
  const baseUrl = feed.htmlUrl || feed.xmlUrl;
  const feedXmlNorm = normalizeUrlForCompare(feed.xmlUrl);
  const feedHtmlNorm = normalizeUrlForCompare(feed.htmlUrl);
  const reqNorm = normalizeUrlForCompare(requestUrl);
  const feedXmlBase = feedXmlNorm.replace(/\?.*$/, '');
  const items = [];
  const seenLinks = new Set();

  for (const rawSec of sections) {
    const sec = rawSec.trim();
    const headMatch = sec.match(/^###\s+\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/);
    if (!headMatch) continue;

    let title = decodeHtmlEntities(headMatch[1].trim());
    const link = resolveUrl(headMatch[2].trim(), baseUrl);
    if (!link) continue;

    const linkNorm = normalizeUrlForCompare(link);
    const linkBase = linkNorm.replace(/\?.*$/, '');
    // Reject broken self-referencing feed links (including ?paged=N variants)
    if (
      linkNorm === feedXmlNorm ||
      (reqNorm && linkNorm === reqNorm) ||
      (feedXmlBase && linkBase === feedXmlBase) ||
      (feedHtmlNorm && linkNorm === feedHtmlNorm)
    ) {
      continue;
    }
    if (!title && /(feedburner\.com|\/feed\/?$|\/rss\/?$|\.xml(\?|$)|\.atom(\?|$))/i.test(link)) continue;
    if (seenLinks.has(linkNorm)) continue;
    seenLinks.add(linkNorm);

    // Fallback readable title from URL slug only for real article URLs (e.g. selfh.st CDATA)
    if (!title) {
      try {
        const segs = new URL(link).pathname.split('/').filter(Boolean);
        if (segs.length === 0) continue;
        title = decodeURIComponent(segs[segs.length - 1]).replace(/[-_]+/g, ' ').trim();
        if (!title || title.length < 3) continue;
      } catch {
        continue;
      }
    }

    const rest = sec.slice(headMatch[0].length).trim();
    const dateRe =
      /([A-Z][a-z]{2},\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\s+[\d:]+\s+[+\-\w]+|\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+\-]\d{2}:?\d{2})?)/;
    const dateMatch = rest.match(dateRe);
    const publishedAt = dateMatch ? parseDateSafe(dateMatch[1]) : Date.now() - items.length * 60000;

    // Extract clean excerpt lines (strip duplicate link line and date line)
    const cleanExcerpt = rest
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith(`[${link}]`) && !dateRe.test(l) && !/^https?:\/\/\S+$/.test(l))
      .join(' ')
      .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
      .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    const excerpt = cleanExcerpt.slice(0, 200) + (cleanExcerpt.length > 200 ? '…' : '');
    const contentHtml = cleanExcerpt ? `<p>${cleanExcerpt.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>` : '';
    const lang = detectTextLanguage(`${title} ${cleanExcerpt}`);

    items.push({
      id: hashId(`${feed.id}::${link}`),
      feedId: feed.id,
      feedTitle: feed.title,
      feedCategory: feed.category || '未分類',
      title,
      link,
      author: feed.title,
      publishedAt,
      contentHtml,
      excerpt,
      thumbnail: '',
      lang,
      readingMinutes: 1,
    });
  }

  return items.slice(0, 120);
}

// ---------------- Generic Web Archive Page Crawler (via Jina Reader) ----------------

function getInitialArchiveUrl(feed) {
  const htmlUrl = (feed.htmlUrl || '').trim();
  const origin = getFeedOrigin(feed);
  // Prefer clean htmlUrl unless it looks like a legacy .aspx/.rss/.xml endpoint
  if (htmlUrl && /^https?:\/\//i.test(htmlUrl) && !/\.(aspx|xml|rss|atom)(\?|$)/i.test(htmlUrl) && !/\/rss\/?$/i.test(htmlUrl)) {
    return htmlUrl;
  }
  return origin ? `${origin}/` : '';
}

async function tryFetchArchivePageViaJina(pageUrl, feed, timeoutMs = 9000) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`https://r.jina.ai/${pageUrl}`, { signal: controller.signal });
      if (res.status === 429) {
        return { ok: false, rateLimited: true, items: [], nextUrl: '' };
      }
      if (!res.ok) return { ok: false, rateLimited: false, items: [], nextUrl: '' };
      const md = await res.text();
      if (/Warning:\s*Target URL returned error (404|403|500)/i.test(md)) {
        return { ok: false, rateLimited: false, items: [], nextUrl: '' };
      }
      const parsed = parseArchivePageMarkdown(md, feed, pageUrl);
      return { ok: true, rateLimited: false, ...parsed };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { ok: false, rateLimited: false, items: [], nextUrl: '' };
  }
}

function parseArchivePageMarkdown(md, feed, pageUrl) {
  const marker = 'Markdown Content:';
  const idx = md.indexOf(marker);
  const body = idx !== -1 ? md.slice(idx + marker.length).trim() : md.trim();

  let siteHost = '';
  try {
    siteHost = new URL(pageUrl).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return { items: [], nextUrl: '' };
  }

  const isSameSite = (u) => {
    try {
      const h = new URL(u).hostname.replace(/^www\./i, '').toLowerCase();
      return h === siteHost || h.endsWith(`.${siteHost}`);
    } catch {
      return false;
    }
  };

  const isNavOrMetaUrl = (u) => {
    try {
      const parsed = new URL(u);
      const p = parsed.pathname.toLowerCase();
      if (p === '/' || p === '') return !parsed.search;
      if (/\/(category|categories|tag|tags|author|authors|search|about|contact|privacy|terms|login|signup|dashboard|comments|feed|rss)(\/|$)/i.test(p)) {
        return true;
      }
      return false;
    } catch {
      return true;
    }
  };

  const items = [];
  const seen = new Set();

  // Pattern 1: Heading links (# [Title](url), ## [Title](url), ### [Title](url))
  const headingRe = /^#{1,4}\s+\[([^\]]{4,})\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/gm;
  const headingMatches = Array.from(body.matchAll(headingRe));

  for (let i = 0; i < headingMatches.length; i++) {
    const m = headingMatches[i];
    const title = decodeHtmlEntities(m[1].trim());
    const link = m[2].trim();
    const norm = normalizeUrlForCompare(link);
    if (!isSameSite(link) || isNavOrMetaUrl(link) || seen.has(norm)) continue;
    seen.add(norm);

    const startPos = m.index + m[0].length;
    const endPos = i + 1 < headingMatches.length ? headingMatches[i + 1].index : Math.min(body.length, startPos + 1200);
    const snippet = body.slice(startPos, endPos);

    const publishedAt = extractLooseDate(snippet) || Date.now() - items.length * 86400000;
    const excerpt = snippet
      .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);

    items.push({
      id: hashId(`${feed.id}::${link}`),
      feedId: feed.id,
      feedTitle: feed.title,
      feedCategory: feed.category || '未分類',
      title,
      link,
      author: feed.title,
      publishedAt,
      contentHtml: excerpt ? `<p>${excerpt.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>` : '',
      excerpt,
      thumbnail: '',
      lang: detectTextLanguage(`${title} ${excerpt}`),
      readingMinutes: 1,
    });
  }

  // Pattern 2: Story blocks ending with [阅读原文 / Read More](articleUrl) (e.g. Solidot)
  if (items.length < 3) {
    const readMoreRe = /\[(?:阅读原文|閱讀原文|閱讀更多|阅读更多|Read More|Full Story)\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/gi;
    const rmMatches = Array.from(body.matchAll(readMoreRe));
    for (let i = 0; i < rmMatches.length; i++) {
      const m = rmMatches[i];
      const link = m[1].trim();
      const norm = normalizeUrlForCompare(link);
      if (!isSameSite(link) || isNavOrMetaUrl(link) || seen.has(norm)) continue;
      seen.add(norm);

      const prevEnd = i > 0 ? rmMatches[i - 1].index + rmMatches[i - 1][0].length : Math.max(0, m.index - 1000);
      let block = body.slice(prevEnd, m.index);
      const publishedAt = extractLooseDate(block) || Date.now() - items.length * 3600000;

      // Narrow block to content after the last metadata/date line (avoids pulling in sidebar notices above the first item)
      const dateLineMatches = Array.from(block.matchAll(/(?:发表于|發表於|Posted on)[^\n]*\n/gi));
      if (dateLineMatches.length > 0) {
        const lastDate = dateLineMatches[dateLineMatches.length - 1];
        block = block.slice(lastDate.index + lastDate[0].length);
      }

      // Pick first substantial body sentence as title when no heading link exists
      const cleanLines = block
        .split(/\r?\n/)
        .map((l) =>
          l
            .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
            .replace(/\[([^\]]*)\]\([^)]+\)/g, '$1')
            .replace(/\*\*([^*]+)\*\*/g, '$1')
            .trim()
        )
        .filter(
          (l) =>
            l.length >= 12 &&
            !/^#+\s|^发表于|^發表於|^來自|^来自|^\*|^评论|^收藏|^\d+$/.test(l)
        );
      const bodyText = cleanLines.join(' ').trim();
      if (!bodyText) continue;
      const firstSentence = bodyText.split(/[。！？.!?]/)[0].trim();
      const title = (firstSentence.length >= 8 ? firstSentence : bodyText).slice(0, 68);
      const excerpt = bodyText.slice(0, 200);

      items.push({
        id: hashId(`${feed.id}::${link}`),
        feedId: feed.id,
        feedTitle: feed.title,
        feedCategory: feed.category || '未分類',
        title,
        link,
        author: feed.title,
        publishedAt,
        contentHtml: `<p>${bodyText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`,
        excerpt,
        thumbnail: '',
        lang: detectTextLanguage(bodyText),
        readingMinutes: 1,
      });
    }
  }

  // Pattern 3: Dated list / archive lines containing both a date and a same-site link
  // (e.g. Ruanyifeng archives `* 2026.12.04：[Title](url)`, JS Weekly `#815[Title](url)2026-12-15`, static blogs)
  if (items.length < 6) {
    const lines = body.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length < 12) continue;
      const lineDate = extractLooseDate(trimmed);
      if (!lineDate) continue;
      const linkMatches = Array.from(
        trimmed.matchAll(/\[([^\]]{4,})\]\((https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/g)
      );
      for (const lm of linkMatches) {
        const title = decodeHtmlEntities(lm[1].replace(/\*\*/g, '').trim());
        const link = lm[2].trim();
        const norm = normalizeUrlForCompare(link);
        if (!isSameSite(link) || isNavOrMetaUrl(link) || seen.has(norm)) continue;
        if (/#comments?$/i.test(link) || /^(?:留言|评论|評論|comments?)/i.test(title)) continue;
        seen.add(norm);
        items.push({
          id: hashId(`${feed.id}::${link}`),
          feedId: feed.id,
          feedTitle: feed.title,
          feedCategory: feed.category || '未分類',
          title,
          link,
          author: feed.title,
          publishedAt: lineDate,
          contentHtml: '',
          excerpt: '',
          thumbnail: '',
          lang: detectTextLanguage(title),
          readingMinutes: 1,
        });
        break;
      }
      if (items.length >= 60) break;
    }
  }

  // Discover "Older / Next page / 上月 / Archive / All Issues / 更多文章" pagination link on the same site
  let nextUrl = '';
  const olderRe =
    /\[([^\]]*(?:older|next\s*page|下一[页頁]|上月|更早|早期文章|«\s*older|更多文章|全部文章|all\s*issues|archive|存[档檔])[^\]]*)\]\((https?:\/\/[^\s)]+)(?:\s+"([^"]*)")?\)/gi;
  for (const m of body.matchAll(olderRe)) {
    const label = `${m[1]} ${m[3] || ''}`;
    const candidate = m[2].trim();
    if (/newer|下月|上一[页頁]|comment/i.test(label)) continue;
    if (!isSameSite(candidate) || candidate.includes('#')) continue;
    if (normalizeUrlForCompare(candidate) !== normalizeUrlForCompare(pageUrl)) {
      nextUrl = candidate;
      break;
    }
  }

  // Fallback for archive index pages that link to YYYY/MM monthly archives (e.g. Ruanyifeng)
  if (!nextUrl && items.length > 0) {
    const oldestItem = items[items.length - 1];
    const ymMatch = (oldestItem?.link || '').match(/^(https?:\/\/[^/]+(?:\/[^/]+)*\/\d{4}\/\d{2}\/)/);
    if (ymMatch) {
      const monthArchive = ymMatch[1];
      if (normalizeUrlForCompare(monthArchive) !== normalizeUrlForCompare(pageUrl)) {
        nextUrl = monthArchive;
      }
    }
  }

  return { items: items.slice(0, 60), nextUrl };
}

function extractLooseDate(text) {
  if (!text) return 0;
  // ISO or YYYY-MM-DD / YYYY.MM.DD / YYYY/MM/DD (with optional time)
  const ymd = text.match(/(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?:\s*([AP]M))?)?/i);
  if (ymd) {
    const y = Number(ymd[1]);
    const mo = Number(ymd[2]);
    const d = Number(ymd[3]);
    if (y >= 1995 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      let h = ymd[4] ? Number(ymd[4]) : 12;
      const mi = ymd[5] ? Number(ymd[5]) : 0;
      const ampm = (ymd[6] || '').toUpperCase();
      if (ampm === 'PM' && h < 12) h += 12;
      if (ampm === 'AM' && h === 12) h = 0;
      return new Date(y, mo - 1, d, h, mi).getTime();
    }
  }
  // Chinese date (e.g. 2026年12月 4日 or 2026年12月14日 23时23分)
  const cn = text.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(\d{1,2})\s*[时時:]\s*(\d{1,2}))?/);
  if (cn) {
    const y = Number(cn[1]);
    const mo = Number(cn[2]) - 1;
    const d = Number(cn[3]);
    const h = cn[4] ? Number(cn[4]) : 12;
    const mi = cn[5] ? Number(cn[5]) : 0;
    return new Date(y, mo, d, h, mi).getTime();
  }
  // English date (e.g. Dec 14, 2026 or December 14, 2026)
  const en = text.match(/\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4})\b/i);
  if (en) {
    const ts = Date.parse(en[1]);
    if (!Number.isNaN(ts)) return ts;
  }
  return 0;
}

function getFeedOrigin(feed) {
  for (const u of [feed.htmlUrl, feed.xmlUrl]) {
    if (!u) continue;
    try {
      return new URL(u).origin;
    } catch {
      // ignore
    }
  }
  return '';
}

function normalizeWpPosts(posts, feed) {
  const baseUrl = feed.htmlUrl || feed.xmlUrl;
  return posts.map((post) => {
    const rawTitle = decodeHtmlEntities(post.title?.rendered || '') || '（無標題）';
    const link = resolveUrl(post.link || '', baseUrl);
    const rawHtml = post.content?.rendered || post.excerpt?.rendered || '';
    const sanitizedHtml = sanitizeArticleHtml(rawHtml, link || baseUrl);
    const plainText = extractPlainText(sanitizedHtml);
    const excerpt = plainText.slice(0, 200) + (plainText.length > 200 ? '…' : '');
    const thumbnail = resolveUrl(extractFirstImage(sanitizedHtml), link || baseUrl);
    const publishedAt = parseDateSafe(post.date_gmt ? `${post.date_gmt}Z` : post.date);
    const lang = detectTextLanguage(`${rawTitle} ${plainText.slice(0, 400)}`);
    const readingMinutes = estimateReadingMinutes(plainText);

    return {
      id: hashId(`${feed.id}::${link || post.id}`),
      feedId: feed.id,
      feedTitle: feed.title,
      feedCategory: feed.category || '未分類',
      title: rawTitle.trim(),
      link,
      author: feed.title,
      publishedAt,
      contentHtml: sanitizedHtml,
      excerpt,
      thumbnail,
      lang,
      readingMinutes,
    };
  });
}

function normalizeGitHubReleases(releases, feed) {
  const baseUrl = feed.htmlUrl || feed.xmlUrl;
  return releases.map((rel) => {
    const rawTitle = (rel.name || rel.tag_name || 'Release').trim();
    const link = rel.html_url || baseUrl;
    const bodyText = (rel.body || '').trim();
    const html = bodyText
      ? bodyText
          .split(/\r?\n\r?\n/)
          .map((p) => `<p>${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br/>')}</p>`)
          .join('')
      : `<p>${rawTitle}</p>`;
    const sanitizedHtml = sanitizeArticleHtml(html, link);
    const plainText = extractPlainText(sanitizedHtml);
    const excerpt = plainText.slice(0, 200) + (plainText.length > 200 ? '…' : '');
    const publishedAt = parseDateSafe(rel.published_at || rel.created_at);
    const lang = detectTextLanguage(`${rawTitle} ${plainText.slice(0, 400)}`);

    return {
      id: hashId(`${feed.id}::${link || rel.id}`),
      feedId: feed.id,
      feedTitle: feed.title,
      feedCategory: feed.category || '未分類',
      title: rawTitle,
      link,
      author: rel.author?.login || feed.title,
      publishedAt,
      contentHtml: sanitizedHtml,
      excerpt,
      thumbnail: '',
      lang,
      readingMinutes: estimateReadingMinutes(plainText),
    };
  });
}

function hashId(str) {
  let h1 = 0xdeadbeef ^ str.length;
  let h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 'art-' + (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
