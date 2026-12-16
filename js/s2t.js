/**
 * Automatic Simplified Chinese -> Traditional Chinese (Taiwan) Converter
 * Powered by vendored opencc-js (MIT) — runs 100% locally in the browser with zero network calls.
 */

let initPromise = null;
let convTwp = null; // cn -> twp (Traditional + Taiwan vocabulary e.g. 软件 -> 軟體, 内存 -> 記憶體)
let convTw = null;  // cn -> tw  (Traditional character mapping only)

// High-frequency Traditional-only characters (never used in standard Simplified Chinese)
const TRAD_ONLY_RE =
  /[這來為國時會發對說們個過後裡與動開關機經實體現進網電書學長無專業產從讓給還沒問題係統軟體數據資源設計編碼處理瀏覽器鏈結評論記錄顯示轉換簡繁報導視訊圖片優應戶終端服務測試項佈選擇點擊執行緒電腦流動報養衛藝區際點線面當歡樂歲聲聽寫讀語詞話語講談論識記許設試該說請調謝讓議變贏購資質費貿賣買賞賢貴財貧貨貸貼賦質贊贈贏趙趕起越趨足路跳踏踐躍身車軌軍軒軟較載輔輕輛輝輩輪輯輸轉辦農運過道達違遙遠適遭遲遷選遺避還邁鄰鄭醫釋量針釣鈍鈔鈕鉤銀銅銘銷鋪鋁錄錢錦錫錯鍋鍵鍾鎮鏡鏈鐵鑄鑑鑒長門閃閉開閏閒間悶閘鬧聞閱閣閥閨閩閣闊隊階際陸陳陽陰陣除陪陰陶陷隆隨隱險隻雄雅集雇雙雜雞離難雨雪雲零雷電需震霜霧露靈青靜非靠面韓音頁頂項順須預頑頒頓頗領頭頻顆題額顏願類顧顯風飛食飯飲飾飽養餐館首香馬駐駕驗騎騙騷驅驕驚骨體高髮鬧鬱魚魯鮮鯨鳥鳴鳳鴨鴻鵝鷹鹿麥麻黃點黨齊齋齒齡龍龜]/g;

/**
 * Lazily initialize OpenCC converters (safe to call multiple times).
 */
export async function ensureS2TReady() {
  if (convTwp && convTw) return true;
  if (!initPromise) {
    initPromise = import('./vendor/opencc-cn2t.js')
      .then((mod) => {
        convTwp = mod.Converter({ from: 'cn', to: 'twp' });
        convTw = mod.Converter({ from: 'cn', to: 'tw' });
        return true;
      })
      .catch((err) => {
        console.warn('Failed to load opencc-js:', err);
        initPromise = null;
        return false;
      });
  }
  return initPromise;
}

export function isS2TReady() {
  return Boolean(convTwp && convTw);
}

/**
 * Detect whether a Chinese text string is written in Simplified Chinese
 * (returns false for English or already-Traditional Chinese text).
 */
export function isLikelySimplified(text) {
  if (!text || !convTw) return false;
  const sample = text.slice(0, 1200);
  const cjk = sample.match(/[\u4e00-\u9fff]/g);
  if (!cjk || cjk.length === 0) return false;

  const converted = convTw(sample);
  if (converted === sample) return false;

  // Count how many characters actually changed from Simplified -> Traditional
  let changed = 0;
  const len = Math.min(sample.length, converted.length);
  for (let i = 0; i < len; i++) {
    if (sample[i] !== converted[i]) changed++;
  }
  if (changed === 0) return false;

  const tradMatches = sample.match(TRAD_ONLY_RE);
  const tradCount = tradMatches ? tradMatches.length : 0;

  // Short text (titles / feed names): convert if any simplified chars found and not predominantly traditional
  if (cjk.length <= 20) {
    return changed >= 1 && changed >= tradCount;
  }

  // Longer text (article body): clearly simplified when changed chars exceed traditional-only chars
  return changed >= 3 && changed > tradCount * 0.8;
}

/**
 * Convert a plain text string from Simplified -> Traditional if detected as Simplified.
 * Safe synchronous call once ensureS2TReady() has resolved.
 */
export function convertTextIfSimplified(text, { useTaiwanPhrases = true, force = false } = {}) {
  if (!text || !convTwp || !convTw) return text;
  if (!force && !isLikelySimplified(text)) return text;
  return useTaiwanPhrases ? convTwp(text) : convTw(text);
}

/**
 * Convert all text nodes inside a DOM container (e.g. article body) from Simplified -> Traditional,
 * strictly skipping code blocks (<pre>, <code>, <kbd>, <samp>, <script>, <style>) so code is untouched.
 * Returns true if conversion was performed.
 */
export function convertElementIfSimplified(container, { useTaiwanPhrases = true, force = false } = {}) {
  if (!container || !convTwp || !convTw) return false;

  const sampleText = (container.textContent || '').trim();
  if (!force && !isLikelySimplified(sampleText)) {
    return false;
  }

  const converter = useTaiwanPhrases ? convTwp : convTw;
  const skipTags = new Set(['PRE', 'CODE', 'KBD', 'SAMP', 'SCRIPT', 'STYLE', 'TEXTAREA']);

  function walk(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const val = node.nodeValue;
      if (val && /[\u4e00-\u9fff]/.test(val)) {
        const next = converter(val);
        if (next !== val) node.nodeValue = next;
      }
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (skipTags.has(node.tagName)) return;
      for (const child of node.childNodes) {
        walk(child);
      }
    }
  }

  walk(container);
  return true;
}
