# Folio RSS — 純前端雙語 RSS 閱讀器

零建置步驟（純原生 HTML / CSS / ES Modules），直接推送即可部署於 **GitHub Pages** 的現代三欄式 RSS 閱讀器。預設為空白清單，開啟後直接匯入您的 OPML 檔案或新增 RSS 網址即可開始閱讀。

## 主要功能

- **零建置純前端架構**：無需 `npm build` 或後端伺服器，直接部署於 GitHub Pages 或本機靜態伺服器即可運作。
- **純瀏覽器即時抓取（多代理自動備援）**：內建 AllOrigins、CodeTabs、CorsProxy、RSS2JSON 自動輪詢與健康度排序，並支援填入自訂代理（如 Cloudflare Worker）。
- **一鍵「載入完整內容」(`f`)**：
  - 針對僅提供摘要的 RSS 來源（如 iThome、4Gamers、新聞媒體等），自動透過代理擷取原文網頁並以 Readability 演算法抽取正文與圖片（懶載入圖片自動修復）。
  - 若原站需 JS 渲染或受防護，自動備援至 Jina Reader 擷取全文。
  - 擷取結果會自動快取於 IndexedDB，且與翻譯模式連動（載入全文後自動重新翻譯）。
- **沉浸式雙語翻譯 (`t`)**：
  - 支援 **原文 / 雙語對照 / 純譯文** 三種模式切換，保留程式碼區塊與圖片排版，並支援 **列表標題翻譯**。
  - **免費開箱即用**：預設採用 Google 免費翻譯端點（含 MyMemory 備援）＋ IndexedDB 永久快取。
  - **瀏覽器內建離線 AI**：Chrome 138+ / Edge 148+ 可切換使用 `window.Translator` 裝置端離線翻譯。
  - **自訂 AI API（選填）**：支援填入 Gemini、OpenAI 或本機 Ollama（僅存於瀏覽器 `localStorage`），並解鎖 **AI 重點摘要** 功能。
- **關於 Apple Intelligence / Safari**：
  - 目前 Apple 未在 Safari / WebKit 開放 JavaScript Web API 讓網頁直接呼叫 Apple Intelligence 或系統翻譯框架。
  - 本站文章已使用語意 `<article lang="...">` 標記，因此除了內建翻譯引擎外，您也可以直接在 Safari 網址列使用**原生整頁翻譯**，或選取段落呼叫 **Apple Intelligence 書寫工具（摘要／重點整理）**。
- **完整閱讀器體驗**：支援 OPML 匯入／匯出、新增／刪除訂閱源、淺色／暖紙／深色主題、黑體／明體與字級調整、全文搜尋、收藏與已讀同步、響應式行動裝置介面、鍵盤快捷鍵（按 `?` 查看）。

## 部署到 GitHub Pages（3 步驟）

1. 在 GitHub 建立一個新的 Repository（例如 `rss-reader`）。
2. 將此專案推送到 `main` 分支：
   ```bash
   git init
   git add .
   git commit -m "Initial Folio RSS reader"
   git branch -M main
   git remote add origin https://github.com/<你的帳號>/rss-reader.git
   git push -u origin main
   ```
3. 前往 Repository 的 **Settings → Pages**：
   - **Source** 選擇 `Deploy from a branch`
   - **Branch** 選擇 `main` 與 `/ (root)`，按下 **Save**。
   - 稍待約 1 分鐘即可透過 `https://<你的帳號>.github.io/rss-reader/` 使用！

## 本機預覽

由於使用原生 ES Modules (`type="module"`)，請透過簡易靜態伺服器開啟（不要直接雙擊 `file://`）：

```bash
python3 -m http.server 8080
```

然後在瀏覽器開啟 `http://localhost:8080`。

## （選填）自建免費 Cloudflare Worker CORS 代理

若覺得公共代理偶爾限流，可免費在 Cloudflare Workers 建立一個極簡代理，並將網址填入「設定 → 自訂 CORS Proxy URL」（例如 `https://your-worker.workers.dev/?url=`）：

```javascript
export default {
  async fetch(request) {
    const target = new URL(request.url).searchParams.get('url');
    if (!target) return new Response('Missing url', { status: 400 });
    const resp = await fetch(target, {
      headers: { 'User-Agent': 'FolioRSS/1.0' },
      redirect: 'follow',
    });
    const headers = new Headers(resp.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    return new Response(resp.body, { status: resp.status, headers });
  },
};
```
