/**
 * Pure-Frontend Multi-Engine Translation & Bilingual DOM Module
 * Engines:
 *  - 'google': Free Google Translate endpoint (CORS-friendly, zero config)
 *  - 'chrome-ai': Browser built-in on-device Translator API (Chrome 138+ / Edge 148+)
 *  - 'mymemory': Free MyMemory API fallback
 *  - 'ai-api': OpenAI-compatible / Gemini / Local Ollama (BYOK, localStorage only)
 */

import { getTranslationCache, setTranslationCache } from './storage.js';

const LANG_LABELS = {
  'zh-TW': '繁體中文',
  'zh-CN': '簡體中文',
  en: 'English',
  ja: '日本語',
};

export function getLangLabel(code) {
  return LANG_LABELS[code] || code;
}

/**
 * Detect browser-native translation & platform capabilities.
 */
export function detectBrowserCapabilities() {
  const ua = navigator.userAgent || '';
  const isSafari = /Safari/.test(ua) && !/Chrome|Chromium|Edg|OPR/.test(ua);
  const isAppleDevice = /Mac|iPhone|iPad|iPod/.test(navigator.platform || ua);
  const hasChromeTranslator = typeof self !== 'undefined' && 'Translator' in self;
  const hasLanguageDetector = typeof self !== 'undefined' && 'LanguageDetector' in self;

  return {
    isSafari,
    isAppleDevice,
    hasChromeTranslator,
    hasLanguageDetector,
  };
}

/**
 * Check if an article's detected language differs from the user's target language.
 */
export function isForeignLanguage(articleLang, targetLang) {
  if (!articleLang || !targetLang) return false;
  const targetBase = targetLang.split('-')[0].toLowerCase();
  const sourceBase = articleLang.split('-')[0].toLowerCase();
  return sourceBase !== targetBase;
}

// ---------------- Cache key hashing ----------------

function hashText(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + '-' + str.length;
}

function makeCacheKey(engine, targetLang, text) {
  return `${engine}:${targetLang}:${hashText(text)}`;
}

// ---------------- Chrome Built-in On-Device Translator ----------------

const chromeTranslatorPool = new Map();

function mapToBcp47(code) {
  if (code === 'zh-TW') return 'zh-Hant';
  if (code === 'zh-CN') return 'zh-Hans';
  return code;
}

async function translateViaChromeAI(texts, targetLang, sourceLangHint = 'en', onStatus = null) {
  if (!('Translator' in self)) {
    throw new Error('目前瀏覽器不支援內建 Translator API（僅 Chrome 138+ / Edge 148+ 支援；Safari 未開放 Apple Intelligence 網頁 API）。');
  }

  let src = mapToBcp47(sourceLangHint || 'en');
  const tgt = mapToBcp47(targetLang);

  // Use LanguageDetector if available for better accuracy on first snippet
  if ('LanguageDetector' in self && texts[0]) {
    try {
      const detector = await self.LanguageDetector.create();
      const detected = await detector.detect(texts[0].slice(0, 300));
      if (detected && detected[0] && detected[0].detectedLanguage && detected[0].confidence > 0.5) {
        src = detected[0].detectedLanguage;
      }
    } catch {
      // ignore detector fallback
    }
  }

  if (src === tgt || (src.startsWith('zh') && tgt.startsWith('zh'))) {
    // Same language family; if zh-CN <-> zh-TW requested, fall back to Google if Chrome doesn't support it
    if (src === tgt) return [...texts];
  }

  const poolKey = `${src}->${tgt}`;
  let translator = chromeTranslatorPool.get(poolKey);

  if (!translator) {
    if (typeof self.Translator.availability === 'function') {
      const avail = await self.Translator.availability({
        sourceLanguage: src,
        targetLanguage: tgt,
      });
      if (avail === 'unavailable') {
        throw new Error(`瀏覽器內建翻譯不支援 ${src} → ${tgt} 語言對，請改用 Google 免費翻譯或 AI API。`);
      }
    }
    translator = await self.Translator.create({
      sourceLanguage: src,
      targetLanguage: tgt,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => {
          if (onStatus && e.total) {
            const pct = Math.round((e.loaded / e.total) * 100);
            onStatus(`正在下載瀏覽器離線翻譯模型 (${pct}%)…`);
          }
        });
      },
    });
    chromeTranslatorPool.set(poolKey, translator);
  }

  const results = [];
  for (const t of texts) {
    const out = await translator.translate(t);
    results.push(out);
  }
  return results;
}

