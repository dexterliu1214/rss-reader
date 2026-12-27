/**
 * Sky RSS — Main Application Controller
 */

import {
  loadFeeds,
  saveFeeds,
  resetFeedsToDefault,
  loadSettings,
  saveSettings,
  loadIdSet,
  saveIdSet,
  saveFeedArticles,
  loadAllCachedFeeds,
  deleteFeedCache,
  getFullTextCache,
  clearAllCaches,
} from './storage.js';
import { parseOPML, exportOPML, generateFeedId } from './opml.js';
import { categorizeFeed, autoCategorizeFeeds } from './categorizer.js';
import {
  fetchFeed,
  fetchFeedsBatch,
  mergeFeedArticles,
  detectTextLanguage,
} from './rss-fetcher.js?v=20261217b';
import { fetchFullArticle, isLikelyExcerpt } from './fulltext.js?v=20261217b';
import {
  detectBrowserCapabilities,
  isForeignLanguage,
  prewarmChromeTranslator,
  translateTexts,
  applyArticleTranslation,
  clearArticleTranslation,
  summarizeArticleAI,
  testAIConnection,
  getLangLabel,
} from './translator.js';
import {
  ensureS2TReady,
  isS2TReady,
  convertTextIfSimplified,
  convertElementIfSimplified,
} from './s2t.js';

// ==================== APPLICATION STATE ====================

const AUTO_SYNC_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes between automatic tab-focus / startup syncs

const state = {
  feeds: [],
  settings: null,
  articlesByFeed: new Map(), // feedId -> Article[]
  feedErrors: new Map(), // feedId -> error string
  readIds: new Set(),
  starredIds: new Set(),
  collapsedCats: new Set(),

  // Navigation & filters
  activeView: 'all', // 'all' | 'unread' | 'today' | 'starred' | 'feed'
  activeFeedId: null,
  listFilter: 'all', // 'all' | 'unread'
  searchQuery: '',

  // Active reading state
  selectedArticleId: null,
  currentTranslateMode: 'original', // 'original' | 'bilingual' | 'translated'
  isShowingFullText: false,
  currentFullTextHtml: null,
  isSyncing: false,
  lastSyncAt: 0,

  // List title translations (articleId -> translated title)
  translatedTitles: new Map(),

  // Abort controllers for in-flight operations
  translateAbort: null,
  fullTextAbort: null,
  summaryAbort: null,
};

// ==================== DOM REFERENCES ====================

const $ = (id) => document.getElementById(id);

const dom = {
  app: $('app'),
  sidebar: $('sidebar'),
  sidebarBackdrop: $('sidebar-backdrop'),
  resizerSidebar: $('resizer-sidebar'),
  resizerList: $('resizer-list'),
  feedsTree: $('feeds-tree'),
  feedTotalCount: $('feed-total-count'),
  countAll: $('count-all'),
  countUnread: $('count-unread'),
  countToday: $('count-today'),
  countStarred: $('count-starred'),

  btnRefreshAll: $('btn-refresh-all'),
  btnOpenSettings: $('btn-open-settings'),
  btnCollapseSidebar: $('btn-collapse-sidebar'),
  btnAutoCategorize: $('btn-auto-categorize'),
  btnOpenAddFeed: $('btn-open-add-feed'),
  inputImportOpml: $('input-import-opml'),
  btnExportOpml: $('btn-export-opml'),
  btnShortcuts: $('btn-shortcuts'),

  btnMobileMenu: $('btn-mobile-menu'),
  btnMobileBack: $('btn-mobile-back'),
  listHeading: $('list-heading'),
  listSubtitle: $('list-subtitle'),
  btnTranslateTitles: $('btn-translate-titles'),
  btnMarkAllRead: $('btn-mark-all-read'),
  inputSearch: $('input-search'),
  syncBar: $('sync-bar'),
  syncStatusText: $('sync-status-text'),
  syncStatusCount: $('sync-status-count'),
  syncProgressFill: $('sync-progress-fill'),
  articleList: $('article-list'),

  readerToolbar: $('reader-toolbar'),
  readerEmpty: $('reader-empty'),
  emptyStateDesc: $('empty-state-desc'),
  emptyStateActions: $('empty-state-actions'),
  btnEmptyImport: $('btn-empty-import'),
  btnEmptyAdd: $('btn-empty-add'),
  readerScroll: $('reader-scroll'),
  readerFeedTitle: $('reader-feed-title'),
  readerFulltextBadge: $('reader-fulltext-badge'),
  readerS2tBadge: $('reader-s2t-badge'),
  readerLangBadge: $('reader-lang-badge'),
  readerTitle: $('reader-title'),
  readerAuthor: $('reader-author'),
  readerDate: $('reader-date'),
  readerReadingTime: $('reader-reading-time'),
  readerBody: $('reader-body'),
  excerptBanner: $('excerpt-banner'),
  btnBannerFulltext: $('btn-banner-fulltext'),
  btnLoadFulltext: $('btn-load-fulltext'),
  fulltextBtnLabel: $('fulltext-btn-label'),
  translateModeGroup: $('translate-mode-group'),
  translateProgressPill: $('translate-progress-pill'),
  btnAiSummary: $('btn-ai-summary'),
  aiSummaryBox: $('ai-summary-box'),
  aiSummaryContent: $('ai-summary-content'),
  btnCloseSummary: $('btn-close-summary'),
  btnToggleStar: $('btn-toggle-star'),
  btnToggleRead: $('btn-toggle-read'),
  btnAppearance: $('btn-appearance'),
  appearancePopover: $('appearance-popover'),
  fontSizeVal: $('font-size-val'),
  btnFontDec: $('btn-font-dec'),
  btnFontInc: $('btn-font-inc'),
  btnOpenOriginal: $('btn-open-original'),
  footerOriginalLink: $('footer-original-link'),
  btnPrevArticle: $('btn-prev-article'),
  btnNextArticle: $('btn-next-article'),

  // Settings modal
  modalSettings: $('modal-settings'),
  setAutoFulltext: $('set-auto-fulltext'),
  setAutoS2t: $('set-auto-s2t'),
  setS2tTwp: $('set-s2t-twp'),
  browserAiNotice: $('browser-ai-notice'),
  setTranslationEngine: $('set-translation-engine'),
  setTargetLang: $('set-target-lang'),
  setDefaultMode: $('set-default-mode'),
  setAutoTranslate: $('set-auto-translate'),
  setAiEndpoint: $('set-ai-endpoint'),
  setAiKey: $('set-ai-key'),
  setAiModel: $('set-ai-model'),
  btnTestAi: $('btn-test-ai'),
  aiTestResult: $('ai-test-result'),
  setCustomProxy: $('set-custom-proxy'),
  btnClearCache: $('btn-clear-cache'),
  btnResetFeeds: $('btn-reset-feeds'),
  btnSaveSettings: $('btn-save-settings'),

  // Add feed modal
  modalAddFeed: $('modal-add-feed'),
  formAddFeed: $('form-add-feed'),
  inputFeedUrl: $('input-feed-url'),
  inputFeedTitle: $('input-feed-title'),
  inputFeedCategory: $('input-feed-category'),
  categorySuggestions: $('category-suggestions'),

  modalShortcuts: $('modal-shortcuts'),
  toastContainer: $('toast-container'),
};

// ==================== INITIALIZATION ====================

