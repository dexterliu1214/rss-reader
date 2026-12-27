/**
 * Persistent Storage Layer
 * - localStorage: settings, feeds, readIds, starredIds, UI state
 * - IndexedDB: cached articles & translation cache (no 5MB limit)
 */

import { DEFAULT_FEEDS } from './feeds-default.js';

const LS_KEYS = {
  FEEDS: 'rss_reader_feeds_v1',
  SETTINGS: 'rss_reader_settings_v1',
  READ_IDS: 'rss_reader_read_ids_v1',
  STARRED_IDS: 'rss_reader_starred_ids_v1',
  COLLAPSED_CATS: 'rss_reader_collapsed_cats_v1',
};

export const DEFAULT_SETTINGS = {
  theme: 'auto', // 'auto' | 'light' | 'sepia' | 'dark'
  fontFamily: 'sans', // 'sans' | 'serif'
  fontSize: 17, // 14..22
  lineHeight: 1.8, // 1.5..2.1
  readerAlign: 'left', // 'left' | 'center'
  sidebarWidth: 256, // 180..440
  listWidth: 360, // 240..640
  sidebarCollapsed: false,
  // Reading & Full-text settings
  autoFullTextMode: 'smart', // 'smart' | 'always' | 'manual'
  autoConvertS2T: true, // Auto-convert Simplified Chinese -> Traditional Chinese (Taiwan)
  s2tUseTaiwanPhrases: true, // Use Taiwan phrasing (cn -> twp) vs char-only (cn -> tw)
  // Translation settings
  translationEngine: 'google', // 'google' | 'chrome-ai' | 'mymemory' | 'ai-api'
  targetLang: 'zh-TW', // 'zh-TW' | 'zh-CN' | 'en' | 'ja'
  defaultTranslateMode: 'bilingual', // 'original' | 'bilingual' | 'translated'
  autoTranslateForeign: false,
  translateListTitles: false,
  // Optional AI API (BYOK - stored locally only)
  aiProvider: 'gemini', // 'gemini' | 'openai' | 'ollama' | 'custom'
  aiEndpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  aiApiKey: '',
  aiModel: 'gemini-2.5-flash',
  // Proxy settings
  customProxyUrl: '', // e.g., https://my-worker.workers.dev/?url=
  proxyTimeoutMs: 12000,
  autoRefreshMinutes: 0, // 0 = manual only
};

// ---------------- localStorage helpers ----------------

export function loadFeeds() {
  try {
    const raw = localStorage.getItem(LS_KEYS.FEEDS);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.warn('Failed to load feeds from localStorage:', e);
  }
  return structuredClone(DEFAULT_FEEDS);
}

export function saveFeeds(feeds) {
  localStorage.setItem(LS_KEYS.FEEDS, JSON.stringify(feeds));
}

export function resetFeedsToDefault() {
  const defaults = structuredClone(DEFAULT_FEEDS);
  saveFeeds(defaults);
  return defaults;
}

export function loadSettings() {
  try {
    const raw = localStorage.getItem(LS_KEYS.SETTINGS);
    if (raw) {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    }
  } catch (e) {
    console.warn('Failed to load settings:', e);
  }
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(settings) {
  localStorage.setItem(LS_KEYS.SETTINGS, JSON.stringify(settings));
}

export function loadIdSet(keyName) {
  try {
    const raw = localStorage.getItem(LS_KEYS[keyName]);
    if (raw) return new Set(JSON.parse(raw));
  } catch (e) {
    console.warn(`Failed to load ${keyName}:`, e);
  }
  return new Set();
}

export function saveIdSet(keyName, set) {
  // Keep read IDs bounded to latest 5000 entries to prevent unbounded growth
  const arr = Array.from(set);
  const trimmed = keyName === 'READ_IDS' && arr.length > 5000 ? arr.slice(-5000) : arr;
  localStorage.setItem(LS_KEYS[keyName], JSON.stringify(trimmed));
}

// ---------------- IndexedDB helpers ----------------

const DB_NAME = 'PureRSSReaderDB';
const DB_VERSION = 2;
const STORE_ARTICLES = 'articles'; // keyed by feedId -> { feedId, fetchedAt, items }
const STORE_TRANSLATIONS = 'translations'; // keyed by cacheKey -> { key, value, updatedAt }
const STORE_FULLTEXT = 'fulltext'; // keyed by articleId -> { articleId, html, fetchedAt }

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_ARTICLES)) {
        db.createObjectStore(STORE_ARTICLES, { keyPath: 'feedId' });
      }
      if (!db.objectStoreNames.contains(STORE_TRANSLATIONS)) {
        db.createObjectStore(STORE_TRANSLATIONS, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_FULLTEXT)) {
        db.createObjectStore(STORE_FULLTEXT, { keyPath: 'articleId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export async function saveFeedArticles(feedId, items, meta = {}) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_ARTICLES, 'readwrite');
      tx.objectStore(STORE_ARTICLES).put({
        feedId,
        fetchedAt: Date.now(),
        items,
        meta,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('IndexedDB saveFeedArticles failed:', e);
  }
}

export async function loadAllCachedFeeds() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_ARTICLES, 'readonly');
      const req = tx.objectStore(STORE_ARTICLES).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    console.warn('IndexedDB loadAllCachedFeeds failed:', e);
    return [];
  }
}

export async function deleteFeedCache(feedId) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_ARTICLES, 'readwrite');
      tx.objectStore(STORE_ARTICLES).delete(feedId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('IndexedDB deleteFeedCache failed:', e);
  }
}

export async function getTranslationCache(key) {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_TRANSLATIONS, 'readonly');
      const req = tx.objectStore(STORE_TRANSLATIONS).get(key);
      req.onsuccess = () => resolve(req.result ? req.result.value : null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function setTranslationCache(key, value) {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_TRANSLATIONS, 'readwrite');
      tx.objectStore(STORE_TRANSLATIONS).put({
        key,
        value,
        updatedAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore cache write failure
  }
}

const FULLTEXT_CACHE_VERSION = 3;

export async function getFullTextCache(articleId) {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_FULLTEXT, 'readonly');
      const req = tx.objectStore(STORE_FULLTEXT).get(articleId);
      req.onsuccess = () => {
        const res = req.result;
        resolve(res && res.version === FULLTEXT_CACHE_VERSION ? res : null);
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function setFullTextCache(articleId, html) {
  try {
    const db = await openDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_FULLTEXT, 'readwrite');
      tx.objectStore(STORE_FULLTEXT).put({
        articleId,
        html,
        version: FULLTEXT_CACHE_VERSION,
        fetchedAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // ignore cache failure
  }
}

export async function clearAllCaches() {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_ARTICLES, STORE_TRANSLATIONS, STORE_FULLTEXT], 'readwrite');
      tx.objectStore(STORE_ARTICLES).clear();
      tx.objectStore(STORE_TRANSLATIONS).clear();
      tx.objectStore(STORE_FULLTEXT).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('clearAllCaches failed:', e);
  }
}