// ---------------- Google Free Endpoint (CORS-enabled) ----------------

async function translateSingleGoogle(text, targetLang, signal) {
  const url =
    `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto` +
    `&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Google Translate HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Unexpected Google Translate response');
  }
  return data[0].map((part) => (part && part[0] ? part[0] : '')).join('');
}

async function translateBatchGoogle(texts, targetLang, signal) {
  // Pack multiple short paragraphs into one request using a unique marker to reduce HTTP round-trips
  const SEP = '\n[[[SEG_BRK]]]\n';
  const joined = texts.join(SEP);

  // Keep GET URL comfortably under browser/server limits (~1400 chars before encoding)
  if (texts.length > 1 && joined.length <= 1200) {
    try {
      const translatedJoined = await translateSingleGoogle(joined, targetLang, signal);
      const split = translatedJoined.split(/\s*\[\[\[SEG_BRK\]\]\]\s*/);
      if (split.length === texts.length) {
        return split.map((s) => s.trim());
      }
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      // Fall through to individual calls
    }
  }

  // Translate individually with light parallelism (3 at a time)
  const out = new Array(texts.length);
  let idx = 0;
  async function worker() {
    while (idx < texts.length) {
      const i = idx++;
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      out[i] = await translateSingleGoogle(texts[i], targetLang, signal);
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, texts.length) }, () => worker()));
  return out;
}

// ---------------- MyMemory Free Endpoint ----------------

async function translateSingleMyMemory(text, targetLang, sourceLangHint = 'en', signal) {
  const src = sourceLangHint === 'zh' ? 'zh-CN' : sourceLangHint || 'en';
  const langpair = `${src}|${targetLang}`;
  const clipped = text.slice(0, 490); // MyMemory free limit ~500 chars per query
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(clipped)}&langpair=${encodeURIComponent(langpair)}`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`MyMemory HTTP ${res.status}`);
  const json = await res.json();
  if (json.responseStatus && Number(json.responseStatus) !== 200) {
    throw new Error(json.responseDetails || 'MyMemory translation failed');
  }
  return json.responseData?.translatedText || text;
}

async function translateBatchMyMemory(texts, targetLang, sourceLangHint, signal) {
  const results = [];
  for (const t of texts) {
    if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
    results.push(await translateSingleMyMemory(t, targetLang, sourceLangHint, signal));
  }
  return results;
}

// ---------------- OpenAI-Compatible / Gemini / Ollama AI API ----------------

async function translateBatchAI(texts, targetLang, settings, signal) {
  const endpoint = (settings.aiEndpoint || '').trim();
  const apiKey = (settings.aiApiKey || '').trim();
  const model = (settings.aiModel || 'gemini-2.5-flash').trim();

  if (!endpoint) throw new Error('請先在設定中填寫 AI API Endpoint。');
  if (!apiKey && !endpoint.includes('localhost') && !endpoint.includes('127.0.0.1')) {
    throw new Error('請先在設定中填寫 AI API Key（或使用本機 Ollama 端點）。');
  }

  const targetName = getLangLabel(targetLang);
  const numbered = texts.map((t, i) => `[${i}] ${t}`).join('\n\n');

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = {
    model,
    temperature: 0.2,
    messages: [
      {
        role: 'system',
        content:
          `You are a professional technical & editorial translator. Translate each numbered segment into natural, fluent ${targetName}. ` +
          `Keep technical terms, product names, and inline code accurate. ` +
          `Return ONLY a valid JSON array of strings matching the exact number and order of input segments. No markdown fences, no commentary.`,
      },
      {
        role: 'user',
        content: `Translate these ${texts.length} segments into ${targetName}:\n\n${numbered}`,
      },
    ],
  };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`AI API 錯誤 (${res.status}): ${errText.slice(0, 160)}`);
  }

  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content?.trim() || '';
  const cleaned = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed) && parsed.length === texts.length) {
      return parsed.map((s) => String(s).trim());
    }
  } catch {
    // Fallback: parse numbered lines if model didn't return strict JSON
    const lines = cleaned.split(/\n(?=\[\d+\]\s*)/).map((l) => l.replace(/^\[\d+\]\s*/, '').trim());
    if (lines.length === texts.length) return lines;
  }

  if (texts.length === 1) return [cleaned || texts[0]];
  throw new Error('AI 回傳格式無法對齊段落，請重試或檢查模型設定。');
}

// ---------------- Unified Batch Translator with Cache ----------------