async function init() {
  state.feeds = loadFeeds();
  state.settings = loadSettings();
  state.readIds = loadIdSet('READ_IDS');
  state.starredIds = loadIdSet('STARRED_IDS');
  state.collapsedCats = loadIdSet('COLLAPSED_CATS');

  applyAppearanceSettings();
  bindEvents();

  // Load cached articles from IndexedDB immediately for instant paint
  const cachedFeeds = await loadAllCachedFeeds();
  const feedById = new Map(state.feeds.map((f) => [f.id, f]));
  const fetchedAtByFeed = new Map();
  for (const entry of cachedFeeds) {
    const feed = feedById.get(entry.feedId);
    if (feed && Array.isArray(entry.items)) {
      if (entry.fetchedAt) fetchedAtByFeed.set(entry.feedId, entry.fetchedAt);
      const xmlBase = (feed.xmlUrl || '').replace(/^http:\/\//i, 'https://').replace(/\?.*$/, '').replace(/\/+$/, '').toLowerCase();
      const cleaned = entry.items.filter((item) => {
        const linkBase = (item.link || '').replace(/^http:\/\//i, 'https://').replace(/\?.*$/, '').replace(/\/+$/, '').toLowerCase();
        if (xmlBase && linkBase === xmlBase) return false;
        if (/(?:[?&]paged=\d+)/i.test(item.link || '') && /(?:\/feed|\/rss|\.xml)/i.test(item.link || '')) return false;
        return true;
      });
      state.articlesByFeed.set(entry.feedId, cleaned);
      if (cleaned.length !== entry.items.length) {
        saveFeedArticles(entry.feedId, cleaned);
      }
    }
  }

  // Re-infer accurate feed languages from synced articles (fixes Chinese sites with English brand names like iThome/Solidot/4Gamers)
  reconcileFeedLanguages();

  if (state.settings.translateListTitles) {
    dom.btnTranslateTitles.classList.add('active');
  }

  renderSidebar();
  renderArticleList();

  // Lazily load local OpenCC Simplified->Traditional dictionary in background, then refresh UI cleanly
  if (state.settings.autoConvertS2T !== false) {
    ensureS2TReady().then((ok) => {
      if (!ok || state.settings.autoConvertS2T === false) return;
      renderSidebar();
      renderArticleList();
      if (state.selectedArticleId) {
        const cur = findArticleById(state.selectedArticleId);
        if (cur && state.currentTranslateMode === 'original') {
          renderCurrentArticleBody(cur);
        }
      }
    });
  }

  // Compute last full sync timestamp from cached feeds and auto-sync if empty or stale (>5 min)
  if (state.feeds.length > 0) {
    const timestamps = state.feeds.map((f) => fetchedAtByFeed.get(f.id) || 0);
    state.lastSyncAt = timestamps.length > 0 ? Math.min(...timestamps) : 0;

    if (getAllArticles().length === 0) {
      syncAllFeeds();
    } else if (!state.lastSyncAt || Date.now() - state.lastSyncAt >= AUTO_SYNC_COOLDOWN_MS) {
      syncAllFeeds({ silent: true });
    }
  }
}

function maybeS2T(text) {
  if (!text || state.settings?.autoConvertS2T === false || !isS2TReady()) return text;
  return convertTextIfSimplified(text, {
    useTaiwanPhrases: state.settings.s2tUseTaiwanPhrases !== false,
  });
}

// ==================== DATA HELPERS ====================

function getAllArticles() {
  const all = [];
  for (const feed of state.feeds) {
    const items = state.articlesByFeed.get(feed.id);
    if (items && items.length) {
      all.push(...items);
    }
  }
  all.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  return all;
}

function getFilteredArticles() {
  let list = getAllArticles();
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todayTs = startOfToday.getTime();

  if (state.activeView === 'unread') {
    list = list.filter((a) => !state.readIds.has(a.id));
  } else if (state.activeView === 'today') {
    list = list.filter((a) => (a.publishedAt || 0) >= todayTs);
  } else if (state.activeView === 'starred') {
    list = list.filter((a) => state.starredIds.has(a.id));
  } else if (state.activeView === 'feed' && state.activeFeedId) {
    list = list.filter((a) => a.feedId === state.activeFeedId);
  }

  if (state.listFilter === 'unread' && state.activeView !== 'unread') {
    list = list.filter((a) => !state.readIds.has(a.id));
  }

  const q = state.searchQuery.trim().toLowerCase();
  if (q) {
    list = list.filter(
      (a) =>
        (a.title || '').toLowerCase().includes(q) ||
        maybeS2T(a.title || '').toLowerCase().includes(q) ||
        (a.excerpt || '').toLowerCase().includes(q) ||
        (a.feedTitle || '').toLowerCase().includes(q) ||
        maybeS2T(a.feedTitle || '').toLowerCase().includes(q) ||
        (state.translatedTitles.get(a.id) || '').toLowerCase().includes(q)
    );
  }

  return list;
}

function findArticleById(id) {
  if (!id) return null;
  for (const items of state.articlesByFeed.values()) {
    const found = items.find((a) => a.id === id);
    if (found) return found;
  }
  return null;
}

function inferFeedLangFromArticles(articles) {
  if (!articles || articles.length === 0) return '';
  const sample = articles.slice(0, 12);
  let zhCount = 0;
  let jaCount = 0;
  let enCount = 0;
  for (const a of sample) {
    // Re-evaluate language using improved tech-friendly CJK threshold
    const lang = detectTextLanguage(`${a.title || ''} ${a.excerpt || ''}`);
    a.lang = lang;
    if (lang === 'zh') zhCount++;
    else if (lang === 'ja') jaCount++;
    else enCount++;
  }
  if (zhCount >= Math.max(2, sample.length * 0.35)) return 'zh';
  if (jaCount >= Math.max(2, sample.length * 0.35)) return 'ja';
  if (enCount > 0) return 'en';
  return '';
}

function reconcileFeedLanguages() {
  let changed = false;
  for (const feed of state.feeds) {
    const items = state.articlesByFeed.get(feed.id) || [];
    const inferred = inferFeedLangFromArticles(items);
    if (inferred && inferred !== feed.lang) {
      feed.lang = inferred;
      changed = true;
    } else if (!inferred && feed.lang === 'en') {
      // Clear unverified English guess if feed has no articles yet
      feed.lang = '';
      changed = true;
    }
  }
  if (changed) saveFeeds(state.feeds);
}

// ==================== SYNCING FEEDS ====================

/**
 * Order feeds so the currently viewed feed, uncached feeds, and high-frequency news feeds
 * sync first (ensuring they get real-time raw XML slots before any proxy rate limit).
 */
function prioritizeFeedsForSync(feeds) {
  const now = Date.now();
  const threeDaysAgo = now - 3 * 24 * 60 * 60 * 1000;
  const activeId = state.activeView === 'feed' ? state.activeFeedId : null;

  const scoreFeed = (feed) => {
    if (activeId && feed.id === activeId) return Number.MAX_SAFE_INTEGER;
    const items = state.articlesByFeed.get(feed.id) || [];
    if (items.length === 0) return 1e14; // Uncached feeds get immediate priority
    const recentCount = items.filter((a) => (a.publishedAt || 0) >= threeDaysAgo).length;
    const latestTs = items[0]?.publishedAt || 0;
    // Daily/hourly news feeds (high recentCount + fresh latestTs) rank above weekly/monthly blogs
    return recentCount * 1e12 + latestTs;
  };

  return [...feeds].sort((a, b) => scoreFeed(b) - scoreFeed(a));
}

function maybeAutoSyncOnActivate() {
  if (document.visibilityState !== 'visible') return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (state.isSyncing || state.feeds.length === 0) return;
  if (Date.now() - state.lastSyncAt < AUTO_SYNC_COOLDOWN_MS) return;
  syncAllFeeds({ silent: true });
}

async function syncAllFeeds(options = {}) {
  const silent = Boolean(options && typeof options === 'object' && options.silent);
  if (state.isSyncing) return;
  if (state.feeds.length === 0) {
    if (!silent) showToast('目前沒有訂閱源，請先匯入 OPML 或新增訂閱源');
    return;
  }
  state.isSyncing = true;
  state.lastSyncAt = Date.now();
  dom.btnRefreshAll.querySelector('.icon-sync')?.classList.add('spinning');
  dom.syncBar.classList.remove('hidden');
  dom.syncProgressFill.style.width = '4%';
  dom.syncStatusText.textContent = silent ? '正在背景更新訂閱源…' : '正在即時同步訂閱源…';
  dom.syncStatusCount.textContent = `0 / ${state.feeds.length}`;

  let okCount = 0;
  let failCount = 0;
  let totalAddedCount = 0;

  try {
    const orderedFeeds = prioritizeFeedsForSync(state.feeds);
    await fetchFeedsBatch(
      orderedFeeds,
      {
        concurrency: 3,
        isBatch: true,
        customProxyUrl: state.settings.customProxyUrl,
        timeoutMs: state.settings.proxyTimeoutMs || 9000,
      },
      async ({ completed, total, feed, result }) => {
        const pct = Math.round((completed / total) * 100);
        dom.syncProgressFill.style.width = `${pct}%`;
        dom.syncStatusText.textContent = `已處理：${feed.title}`;
        dom.syncStatusCount.textContent = `${completed} / ${total}`;

        if (result.ok) {
          okCount++;
          state.feedErrors.delete(feed.id);
          const prev = state.articlesByFeed.get(feed.id) || [];
          const { merged, addedCount } = mergeFeedArticles(prev, result.items);
          totalAddedCount += addedCount;
          state.articlesByFeed.set(feed.id, merged);
          const inferredLang = inferFeedLangFromArticles(merged);
          if (inferredLang && inferredLang !== feed.lang) {
            feed.lang = inferredLang;
            saveFeeds(state.feeds);
          }
          await saveFeedArticles(feed.id, merged, { proxyUsed: result.proxyUsed });
        } else {
          failCount++;
          state.feedErrors.set(feed.id, result.error || '同步失敗');
        }

        renderSidebar();
        renderArticleList();
      }
    );

    // Automatically refine any still-uncategorized feeds using their newly fetched article titles
    const { updatedCount } = await autoCategorizeFeeds(
      state.feeds,
      state.articlesByFeed,
      state.settings,
      { onlyUncategorized: true, allowAI: false }
    );
    if (updatedCount > 0) {
      saveFeeds(state.feeds);
      renderSidebar();
    }

    if (silent) {
      if (totalAddedCount > 0) {
        showToast(`已自動更新：新增 ${totalAddedCount} 篇新文章`, 'success');
      }
    } else if (failCount === 0) {
      showToast(
        totalAddedCount > 0
          ? `同步完成：新增 ${totalAddedCount} 篇新文章（已檢查 ${okCount} 個訂閱源）`
          : `同步完成，全部 ${okCount} 個訂閱源皆已是最新`,
        'success'
      );
    } else {
      showToast(
        totalAddedCount > 0
          ? `同步完成：新增 ${totalAddedCount} 篇（${okCount} 個成功，${failCount} 個失敗）`
          : `同步完成：${okCount} 個成功，${failCount} 個失敗（滑鼠移至紅點可查看原因）`
      );
    }
  } finally {
    state.isSyncing = false;
    state.lastSyncAt = Date.now();
    dom.btnRefreshAll.querySelector('.icon-sync')?.classList.remove('spinning');
    setTimeout(() => {
      dom.syncBar.classList.add('hidden');
    }, 600);
  }
}

async function syncSingleFeed(feed) {
  showToast(`正在即時更新「${feed.title}」…`);
  const res = await fetchFeed(feed, {
    isBatch: false,
    customProxyUrl: state.settings.customProxyUrl,
    timeoutMs: state.settings.proxyTimeoutMs || 12000,
  });

  if (res.ok) {
    state.feedErrors.delete(feed.id);
    const prev = state.articlesByFeed.get(feed.id) || [];
    const { merged, addedCount } = mergeFeedArticles(prev, res.items);
    state.articlesByFeed.set(feed.id, merged);
    const inferredLang = inferFeedLangFromArticles(merged);
    if (inferredLang && inferredLang !== feed.lang) {
      feed.lang = inferredLang;
      saveFeeds(state.feeds);
    }
    await saveFeedArticles(feed.id, merged, { proxyUsed: res.proxyUsed });
    renderSidebar();
    renderArticleList();
    showToast(
      addedCount > 0
        ? `「${feed.title}」已更新（新增 ${addedCount} 篇，共 ${merged.length} 篇）`
        : `「${feed.title}」已是最新（共 ${merged.length} 篇）`,
      'success'
    );
  } else {
    state.feedErrors.set(feed.id, res.error || '抓取失敗');
    renderSidebar();
    showToast(`「${feed.title}」更新失敗：${res.error}`, 'error');
  }
}

// ==================== RENDERING: SIDEBAR ====================

function renderSidebar() {
  const all = getAllArticles();
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todayTs = startOfToday.getTime();

  const unreadCount = all.filter((a) => !state.readIds.has(a.id)).length;
  const todayCount = all.filter((a) => (a.publishedAt || 0) >= todayTs).length;
  const starredCount = all.filter((a) => state.starredIds.has(a.id)).length;

  dom.countAll.textContent = all.length;
  dom.countUnread.textContent = unreadCount;
  dom.countToday.textContent = todayCount;
  dom.countStarred.textContent = starredCount;
  dom.feedTotalCount.textContent = state.feeds.length;

  // Smart view active highlight
  document.querySelectorAll('.smart-views .nav-item').forEach((btn) => {
    const view = btn.getAttribute('data-view');
    btn.classList.toggle('active', state.activeView === view);
  });

  // Group feeds by category
  const groups = new Map();
  for (const feed of state.feeds) {
    const cat = feed.category || '未分類';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(feed);
  }

  dom.feedsTree.innerHTML = '';

  // Update welcome empty state prompt depending on whether user has feeds
  const hasFeeds = state.feeds.length > 0;
  if (dom.emptyStateActions) {
    dom.emptyStateActions.classList.toggle('hidden', hasFeeds);
  }
  if (dom.emptyStateDesc) {
    dom.emptyStateDesc.innerHTML = hasFeeds
      ? '點選左側文章開始閱讀，支援自動<strong>載入完整內容</strong>與<strong>沉浸式雙語翻譯</strong>。'
      : '匯入您的 OPML 訂閱檔或手動新增 RSS 網址即可開始閱讀，支援自動<strong>載入完整內容</strong>與<strong>沉浸式雙語翻譯</strong>。';
  }

  if (!hasFeeds) {
    dom.feedsTree.innerHTML =
      '<div class="sidebar-empty-hint">尚未新增訂閱源<br/>可點擊下方「匯入 OPML」或上方「+ 新增」</div>';
    return;
  }

  for (const [cat, feeds] of groups.entries()) {
    const groupEl = document.createElement('div');
    groupEl.className = 'cat-group' + (state.collapsedCats.has(cat) ? ' collapsed' : '');

    const catUnread = feeds.reduce((sum, f) => {
      const items = state.articlesByFeed.get(f.id) || [];
      return sum + items.filter((a) => !state.readIds.has(a.id)).length;
    }, 0);

    const headerBtn = document.createElement('button');
    headerBtn.className = 'cat-header';
    headerBtn.innerHTML = `
      <span class="cat-header-left">
        <span class="cat-chevron">▾</span>
        <span>${escapeHtml(cat)}</span>
      </span>
      ${catUnread > 0 ? `<span class="badge">${catUnread}</span>` : ''}
    `;
    headerBtn.addEventListener('click', () => {
      if (state.collapsedCats.has(cat)) {
        state.collapsedCats.delete(cat);
      } else {
        state.collapsedCats.add(cat);
      }
      saveIdSet('COLLAPSED_CATS', state.collapsedCats);
      groupEl.classList.toggle('collapsed');
    });

    const listEl = document.createElement('div');
    listEl.className = 'cat-feeds';

    for (const feed of feeds) {
      const items = state.articlesByFeed.get(feed.id) || [];
      const feedUnread = items.filter((a) => !state.readIds.has(a.id)).length;
      const err = state.feedErrors.get(feed.id);
      const isActive = state.activeView === 'feed' && state.activeFeedId === feed.id;
      const faviconUrl = getFaviconUrl(feed.htmlUrl || feed.xmlUrl);

      const itemEl = document.createElement('div');
      itemEl.className = 'feed-item' + (isActive ? ' active' : '');
      const displayFeedTitle = maybeS2T(feed.title);
      itemEl.title = err ? `${displayFeedTitle}\n⚠️ 同步失敗：${err}` : displayFeedTitle;

      const langBadge =
        feed.lang && feed.lang !== 'zh'
          ? `<span class="feed-lang-tag">${escapeHtml(feed.lang.toUpperCase())}</span>`
          : '';

      itemEl.innerHTML = `
        <div class="feed-item-left">
          <img class="feed-favicon" src="${faviconUrl}" alt="" loading="lazy" onerror="this.style.visibility='hidden'" />
          <span class="feed-name">${escapeHtml(displayFeedTitle)}</span>
          ${langBadge}
        </div>
        <div class="feed-item-right">
          ${err ? `<span class="feed-status-dot error" title="${escapeHtml(err)}"></span>` : ''}
          ${feedUnread > 0 ? `<span class="badge feed-unread-num">${feedUnread}</span>` : ''}
          <span class="feed-actions-hover">
            <button class="mini-icon-btn" data-action="edit-cat" title="變更分類資料夾">✎</button>
            <button class="mini-icon-btn" data-action="sync" title="單獨更新此訂閱源">↻</button>
            <button class="mini-icon-btn danger" data-action="delete" title="移除訂閱源">✕</button>
          </span>
        </div>
      `;

      itemEl.addEventListener('click', (e) => {
        const actionBtn = e.target.closest('[data-action]');
        if (actionBtn) {
          e.stopPropagation();
          const action = actionBtn.getAttribute('data-action');
          if (action === 'edit-cat') editFeedCategory(feed);
          if (action === 'sync') syncSingleFeed(feed);
          if (action === 'delete') removeFeed(feed);
          return;
        }
        state.activeView = 'feed';
        state.activeFeedId = feed.id;
        dom.articleList.scrollTop = 0;
        closeMobileSidebar();
        renderSidebar();
        renderArticleList();
      });

      listEl.appendChild(itemEl);
    }

    groupEl.appendChild(headerBtn);
    groupEl.appendChild(listEl);
    dom.feedsTree.appendChild(groupEl);
  }
}

// ==================== RENDERING: ARTICLE LIST ====================

function renderArticleList() {
  const articles = getFilteredArticles();

  // Heading
  const viewNames = {
    all: '全部文章',
    unread: '未讀文章',
    today: '今日更新',
    starred: '已收藏',
  };
  if (state.activeView === 'feed') {
    const feed = state.feeds.find((f) => f.id === state.activeFeedId);
    dom.listHeading.textContent = feed ? maybeS2T(feed.title) : '訂閱源';
  } else {
    dom.listHeading.textContent = viewNames[state.activeView] || '全部文章';
  }
  dom.listSubtitle.textContent = `${articles.length} 篇文章`;

  dom.articleList.innerHTML = '';

  if (articles.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    empty.innerHTML = state.feeds.length === 0
      ? '尚未匯入任何訂閱源。<br/>請點擊左下角「匯入 OPML」或「+ 新增」開始閱讀。'
      : state.isSyncing
      ? '正在從訂閱源載入最新文章，請稍候…'
      : '目前沒有符合條件的文章。<br/>可點擊左上角 ↻ 同步更新，或切換篩選條件。';
    dom.articleList.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const article of articles) {
    const isRead = state.readIds.has(article.id);
    const isStarred = state.starredIds.has(article.id);
    const isSelected = state.selectedArticleId === article.id;
    const translatedTitle = state.translatedTitles.get(article.id);
    const foreign = isForeignLanguage(article.lang, state.settings.targetLang);

    const card = document.createElement('article');
    card.className =
      'article-card' +
      (isRead ? ' is-read' : '') +
      (isSelected ? ' selected' : '');
    card.dataset.articleId = article.id;
    card.setAttribute('role', 'listitem');

    const displayFeedName = maybeS2T(article.feedTitle);
    const displayTitle = maybeS2T(article.title);

    card.innerHTML = `
      <span class="unread-dot" aria-hidden="true"></span>
      <div class="card-main">
        <div class="card-meta">
          ${isStarred ? '<span class="card-star" title="已收藏">★</span>' : ''}
          <span class="card-feed">${escapeHtml(displayFeedName)}</span>
          ${foreign ? `<span class="feed-lang-tag">${escapeHtml((article.lang || 'en').toUpperCase())}</span>` : ''}
          <span class="card-time">${formatRelativeTime(article.publishedAt)}</span>
        </div>
        <h2 class="card-title">${escapeHtml(displayTitle)}</h2>
        ${
          state.settings.translateListTitles && translatedTitle
            ? `<div class="card-title-trans">${escapeHtml(translatedTitle)}</div>`
            : ''
        }
      </div>
      ${
        article.thumbnail
          ? `<img class="card-thumb" src="${escapeHtml(article.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" />`
          : ''
      }
    `;

    card.addEventListener('click', () => selectArticle(article.id));
    frag.appendChild(card);
  }

  dom.articleList.appendChild(frag);

  if (state.settings.translateListTitles) {
    translateVisibleListTitles(articles);
  }
}

async function translateVisibleListTitles(articles) {
  const targets = articles
    .filter(
      (a) =>
        isForeignLanguage(a.lang, state.settings.targetLang) &&
        !state.translatedTitles.has(a.id)
    )
    .slice(0, 30);

  if (targets.length === 0) return;

  try {
    const translated = await translateTexts(
      targets.map((a) => a.title),
      state.settings,
      { sourceLangHint: 'en' }
    );
    targets.forEach((a, i) => {
      if (translated[i]) {
        state.translatedTitles.set(a.id, translated[i]);
        // Update DOM card directly without full rerender
        const card = dom.articleList.querySelector(`[data-article-id="${a.id}"]`);
        if (card && !card.querySelector('.card-title-trans')) {
          const titleEl = card.querySelector('.card-title');
          if (titleEl) {
            const div = document.createElement('div');
            div.className = 'card-title-trans';
            div.textContent = translated[i];
            titleEl.insertAdjacentElement('afterend', div);
          }
        }
      }
    });
  } catch (err) {
    console.warn('List title translation error:', err);
  }
}

// ==================== RENDERING: ARTICLE READER ====================

async function selectArticle(articleId) {
  const article = findArticleById(articleId);
  if (!article) return;

  // Cancel any in-flight operations from previous article
  cancelReaderOperations();

  state.selectedArticleId = articleId;
  state.isShowingFullText = false;
  state.currentFullTextHtml = null;

  // Mark as read automatically
  if (!state.readIds.has(articleId)) {
    state.readIds.add(articleId);
    saveIdSet('READ_IDS', state.readIds);
    renderSidebar();
  }

  // Update card selection state without losing scroll position
  dom.articleList.querySelectorAll('.article-card').forEach((c) => {
    const id = c.dataset.articleId;
    c.classList.toggle('selected', id === articleId);
    if (id === articleId) c.classList.add('is-read');
  });

  // Show reader pane
  dom.readerEmpty.classList.add('hidden');
  dom.readerToolbar.classList.remove('hidden');
  dom.readerScroll.classList.remove('hidden');
  dom.aiSummaryBox.classList.add('hidden');
  dom.translateProgressPill.classList.add('hidden');
  dom.app.classList.add('mobile-reading');

  // Check if full text is already cached in IndexedDB for this article
  const cachedFull = await getFullTextCache(article.id);
  if (state.selectedArticleId !== articleId) return;
  if (cachedFull && cachedFull.html) {
    state.currentFullTextHtml = cachedFull.html;
    state.isShowingFullText = true;
  }

  renderCurrentArticleBody(article);
  dom.readerScroll.scrollTop = 0;

  // Determine initial translation mode
  const foreign = isForeignLanguage(article.lang, state.settings.targetLang);
  const initialMode =
    state.settings.autoTranslateForeign && foreign
      ? state.settings.defaultTranslateMode || 'bilingual'
      : 'original';

  // Auto-load full text by default (smart: excerpt-only feeds; always: all articles)
  const fullTextPref = state.settings.autoFullTextMode || 'smart';
  const shouldAutoLoad =
    !state.isShowingFullText &&
    Boolean(article.link) &&
    (fullTextPref === 'always' || (fullTextPref === 'smart' && isLikelyExcerpt(article)));

  if (shouldAutoLoad) {
    // Sync segmented button state while full text loads, then translate full content once ready
    state.currentTranslateMode = initialMode;
    dom.translateModeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === initialMode);
    });
    loadFullTextForArticle(article, { silent: true, afterMode: initialMode });
  } else {
    setTranslationMode(initialMode);
  }
}