export async function translateTexts(texts, settings, options = {}) {
  const { sourceLangHint = 'en', signal = null, onStatus = null } = options;
  const engine = settings.translationEngine || 'google';
  const targetLang = settings.targetLang || 'zh-TW';

  const results = new Array(texts.length);
  const uncachedIndices = [];
  const uncachedTexts = [];

  // 1. Check IndexedDB cache first
  await Promise.all(
    texts.map(async (text, idx) => {
      const trimmed = (text || '').trim();
      if (!trimmed) {
        results[idx] = '';
        return;
      }
      const key = makeCacheKey(engine, targetLang, trimmed);
      const cached = await getTranslationCache(key);
      if (cached !== null) {
        results[idx] = cached;
      } else {
        uncachedIndices.push(idx);
        uncachedTexts.push(trimmed);
      }
    })
  );

  if (uncachedTexts.length === 0) return results;

  // 2. Translate uncached segments in chunks
  const chunkSize = engine === 'ai-api' ? 8 : 5;
  for (let start = 0; start < uncachedTexts.length; start += chunkSize) {
    if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const sliceTexts = uncachedTexts.slice(start, start + chunkSize);
    const sliceIndices = uncachedIndices.slice(start, start + chunkSize);

    let translatedSlice;
    if (engine === 'chrome-ai') {
      translatedSlice = await translateViaChromeAI(sliceTexts, targetLang, sourceLangHint, onStatus);
    } else if (engine === 'ai-api') {
      translatedSlice = await translateBatchAI(sliceTexts, targetLang, settings, signal);
    } else if (engine === 'mymemory') {
      translatedSlice = await translateBatchMyMemory(sliceTexts, targetLang, sourceLangHint, signal);
    } else {
      // Default: Google free endpoint with automatic MyMemory fallback
      try {
        translatedSlice = await translateBatchGoogle(sliceTexts, targetLang, signal);
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        console.warn('Google translate failed, falling back to MyMemory:', err);
        translatedSlice = await translateBatchMyMemory(sliceTexts, targetLang, sourceLangHint, signal);
      }
    }

    for (let j = 0; j < sliceIndices.length; j++) {
      const origIdx = sliceIndices[j];
      const origText = sliceTexts[j];
      const translated = translatedSlice[j] ?? origText;
      results[origIdx] = translated;
      setTranslationCache(makeCacheKey(engine, targetLang, origText), translated);
    }
  }

  return results;
}

// ---------------- Article DOM Bilingual / Translated Injector ----------------

const TRANSLATABLE_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, td, th';

/**
 * Collect leaf-level translatable block elements inside an article container,
 * skipping code blocks and parent containers that wrap other translatable blocks.
 */
function collectTranslatableBlocks(container) {
  const candidates = Array.from(container.querySelectorAll(TRANSLATABLE_SELECTOR));
  return candidates.filter((el) => {
    if (el.closest('pre, code, .bilingual-trans')) return false;
    if (el.classList.contains('bilingual-trans')) return false;
    // Skip if it contains nested translatable block elements (e.g., <li><p>...</p></li> or <blockquote><p>...</p></blockquote>)
    if (el.querySelector('p, h1, h2, h3, h4, h5, h6, li, blockquote')) return false;
    const text = (el.textContent || '').trim();
    if (text.length < 2) return false;
    // Skip pure URLs, empty markdown links, or pure numbers/symbols
    const withoutUrls = text
      .replace(/\[\s*\]\([^)]+\)/g, '')
      .replace(/https?:\/\/\S+/g, '')
      .trim();
    if (withoutUrls.length < 2) return false;
    if (/^[\d\s.,:%$€¥+-]+$/.test(withoutUrls)) return false;
    return true;
  });
}

/**
 * Clear injected translation nodes and restore original visibility.
 */
export function clearArticleTranslation(container, titleEl) {
  if (container) {
    container.classList.remove('mode-bilingual', 'mode-translated');
    container.querySelectorAll('.bilingual-trans').forEach((n) => n.remove());
    container.querySelectorAll('[data-trans-orig]').forEach((el) => {
      el.removeAttribute('data-trans-orig');
    });
  }
  if (titleEl) {
    const existing = titleEl.parentElement?.querySelector('.article-title-trans');
    if (existing) existing.remove();
    titleEl.classList.remove('title-hidden-original');
  }
}

/**
 * Translate an article's title and body progressively into the DOM.
 * mode: 'original' | 'bilingual' | 'translated'
 */