function renderCurrentArticleBody(article) {
  const htmlToShow =
    state.isShowingFullText && state.currentFullTextHtml
      ? state.currentFullTextHtml
      : article.contentHtml || `<p>${escapeHtml(article.excerpt || '（此文章沒有提供內文）')}</p>`;

  const langAttr = article.lang === 'zh' ? 'zh-Hant' : article.lang === 'ja' ? 'ja' : 'en';

  const displayFeedTitle = maybeS2T(article.feedTitle);
  const displayTitle = maybeS2T(article.title);
  const displayAuthor = maybeS2T(article.author || article.feedTitle);
  const titleWasConverted = displayTitle !== article.title;

  dom.readerFeedTitle.textContent = displayFeedTitle;
  dom.readerTitle.textContent = displayTitle;
  dom.readerTitle.setAttribute('lang', langAttr);
  dom.readerAuthor.textContent = displayAuthor;
  dom.readerDate.textContent = formatFullDate(article.publishedAt);
  dom.readerReadingTime.textContent = `約 ${article.readingMinutes || 1} 分鐘閱讀`;

  // Semantic <article> body (also friendly to Safari native translate & Apple Intelligence Writing Tools)
  clearArticleTranslation(dom.readerBody, dom.readerTitle);
  dom.readerBody.setAttribute('lang', langAttr);
  dom.readerBody.innerHTML = htmlToShow;

  // Auto-convert Simplified Chinese article body -> Traditional Chinese (skipping code blocks)
  let bodyWasConverted = false;
  if (state.settings.autoConvertS2T !== false && isS2TReady()) {
    bodyWasConverted = convertElementIfSimplified(dom.readerBody, {
      useTaiwanPhrases: state.settings.s2tUseTaiwanPhrases !== false,
      force: titleWasConverted,
    });
  }

  // Hydrate embedded X/Twitter tweets & media widgets
  hydrateEmbeds(dom.readerBody);

  // Badges
  dom.readerFulltextBadge.classList.toggle('hidden', !state.isShowingFullText);
  dom.readerS2tBadge.classList.toggle('hidden', !(titleWasConverted || bodyWasConverted));
  if (isForeignLanguage(article.lang, state.settings.targetLang)) {
    dom.readerLangBadge.textContent = `原文：${(article.lang || 'EN').toUpperCase()}`;
    dom.readerLangBadge.classList.remove('hidden');
  } else {
    dom.readerLangBadge.classList.add('hidden');
  }

  // Enforce opening every hyperlink in a new tab (also covers already-cached IndexedDB articles)
  dom.readerBody.querySelectorAll('a[href]').forEach((a) => {
    const href = (a.getAttribute('href') || '').trim();
    if (href && !href.startsWith('#')) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    }
  });

  // Full-text button state & excerpt banner
  updateFullTextButtonUI();
  const showExcerptPrompt = !state.isShowingFullText && isLikelyExcerpt(article);
  dom.excerptBanner.classList.toggle('hidden', !showExcerptPrompt);

  // Links & Star/Read buttons
  const link = article.link || '#';
  dom.btnOpenOriginal.href = link;
  dom.footerOriginalLink.href = link;
  updateReaderActionButtons(article);
}

function updateFullTextButtonUI(isLoading = false) {
  dom.btnLoadFulltext.disabled = isLoading;
  if (isLoading) {
    dom.btnLoadFulltext.classList.remove('loaded');
    dom.fulltextBtnLabel.textContent = '擷取全文中…';
  } else if (state.isShowingFullText) {
    dom.btnLoadFulltext.classList.add('loaded');
    dom.fulltextBtnLabel.textContent = '已載入全文';
    dom.btnLoadFulltext.title = '點此切回 RSS 原始內容 (f)';
  } else {
    dom.btnLoadFulltext.classList.remove('loaded');
    dom.fulltextBtnLabel.textContent = '載入全文';
    dom.btnLoadFulltext.title = '從原文網頁擷取完整內容 (f)';
  }
}

function updateReaderActionButtons(article) {
  if (!article) return;
  const starred = state.starredIds.has(article.id);
  const read = state.readIds.has(article.id);
  dom.btnToggleStar.classList.toggle('starred', starred);
  dom.btnToggleRead.classList.toggle('active', !read);
  dom.btnToggleRead.title = read ? '標為未讀 (m)' : '標為已讀 (m)';
}

// ==================== FULL-TEXT EXTRACTION ====================

async function toggleOrLoadFullText() {
  const article = findArticleById(state.selectedArticleId);
  if (!article) return;

  // If already showing full text, toggle back to RSS summary
  if (state.isShowingFullText) {
    state.isShowingFullText = false;
    const prevMode = state.currentTranslateMode;
    renderCurrentArticleBody(article);
    if (prevMode !== 'original') {
      setTranslationMode(prevMode);
    }
    showToast('已切換回 RSS 原始內容');
    return;
  }

  // If full text already fetched in memory, just show it
  if (state.currentFullTextHtml) {
    state.isShowingFullText = true;
    const prevMode = state.currentTranslateMode;
    renderCurrentArticleBody(article);
    if (prevMode !== 'original') {
      setTranslationMode(prevMode);
    }
    return;
  }

  await loadFullTextForArticle(article, { silent: false, afterMode: state.currentTranslateMode });
}