export async function applyArticleTranslation({
  container,
  titleEl,
  article,
  mode,
  settings,
  signal,
  onProgress,
}) {
  clearArticleTranslation(container, titleEl);
  if (mode === 'original') return;

  container.classList.add(mode === 'bilingual' ? 'mode-bilingual' : 'mode-translated');

  const blocks = collectTranslatableBlocks(container);
  const items = [];

  // Title first
  if (titleEl && article.title) {
    const titleTransEl = document.createElement('div');
    titleTransEl.className = 'article-title-trans trans-pending';
    titleTransEl.textContent = '翻譯中…';
    titleEl.insertAdjacentElement('afterend', titleTransEl);
    if (mode === 'translated') titleEl.classList.add('title-hidden-original');
    items.push({ text: article.title, targetEl: titleTransEl, isTitle: true });
  }

  // Body blocks
  for (const el of blocks) {
    el.setAttribute('data-trans-orig', '1');
    const transEl = document.createElement(el.tagName === 'LI' ? 'div' : el.tagName.toLowerCase());
    transEl.className = 'bilingual-trans trans-pending';
    transEl.textContent = '…';
    if (el.tagName === 'LI' || el.tagName === 'TD' || el.tagName === 'TH') {
      el.appendChild(transEl);
    } else {
      el.insertAdjacentElement('afterend', transEl);
    }
    items.push({ text: el.textContent.trim(), targetEl: transEl, isTitle: false });
  }

  if (items.length === 0) return;

  const batchSize = settings.translationEngine === 'ai-api' ? 8 : 6;
  let doneCount = 0;

  for (let i = 0; i < items.length; i += batchSize) {
    if (signal && signal.aborted) return;
    const slice = items.slice(i, i + batchSize);
    const texts = slice.map((item) => item.text);

    const translated = await translateTexts(texts, settings, {
      sourceLangHint: article.lang || 'en',
      signal,
      onStatus: (msg) => onProgress && onProgress({ status: msg, done: doneCount, total: items.length }),
    });

    if (signal && signal.aborted) return;

    slice.forEach((item, idx) => {
      item.targetEl.textContent = translated[idx] || item.text;
      item.targetEl.classList.remove('trans-pending');
    });

    doneCount += slice.length;
    if (onProgress) {
      onProgress({
        done: doneCount,
        total: items.length,
        status: doneCount < items.length ? `翻譯進度 ${doneCount}/${items.length}` : '翻譯完成',
      });
    }
  }
}

// ---------------- Optional AI Article Summary (BYOK) ----------------

export async function summarizeArticleAI(article, settings, signal) {
  const endpoint = (settings.aiEndpoint || '').trim();
  const apiKey = (settings.aiApiKey || '').trim();
  const model = (settings.aiModel || 'gemini-2.5-flash').trim();

  if (!endpoint) throw new Error('請先在設定中設定 AI API Endpoint。');
  if (!apiKey && !endpoint.includes('localhost') && !endpoint.includes('127.0.0.1')) {
    throw new Error('請先在設定中填入 AI API Key（或使用本機 Ollama）。');
  }

  const cacheKey = makeCacheKey(`summary:${model}`, settings.targetLang, article.id + article.title);
  const cached = await getTranslationCache(cacheKey);
  if (cached) return cached;

  const div = document.createElement('div');
  div.innerHTML = article.contentHtml || '';
  const plain = (div.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 6000);
  const targetName = getLangLabel(settings.targetLang || 'zh-TW');

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model,
      temperature: 0.3,
      messages: [
        {
          role: 'system',
          content: `你是專業的科技與新聞編輯。請用簡潔、條列式的 ${targetName} 整理文章核心重點（3 到 5 點，開頭一句話總結），不要廢話。`,
        },
        {
          role: 'user',
          content: `標題：${article.title}\n來源：${article.feedTitle}\n\n內文：\n${plain || article.excerpt}`,
        },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`AI 摘要失敗 (${res.status}): ${errText.slice(0, 140)}`);
  }

  const data = await res.json();
  const summary = data?.choices?.[0]?.message?.content?.trim();
  if (!summary) throw new Error('AI 未回傳摘要內容。');

  await setTranslationCache(cacheKey, summary);
  return summary;
}

/**
 * Test AI API connection from Settings modal.
 */
export async function testAIConnection(settings) {
  const res = await translateBatchAI(['Hello, RSS reader!'], settings.targetLang || 'zh-TW', settings);
  return res[0];
}