async function loadFullTextForArticle(article, { silent = false, afterMode = null } = {}) {
  if (!article || !article.link) return;

  if (state.fullTextAbort) state.fullTextAbort.abort();
  state.fullTextAbort = new AbortController();
  const signal = state.fullTextAbort.signal;

  updateFullTextButtonUI(true);
  dom.btnBannerFulltext.disabled = true;
  dom.btnBannerFulltext.textContent = '擷取中…';

  try {
    const result = await fetchFullArticle(article, {
      customProxyUrl: state.settings.customProxyUrl,
      timeoutMs: Math.max(state.settings.proxyTimeoutMs || 12000, 15000),
      signal,
    });

    if (signal.aborted || state.selectedArticleId !== article.id) return;

    state.currentFullTextHtml = result.html;
    state.isShowingFullText = true;
    const targetMode = state.currentTranslateMode;
    renderCurrentArticleBody(article);

    if (!silent) {
      const sourceLabel =
        result.source === 'cache'
          ? '已從快取載入完整內容'
          : result.source === 'wordpress-api'
          ? '已直接載入原站完整內容'
          : result.source === 'jina-html' || result.source === 'jina-reader'
          ? '已透過 Jina Reader 擷取完整內容'
          : '已成功載入完整內容';
      showToast(sourceLabel, 'success');
    }

    // Automatically apply/re-apply translation on the newly loaded full content
    if (targetMode && targetMode !== 'original') {
      setTranslationMode(targetMode);
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    if (!silent) {
      showToast(err.message || '無法載入完整內容，請直接開啟原文', 'error');
    } else if (state.currentTranslateMode !== 'original' && state.selectedArticleId === article.id) {
      // Auto full-text failed silently; still apply requested auto-translation to the RSS body
      setTranslationMode(state.currentTranslateMode);
    }
  } finally {
    if (state.selectedArticleId === article.id) {
      updateFullTextButtonUI(false);
      dom.btnBannerFulltext.disabled = false;
      dom.btnBannerFulltext.textContent = '載入完整內容';
    }
  }
}

// ==================== TRANSLATION ORCHESTRATION ====================

async function setTranslationMode(mode) {
  const article = findArticleById(state.selectedArticleId);
  if (!article) return;

  if (state.translateAbort) {
    state.translateAbort.abort();
    state.translateAbort = null;
  }

  state.currentTranslateMode = mode;

  // Update segmented button active state
  dom.translateModeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });

  if (mode === 'original') {
    clearArticleTranslation(dom.readerBody, dom.readerTitle);
    dom.translateProgressPill.classList.add('hidden');
    return;
  }

  state.translateAbort = new AbortController();
  const signal = state.translateAbort.signal;

  dom.translateProgressPill.textContent = '翻譯中…';
  dom.translateProgressPill.classList.remove('hidden');

  // CRITICAL for Chrome Built-in AI: invoke Translator.create() synchronously inside the click gesture
  // BEFORE any async IndexedDB cache lookups so transient user activation is never lost!
  let chromeTranslatorPromise = null;
  if (state.settings.translationEngine === 'chrome-ai') {
    chromeTranslatorPromise = prewarmChromeTranslator(
      article.lang || 'en',
      state.settings.targetLang || 'zh-TW',
      (msg) => {
        if (!signal.aborted) dom.translateProgressPill.textContent = msg;
      }
    );
    chromeTranslatorPromise?.catch(() => {});
  }

  try {
    await applyArticleTranslation({
      container: dom.readerBody,
      titleEl: dom.readerTitle,
      article,
      mode,
      settings: state.settings,
      signal,
      chromeTranslatorPromise,
      onProgress: ({ done, total, status }) => {
        if (signal.aborted) return;
        dom.translateProgressPill.textContent = status || `${done}/${total}`;
        if (done >= total) {
          setTimeout(() => {
            if (!signal.aborted) dom.translateProgressPill.classList.add('hidden');
          }, 1200);
        }
      },
    });
  } catch (err) {
    if (err.name === 'AbortError') return;
    dom.translateProgressPill.classList.add('hidden');
    showToast(err.message || '翻譯失敗，請檢查設定或切換翻譯引擎', 'error');
    // Revert to original on hard failure
    state.currentTranslateMode = 'original';
    clearArticleTranslation(dom.readerBody, dom.readerTitle);
    dom.translateModeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === 'original');
    });
  }
}

// ==================== AI SUMMARY ====================

async function handleAiSummary() {
  const article = findArticleById(state.selectedArticleId);
  if (!article) return;

  const hasEndpoint = Boolean((state.settings.aiEndpoint || '').trim());
  const isLocal =
    (state.settings.aiEndpoint || '').includes('localhost') ||
    (state.settings.aiEndpoint || '').includes('127.0.0.1');
  if (!hasEndpoint || (!state.settings.aiApiKey && !isLocal)) {
    showToast('請先在設定中填入 AI API Key（支援 Gemini / OpenAI / 本機 Ollama）');
    openSettingsModal();
    return;
  }

  if (state.summaryAbort) state.summaryAbort.abort();
  state.summaryAbort = new AbortController();

  dom.aiSummaryBox.classList.remove('hidden');
  dom.aiSummaryContent.textContent = '正在透過 AI 整理文章重點…';

  // Use full text if loaded
  const targetArticle =
    state.isShowingFullText && state.currentFullTextHtml
      ? { ...article, contentHtml: state.currentFullTextHtml }
      : article;

  try {
    const summary = await summarizeArticleAI(targetArticle, state.settings, state.summaryAbort.signal);
    dom.aiSummaryContent.textContent = summary;
  } catch (err) {
    if (err.name === 'AbortError') return;
    dom.aiSummaryBox.classList.add('hidden');
    showToast(err.message || 'AI 摘要失敗', 'error');
  }
}

function cancelReaderOperations() {
  if (state.translateAbort) {
    state.translateAbort.abort();
    state.translateAbort = null;
  }
  if (state.fullTextAbort) {
    state.fullTextAbort.abort();
    state.fullTextAbort = null;
  }
  if (state.summaryAbort) {
    state.summaryAbort.abort();
    state.summaryAbort = null;
  }
}

// ==================== FEED & OPML MANAGEMENT ====================

function editFeedCategory(feed) {
  const next = prompt(`修改「${feed.title}」的分類資料夾：`, feed.category || '未分類');
  if (next === null) return;
  const trimmed = next.trim() || '未分類';
  if (trimmed === feed.category) return;
  feed.category = trimmed;
  saveFeeds(state.feeds);
  renderSidebar();
  showToast(`已將「${feed.title}」移至「${trimmed}」`, 'success');
}

async function handleAutoCategorize() {
  if (state.feeds.length === 0) {
    showToast('目前沒有可分類的訂閱源');
    return;
  }

  dom.btnAutoCategorize.disabled = true;
  const origLabel = dom.btnAutoCategorize.textContent;
  dom.btnAutoCategorize.textContent = '分類中…';

  try {
    const { updatedCount, method } = await autoCategorizeFeeds(
      state.feeds,
      state.articlesByFeed,
      state.settings,
      { onlyUncategorized: false, allowAI: true }
    );
    saveFeeds(state.feeds);
    renderSidebar();
    const methodLabel = method === 'ai' ? 'AI 語意分析' : '智慧主題規則';
    if (updatedCount > 0) {
      showToast(`已透過${methodLabel}更新 ${updatedCount} 個訂閱源分類`, 'success');
    } else {
      showToast(`已完成${methodLabel}檢查，目前分類已是最合適的配置`);
    }
  } catch (err) {
    showToast(err.message || '自動分類失敗', 'error');
  } finally {
    dom.btnAutoCategorize.disabled = false;
    dom.btnAutoCategorize.textContent = origLabel;
  }
}

function removeFeed(feed) {
  if (!confirm(`確定要移除「${feed.title}」訂閱源嗎？`)) return;
  state.feeds = state.feeds.filter((f) => f.id !== feed.id);
  saveFeeds(state.feeds);
  state.articlesByFeed.delete(feed.id);
  state.feedErrors.delete(feed.id);
  deleteFeedCache(feed.id);
  if (state.activeFeedId === feed.id) {
    state.activeView = 'all';
    state.activeFeedId = null;
  }
  renderSidebar();
  renderArticleList();
  showToast(`已移除「${feed.title}」`);
}

async function handleAddFeedSubmit(e) {
  e.preventDefault();
  const xmlUrl = dom.inputFeedUrl.value.trim();
  if (!xmlUrl) return;

  if (state.feeds.some((f) => f.xmlUrl === xmlUrl)) {
    showToast('此訂閱源已經存在列表中');
    return;
  }

  let title = dom.inputFeedTitle.value.trim();
  let htmlUrl = '';
  try {
    const u = new URL(xmlUrl);
    if (!title) title = u.hostname.replace(/^www\./, '');
    htmlUrl = u.origin;
  } catch {
    if (!title) title = xmlUrl;
  }

  const rawCategory = dom.inputFeedCategory.value.trim();
  const newFeed = {
    id: generateFeedId(xmlUrl),
    title,
    xmlUrl,
    htmlUrl,
    category: rawCategory || '未分類',
    lang: /[\u4e00-\u9fff]/.test(title) ? 'zh' : '',
  };
  if (!rawCategory) {
    newFeed.category = categorizeFeed(newFeed);
  }

  state.feeds.push(newFeed);
  saveFeeds(state.feeds);
  closeModal('modal-add-feed');
  dom.formAddFeed.reset();
  renderSidebar();
  await syncSingleFeed(newFeed);
}

async function handleImportOpml(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;

  try {
    const text = await file.text();
    const imported = parseOPML(text);
    if (imported.length === 0) {
      showToast('OPML 檔案中找不到任何訂閱源', 'error');
      return;
    }

    const existingUrls = new Set(state.feeds.map((f) => f.xmlUrl));
    const added = imported.filter((f) => !existingUrls.has(f.xmlUrl));

    if (added.length === 0) {
      showToast(`已讀取 ${imported.length} 個訂閱源，皆已存在於列表中`);
      return;
    }

    state.feeds.push(...added);
    saveFeeds(state.feeds);
    renderSidebar();
    showToast(`成功匯入 ${added.length} 個新訂閱源，開始同步…`, 'success');
    syncAllFeeds();
  } catch (err) {
    showToast(err.message || 'OPML 匯入失敗', 'error');
  }
}

function handleExportOpml() {
  const xml = exportOPML(state.feeds, 'Sky RSS Subscriptions');
  const blob = new Blob([xml], { type: 'text/xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `sky-rss-feeds-${new Date().toISOString().slice(0, 10)}.opml`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('已匯出 OPML 訂閱檔', 'success');
}

// ==================== APPEARANCE & SETTINGS ====================

function applyAppearanceSettings() {
  const s = state.settings;
  document.documentElement.setAttribute('data-theme', s.theme || 'auto');
  document.documentElement.setAttribute('data-reader-align', s.readerAlign || 'left');
  document.documentElement.style.setProperty(
    '--reader-font',
    s.fontFamily === 'serif' ? 'var(--font-serif)' : 'var(--font-ui)'
  );
  document.documentElement.style.setProperty('--reader-size', `${s.fontSize || 17}px`);
  document.documentElement.style.setProperty('--reader-lh', String(s.lineHeight || 1.8));
  applyPaneWidths();
  dom.fontSizeVal.textContent = `${s.fontSize || 17}px`;

  // Sync popover buttons
  document.querySelectorAll('[data-theme-val]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeVal === (s.theme || 'auto'));
  });
  document.querySelectorAll('[data-font-val]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.fontVal === (s.fontFamily || 'sans'));
  });
  document.querySelectorAll('[data-align-val]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.alignVal === (s.readerAlign || 'left'));
  });
}

function clampPaneWidths(sidebarW, listW) {
  const vw = window.innerWidth || 1280;
  const minReader = 320;
  const clampedSidebar = Math.round(Math.max(180, Math.min(440, sidebarW)));
  const effectiveSidebar = state.settings?.sidebarCollapsed ? 56 : clampedSidebar;
  const maxListAllowed = Math.max(240, Math.min(640, vw - effectiveSidebar - minReader));
  const clampedList = Math.round(Math.max(240, Math.min(maxListAllowed, listW)));
  return { sidebarW: clampedSidebar, listW: clampedList };
}

function applyPaneWidths() {
  const collapsed = Boolean(state.settings?.sidebarCollapsed);
  dom.app.classList.toggle('sidebar-collapsed', collapsed);
  if (dom.btnCollapseSidebar) {
    dom.btnCollapseSidebar.classList.toggle('active', collapsed);
    dom.btnCollapseSidebar.title = collapsed ? '展開側邊欄 ([)' : '收合為圖示列 ([)';
  }
  const { sidebarW, listW } = clampPaneWidths(
    state.settings.sidebarWidth || 256,
    state.settings.listWidth || 360
  );
  document.documentElement.style.setProperty('--sidebar-width', `${sidebarW}px`);
  document.documentElement.style.setProperty('--list-width', `${listW}px`);
}

function toggleSidebarCollapsed() {
  if (window.innerWidth <= 820) return;
  state.settings.sidebarCollapsed = !state.settings.sidebarCollapsed;
  saveSettings(state.settings);
  applyPaneWidths();
}

function setupPaneResizers() {
  function attachResizer(handleEl, target) {
    if (!handleEl) return;
    let dragging = false;
    let startX = 0;
    let startSidebar = 256;
    let startList = 360;

    handleEl.addEventListener('pointerdown', (e) => {
      if (window.innerWidth <= 820) return;
      dragging = true;
      startX = e.clientX;
      startSidebar = state.settings.sidebarWidth || 256;
      startList = state.settings.listWidth || 360;
      handleEl.classList.add('dragging');
      document.body.classList.add('is-resizing');
      handleEl.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    handleEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      if (target === 'sidebar') {
        const next = clampPaneWidths(startSidebar + dx, state.settings.listWidth || 360);
        state.settings.sidebarWidth = next.sidebarW;
        state.settings.listWidth = next.listW;
      } else {
        const next = clampPaneWidths(state.settings.sidebarWidth || 256, startList + dx);
        state.settings.listWidth = next.listW;
      }
      applyPaneWidths();
    });

    const stopDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      handleEl.classList.remove('dragging');
      document.body.classList.remove('is-resizing');
      try {
        handleEl.releasePointerCapture(e.pointerId);
      } catch {
        // ignore if already released
      }
      saveSettings(state.settings);
    };

    handleEl.addEventListener('pointerup', stopDrag);
    handleEl.addEventListener('pointercancel', stopDrag);

    // Double-click to reset default width
    handleEl.addEventListener('dblclick', () => {
      if (target === 'sidebar') {
        state.settings.sidebarWidth = 256;
      } else {
        state.settings.listWidth = 360;
      }
      saveSettings(state.settings);
      applyPaneWidths();
      showToast('已重設欄位預設寬度');
    });
  }

  attachResizer(dom.resizerSidebar, 'sidebar');
  attachResizer(dom.resizerList, 'list');

  window.addEventListener('resize', () => {
    if (window.innerWidth > 820) applyPaneWidths();
  });
}

function openSettingsModal() {
  const s = state.settings;
  const caps = detectBrowserCapabilities();

  // Populate clear Apple Intelligence / Chrome Built-in AI capability notice
  if (caps.isSafari) {
    dom.browserAiNotice.innerHTML =
      `<strong>關於 Safari 與 Apple Intelligence 內建翻譯：</strong>` +
      `目前 Apple 並未在 Safari / WebKit 開放 JavaScript 網頁 API 給網站直接呼叫 Apple Intelligence 或系統翻譯框架（僅限原生 Swift App 使用）。` +
      `因此網頁內建的「雙語 / 譯文」預設採用 <strong>Google 免費翻譯</strong>（零設定即可用），也支援選填 Gemini / OpenAI / 本機 Ollama。<br/>` +
      `💡 本站文章已標註語意 <code>&lt;article lang&gt;</code>，您依然可以在 Safari 網址列直接使用<strong>內建整頁翻譯</strong>，或選取段落右鍵呼叫 <strong>Apple Intelligence 書寫工具（摘要 / 重點）</strong>！`;
  } else if (caps.hasChromeTranslator) {
    dom.browserAiNotice.innerHTML =
      `<strong>偵測到瀏覽器內建裝置端 AI 翻譯 (<code>window.Translator</code>)！</strong>` +
      `您目前使用的是支援本機離線 AI 翻譯的瀏覽器，可在下方切換為「瀏覽器內建離線 AI」，或在全平台通用模式下使用 Google 免費翻譯 / 自訂 AI API。`;
  } else {
    dom.browserAiNotice.innerHTML =
      `<strong>翻譯引擎說明：</strong>預設使用 <strong>Google 免費翻譯</strong>（開箱即用，不需 API Key，支援雙語對照與譯文快取）。` +
      `若使用 Chrome 138+ / Edge 148+ 可啟用裝置端離線翻譯；在 Apple 裝置 Safari 上因 WebKit 未開放 Apple Intelligence JS API，建議使用預設引擎或 Safari 系統翻譯 / 書寫工具。`;
  }

  dom.setAutoFulltext.value = s.autoFullTextMode || 'smart';
  dom.setAutoS2t.checked = s.autoConvertS2T !== false;
  dom.setS2tTwp.checked = s.s2tUseTaiwanPhrases !== false;
  dom.setTranslationEngine.value = s.translationEngine || 'google';
  dom.setTargetLang.value = s.targetLang || 'zh-TW';
  dom.setDefaultMode.value = s.defaultTranslateMode || 'bilingual';
  dom.setAutoTranslate.checked = Boolean(s.autoTranslateForeign);
  dom.setAiEndpoint.value = s.aiEndpoint || '';
  dom.setAiKey.value = s.aiApiKey || '';
  dom.setAiModel.value = s.aiModel || 'gemini-2.5-flash';
  dom.setCustomProxy.value = s.customProxyUrl || '';
  dom.aiTestResult.textContent = '';

  openModal('modal-settings');
}

async function handleSaveSettings() {
  const prevTargetLang = state.settings.targetLang;
  const prevEngine = state.settings.translationEngine;
  const prevS2t = state.settings.autoConvertS2T;
  const prevTwp = state.settings.s2tUseTaiwanPhrases;

  state.settings = {
    ...state.settings,
    autoFullTextMode: dom.setAutoFulltext.value,
    autoConvertS2T: dom.setAutoS2t.checked,
    s2tUseTaiwanPhrases: dom.setS2tTwp.checked,
    translationEngine: dom.setTranslationEngine.value,
    targetLang: dom.setTargetLang.value,
    defaultTranslateMode: dom.setDefaultMode.value,
    autoTranslateForeign: dom.setAutoTranslate.checked,
    aiEndpoint: dom.setAiEndpoint.value.trim(),
    aiApiKey: dom.setAiKey.value.trim(),
    aiModel: dom.setAiModel.value.trim() || 'gemini-2.5-flash',
    customProxyUrl: dom.setCustomProxy.value.trim(),
  };

  saveSettings(state.settings);
  closeModal('modal-settings');
  showToast('設定已儲存', 'success');

  if (state.settings.autoConvertS2T && !isS2TReady()) {
    await ensureS2TReady();
  }

  if (prevS2t !== state.settings.autoConvertS2T || prevTwp !== state.settings.s2tUseTaiwanPhrases) {
    renderSidebar();
    renderArticleList();
    if (state.selectedArticleId) {
      const cur = findArticleById(state.selectedArticleId);
      if (cur) {
        const prevMode = state.currentTranslateMode;
        renderCurrentArticleBody(cur);
        if (prevMode !== 'original') setTranslationMode(prevMode);
      }
    }
  }

  if (prevTargetLang !== state.settings.targetLang || prevEngine !== state.settings.translationEngine) {
    state.translatedTitles.clear();
    renderArticleList();
    if (state.selectedArticleId && state.currentTranslateMode !== 'original') {
      setTranslationMode(state.currentTranslateMode);
    }
  }
}

// ==================== NAVIGATION & SHORTCUTS ====================

function navigateArticle(delta) {
  const list = getFilteredArticles();
  if (list.length === 0) return;
  const idx = list.findIndex((a) => a.id === state.selectedArticleId);
  let nextIdx = idx === -1 ? 0 : idx + delta;
  nextIdx = Math.max(0, Math.min(list.length - 1, nextIdx));
  const target = list[nextIdx];
  if (target) {
    selectArticle(target.id);
    const card = dom.articleList.querySelector(`[data-article-id="${target.id}"]`);
    if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

function handleKeyboardShortcuts(e) {
  const tag = (e.target?.tagName || '').toLowerCase();
  const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable;

  if (e.key === 'Escape') {
    closeAllModals();
    dom.appearancePopover.classList.add('hidden');
    if (isTyping) e.target.blur();
    return;
  }

  if (isTyping || e.metaKey || e.ctrlKey || e.altKey) return;

  switch (e.key) {
    case 'j':
      e.preventDefault();
      navigateArticle(1);
      break;
    case 'k':
      e.preventDefault();
      navigateArticle(-1);
      break;
    case 'f':
      if (state.selectedArticleId) {
        e.preventDefault();
        toggleOrLoadFullText();
      }
      break;
    case 't':
      if (state.selectedArticleId) {
        e.preventDefault();
        const order = ['original', 'bilingual', 'translated'];
        const next = order[(order.indexOf(state.currentTranslateMode) + 1) % order.length];
        setTranslationMode(next);
      }
      break;
    case 's':
      if (state.selectedArticleId) {
        e.preventDefault();
        toggleStarCurrent();
      }
      break;
    case 'm':
      if (state.selectedArticleId) {
        e.preventDefault();
        toggleReadCurrent();
      }
      break;
    case 'o':
      if (state.selectedArticleId) {
        const a = findArticleById(state.selectedArticleId);
        if (a && a.link) window.open(a.link, '_blank', 'noopener,noreferrer');
      }
      break;
    case 'r':
      e.preventDefault();
      syncAllFeeds();
      break;
    case '[':
      e.preventDefault();
      toggleSidebarCollapsed();
      break;
    case '/':
      e.preventDefault();
      dom.inputSearch.focus();
      dom.inputSearch.select();
      break;
    case '?':
      e.preventDefault();
      openModal('modal-shortcuts');
      break;
  }
}

function toggleStarCurrent() {
  const article = findArticleById(state.selectedArticleId);
  if (!article) return;
  if (state.starredIds.has(article.id)) {
    state.starredIds.delete(article.id);
    showToast('已取消收藏');
  } else {
    state.starredIds.add(article.id);
    showToast('已加入收藏', 'success');
  }
  saveIdSet('STARRED_IDS', state.starredIds);
  updateReaderActionButtons(article);
  renderSidebar();
  renderArticleList();
}

function toggleReadCurrent() {
  const article = findArticleById(state.selectedArticleId);
  if (!article) return;
  if (state.readIds.has(article.id)) {
    state.readIds.delete(article.id);
    showToast('已標記為未讀');
  } else {
    state.readIds.add(article.id);
    showToast('已標記為已讀');
  }
  saveIdSet('READ_IDS', state.readIds);
  updateReaderActionButtons(article);
  renderSidebar();
  renderArticleList();
}

// ==================== EVENT BINDING ====================

function bindEvents() {
  // Smart view buttons
  document.querySelectorAll('.smart-views .nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeView = btn.dataset.view;
      state.activeFeedId = null;
      dom.articleList.scrollTop = 0;
      closeMobileSidebar();
      renderSidebar();
      renderArticleList();
    });
  });

  // Refresh & Modals
  dom.btnRefreshAll.addEventListener('click', () => syncAllFeeds());
  dom.btnOpenSettings.addEventListener('click', openSettingsModal);
  dom.btnAutoCategorize.addEventListener('click', handleAutoCategorize);
  dom.btnShortcuts.addEventListener('click', () => openModal('modal-shortcuts'));
  dom.btnOpenAddFeed.addEventListener('click', () => {
    const cats = [...new Set(state.feeds.map((f) => f.category || '未分類'))];
    dom.categorySuggestions.innerHTML = cats.map((c) => `<option value="${escapeHtml(c)}"></option>`).join('');
    openModal('modal-add-feed');
    setTimeout(() => dom.inputFeedUrl.focus(), 50);
  });

  dom.btnEmptyImport?.addEventListener('click', () => dom.inputImportOpml.click());
  dom.btnEmptyAdd?.addEventListener('click', () => dom.btnOpenAddFeed.click());

  // OPML import/export
  dom.inputImportOpml.addEventListener('change', handleImportOpml);
  dom.btnExportOpml.addEventListener('click', handleExportOpml);
  dom.formAddFeed.addEventListener('submit', handleAddFeedSubmit);

  // List filters & search
  dom.inputSearch.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderArticleList();
  });

  document.querySelectorAll('.filter-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.listFilter = btn.dataset.filter;
      document.querySelectorAll('.filter-chip').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      renderArticleList();
    });
  });

  dom.btnMarkAllRead.addEventListener('click', () => {
    const visible = getFilteredArticles();
    if (visible.length === 0) return;
    visible.forEach((a) => state.readIds.add(a.id));
    saveIdSet('READ_IDS', state.readIds);
    renderSidebar();
    renderArticleList();
    showToast(`已將 ${visible.length} 篇文章標記為已讀`, 'success');
  });

  dom.btnTranslateTitles.addEventListener('click', () => {
    state.settings.translateListTitles = !state.settings.translateListTitles;
    saveSettings(state.settings);
    dom.btnTranslateTitles.classList.toggle('active', state.settings.translateListTitles);
    renderArticleList();
    if (state.settings.translateListTitles) {
      showToast(`已開啟列表外文標題翻譯（目標：${getLangLabel(state.settings.targetLang)}）`);
    }
  });

  // Reader toolbar actions
  dom.btnLoadFulltext.addEventListener('click', toggleOrLoadFullText);
  dom.btnBannerFulltext.addEventListener('click', toggleOrLoadFullText);

  dom.translateModeGroup.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => setTranslationMode(btn.dataset.mode));
  });

  dom.btnAiSummary.addEventListener('click', handleAiSummary);
  dom.btnCloseSummary.addEventListener('click', () => dom.aiSummaryBox.classList.add('hidden'));
  dom.btnToggleStar.addEventListener('click', toggleStarCurrent);
  dom.btnToggleRead.addEventListener('click', toggleReadCurrent);
  dom.btnPrevArticle.addEventListener('click', () => navigateArticle(-1));
  dom.btnNextArticle.addEventListener('click', () => navigateArticle(1));

  // Appearance popover
  dom.btnAppearance.addEventListener('click', (e) => {
    e.stopPropagation();
    dom.appearancePopover.classList.toggle('hidden');
  });

  document.addEventListener('click', (e) => {
    if (!dom.appearancePopover.contains(e.target) && e.target !== dom.btnAppearance) {
      dom.appearancePopover.classList.add('hidden');
    }
  });

  document.querySelectorAll('[data-theme-val]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.theme = btn.dataset.themeVal;
      saveSettings(state.settings);
      applyAppearanceSettings();
    });
  });

  document.querySelectorAll('[data-font-val]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.fontFamily = btn.dataset.fontVal;
      saveSettings(state.settings);
      applyAppearanceSettings();
    });
  });

  document.querySelectorAll('[data-align-val]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.readerAlign = btn.dataset.alignVal;
      saveSettings(state.settings);
      applyAppearanceSettings();
    });
  });

  dom.btnFontDec.addEventListener('click', () => {
    state.settings.fontSize = Math.max(14, (state.settings.fontSize || 17) - 1);
    saveSettings(state.settings);
    applyAppearanceSettings();
  });

  dom.btnFontInc.addEventListener('click', () => {
    state.settings.fontSize = Math.min(23, (state.settings.fontSize || 17) + 1);
    saveSettings(state.settings);
    applyAppearanceSettings();
  });

  // Desktop sidebar collapse/expand toggle (icon rail)
  dom.btnCollapseSidebar?.addEventListener('click', toggleSidebarCollapsed);

  // Mobile navigation
  dom.btnMobileMenu.addEventListener('click', () => {
    dom.app.classList.add('sidebar-open');
    dom.sidebarBackdrop.classList.remove('hidden');
  });

  dom.sidebarBackdrop.addEventListener('click', closeMobileSidebar);

  dom.btnMobileBack.addEventListener('click', () => {
    dom.app.classList.remove('mobile-reading');
  });

  // Settings modal actions
  dom.btnSaveSettings.addEventListener('click', handleSaveSettings);

  document.querySelectorAll('[data-ai-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.aiPreset;
      if (p === 'gemini') {
        dom.setAiEndpoint.value = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
        dom.setAiModel.value = 'gemini-2.5-flash';
      } else if (p === 'openai') {
        dom.setAiEndpoint.value = 'https://api.openai.com/v1/chat/completions';
        dom.setAiModel.value = 'gpt-4o-mini';
      } else if (p === 'ollama') {
        dom.setAiEndpoint.value = 'http://localhost:11434/v1/chat/completions';
        dom.setAiModel.value = 'gemma3:4b';
        dom.setAiKey.value = '';
      }
    });
  });

  dom.btnTestAi.addEventListener('click', async () => {
    dom.aiTestResult.textContent = '測試中…';
    try {
      const reply = await testAIConnection({
        ...state.settings,
        targetLang: dom.setTargetLang.value,
        aiEndpoint: dom.setAiEndpoint.value.trim(),
        aiApiKey: dom.setAiKey.value.trim(),
        aiModel: dom.setAiModel.value.trim(),
      });
      dom.aiTestResult.textContent = `✓ 成功：${reply}`;
    } catch (err) {
      dom.aiTestResult.textContent = `✕ ${err.message}`;
    }
  });

  dom.btnClearCache.addEventListener('click', async () => {
    if (!confirm('確定要清除所有文章、全文與翻譯快取嗎？（訂閱源與收藏記錄會保留）')) return;
    await clearAllCaches();
    state.articlesByFeed.clear();
    state.translatedTitles.clear();
    state.currentFullTextHtml = null;
    state.isShowingFullText = false;
    renderSidebar();
    renderArticleList();
    showToast('已清除快取，正在重新同步…');
    closeModal('modal-settings');
    syncAllFeeds();
  });

  dom.btnResetFeeds.addEventListener('click', async () => {
    if (!confirm('確定要清空所有訂閱源與快取文章嗎？（建議先匯出 OPML 備份）')) return;
    state.feeds = resetFeedsToDefault();
    state.articlesByFeed.clear();
    state.feedErrors.clear();
    state.selectedArticleId = null;
    state.activeView = 'all';
    state.activeFeedId = null;
    await clearAllCaches();
    dom.readerToolbar.classList.add('hidden');
    dom.readerScroll.classList.add('hidden');
    dom.readerEmpty.classList.remove('hidden');
    renderSidebar();
    renderArticleList();
    closeModal('modal-settings');
    showToast('已清空所有訂閱源');
  });

  // Modal close buttons & backdrop click
  document.querySelectorAll('.modal-close').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.modal-overlay').forEach((overlay) => {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.classList.add('hidden');
    });
  });

  // Safeguard: guarantee all non-hash hyperlinks inside the reader body open in a new tab
  dom.readerBody.addEventListener('click', (e) => {
    const link = e.target.closest('a[href]');
    if (!link) return;
    const href = (link.getAttribute('href') || '').trim();
    if (!href || href.startsWith('#')) return;
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  });

  // Global keyboard shortcuts
  document.addEventListener('keydown', handleKeyboardShortcuts);

  // Auto-sync RSS when switching back to this tab / window (with 5-min cooldown)
  document.addEventListener('visibilitychange', maybeAutoSyncOnActivate);
  window.addEventListener('focus', maybeAutoSyncOnActivate);
  window.addEventListener('online', maybeAutoSyncOnActivate);

  // Draggable pane width resizers
  setupPaneResizers();
}

// ==================== EMBED HYDRATION (X/Twitter Native Card + Video, etc.) ====================

const tweetDataCache = new Map(); // tweetId -> normalized tweet object
let twitterWidgetsPromise = null;

function loadTwitterWidgetsScript() {
  if (window.twttr && window.twttr.widgets) {
    return Promise.resolve(window.twttr);
  }
  if (twitterWidgetsPromise) return twitterWidgetsPromise;

  twitterWidgetsPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://platform.twitter.com/widgets.js';
    script.async = true;
    script.charset = 'utf-8';
    script.onload = () => {
      if (window.twttr && window.twttr.ready) {
        window.twttr.ready(() => resolve(window.twttr));
      } else if (window.twttr && window.twttr.widgets) {
        resolve(window.twttr);
      } else {
        reject(new Error('twttr.widgets unavailable'));
      }
    };
    script.onerror = () => {
      twitterWidgetsPromise = null;
      reject(new Error('Failed to load Twitter widgets.js'));
    };
    document.head.appendChild(script);
  });

  return twitterWidgetsPromise;
}

function isEffectiveDarkTheme() {
  const t = state.settings?.theme || 'auto';
  if (t === 'dark') return true;
  if (t === 'light' || t === 'sepia') return false;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

async function fetchTweetMeta(tweetId) {
  if (tweetDataCache.has(tweetId)) return tweetDataCache.get(tweetId);

  // Strategy 1: FxTwitter public CORS API (returns full text, HD MP4 video URLs, posters, photos, quotes)
  try {
    const res = await fetch(`https://api.fxtwitter.com/i/status/${tweetId}`);
    if (res.ok) {
      const json = await res.json();
      const tw = json?.tweet;
      if (tw) {
        const videos = (tw.media?.videos || [])
          .map((v) => {
            // Prefer fast-loading 720p MP4 (2-3 Mbps), fallback to best available MP4
            const mp4s = (v.variants || v.formats || [])
              .filter((f) => (f.content_type || f.container || '').includes('mp4') && f.url)
              .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
            const hd720 = mp4s.find((f) => (f.bitrate || 0) > 1000000 && (f.bitrate || 0) <= 3500000);
            return {
              url: hd720?.url || mp4s[0]?.url || v.url,
              poster: v.thumbnail_url || '',
            };
          })
          .filter((v) => v.url);
        const photos = (tw.media?.photos || []).map((p) => p.url).filter(Boolean);
        const normalized = {
          id: tweetId,
          url: tw.url || `https://x.com/i/status/${tweetId}`,
          authorName: tw.author?.name || 'X User',
          screenName: tw.author?.screen_name || '',
          avatar: tw.author?.avatar_url || '',
          text: tw.text || '',
          createdAt: tw.created_at || '',
          videos,
          photos,
          quote: tw.quote
            ? {
                authorName: tw.quote.author?.name || '',
                screenName: tw.quote.author?.screen_name || '',
                text: tw.quote.text || '',
                url: tw.quote.url || '',
              }
            : null,
        };
        tweetDataCache.set(tweetId, normalized);
        return normalized;
      }
    }
  } catch {
    // fall through to vxtwitter
  }

  // Strategy 2: VxTwitter public CORS API fallback
  try {
    const res = await fetch(`https://api.vxtwitter.com/i/status/${tweetId}`);
    if (res.ok) {
      const tw = await res.json();
      if (tw && (tw.text || tw.mediaURLs?.length)) {
        const mediaExt = tw.media_extended || [];
        const videos = mediaExt
          .filter((m) => m.type === 'video' || m.type === 'gif')
          .map((m) => ({ url: m.url, poster: m.thumbnail_url || '' }))
          .filter((v) => v.url);
        const photos = mediaExt
          .filter((m) => m.type === 'image')
          .map((m) => m.url)
          .filter(Boolean);
        const normalized = {
          id: tweetId,
          url: tw.tweetURL || `https://x.com/i/status/${tweetId}`,
          authorName: tw.user_name || 'X User',
          screenName: tw.user_screen_name || '',
          avatar: tw.user_profile_image_url || '',
          text: tw.text || '',
          createdAt: tw.date || '',
          videos,
          photos,
          quote: null,
        };
        tweetDataCache.set(tweetId, normalized);
        return normalized;
      }
    }
  } catch {
    // fall through to Twitter widgets.js
  }

  return null;
}

function buildNativeTweetCard(tw) {
  const card = document.createElement('div');
  card.className = 'x-card';

  const dateText = tw.createdAt ? formatFullDate(Date.parse(tw.createdAt) || 0) : '';
  const bodyHtml = escapeHtml(tw.text || '').replace(/\n/g, '<br/>');

  const videosHtml = (tw.videos || [])
    .map(
      (v) =>
        `<div class="x-card-media"><video controls playsinline preload="metadata" ${
          v.poster ? `poster="${escapeHtml(v.poster)}"` : ''
        } src="${escapeHtml(v.url)}"></video></div>`
    )
    .join('');

  const photosHtml = (tw.photos || []).length
    ? `<div class="x-card-photos ${tw.photos.length > 1 ? 'multi' : ''}">${tw.photos
        .map(
          (src) =>
            `<a href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" /></a>`
        )
        .join('')}</div>`
    : '';

  const quoteHtml = tw.quote
    ? `<a class="x-card-quote" href="${escapeHtml(tw.quote.url || tw.url)}" target="_blank" rel="noopener noreferrer">
        <div class="x-card-quote-author"><strong>${escapeHtml(tw.quote.authorName)}</strong> <span>@${escapeHtml(tw.quote.screenName)}</span></div>
        <div class="x-card-quote-text">${escapeHtml(tw.quote.text)}</div>
      </a>`
    : '';

  card.innerHTML = `
    <div class="x-card-header">
      ${
        tw.avatar
          ? `<img class="x-card-avatar" src="${escapeHtml(tw.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
          : ''
      }
      <div class="x-card-author">
        <strong>${escapeHtml(tw.authorName)}</strong>
        ${tw.screenName ? `<span>@${escapeHtml(tw.screenName)}</span>` : ''}
      </div>
      <a class="x-card-ext" href="${escapeHtml(tw.url)}" target="_blank" rel="noopener noreferrer" title="在 X 開啟原文">𝕏 ↗</a>
    </div>
    ${bodyHtml ? `<div class="x-card-text">${bodyHtml}</div>` : ''}
    ${videosHtml}
    ${photosHtml}
    ${quoteHtml}
    ${dateText ? `<div class="x-card-footer">${escapeHtml(dateText)}</div>` : ''}
  `;

  return card;
}

function hydrateEmbeds(container) {
  if (!container) return;
  const tweetSlots = Array.from(container.querySelectorAll('.embed-tweet[data-tweet-id]'));
  if (tweetSlots.length === 0) return;

  const tweetTheme = isEffectiveDarkTheme() ? 'dark' : 'light';

  tweetSlots.forEach(async (slot) => {
    const tweetId = slot.getAttribute('data-tweet-id');
    if (!tweetId) return;

    // 1. Render native card + playable HD MP4 video directly via FxTwitter / VxTwitter (immune to ad-blockers & ITP!)
    const tw = await fetchTweetMeta(tweetId);
    if (!slot.isConnected) return;
    if (tw) {
      slot.innerHTML = '';
      slot.appendChild(buildNativeTweetCard(tw));
      return;
    }

    // 2. Fallback to official platform.twitter.com/widgets.js if both APIs fail
    try {
      const twttr = await loadTwitterWidgetsScript();
      if (!slot.isConnected) return;
      const mount = document.createElement('div');
      mount.className = 'embed-tweet-mount';
      slot.appendChild(mount);
      const iframeEl = await twttr.widgets.createTweet(tweetId, mount, {
        theme: tweetTheme,
        dnt: true,
        align: 'center',
      });
      if (iframeEl) {
        slot.querySelector('.embed-fallback')?.remove();
      } else {
        mount.remove();
      }
    } catch {
      // Keep clean clickable fallback link card
    }
  });
}

// ==================== UI UTILITIES ====================

function closeMobileSidebar() {
  dom.app.classList.remove('sidebar-open');
  dom.sidebarBackdrop.classList.add('hidden');
}

function openModal(id) {
  $(id)?.classList.remove('hidden');
}

function closeModal(id) {
  $(id)?.classList.add('hidden');
}

function closeAllModals() {
  document.querySelectorAll('.modal-overlay').forEach((el) => el.classList.add('hidden'));
}

function showToast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  dom.toastContainer.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

function getFaviconUrl(url) {
  try {
    const host = new URL(url).hostname;
    return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`;
  } catch {
    return '';
  }
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '剛剛';
  if (mins < 60) return `${mins} 分鐘前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小時前`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function formatFullDate(ts) {
  if (!ts) return '';
  return new Intl.DateTimeFormat('zh-TW', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ts));
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Start the app!
init();
