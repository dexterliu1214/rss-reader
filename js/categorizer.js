/**
 * Automatic RSS Feed Categorizer
 * - Works out-of-the-box using weighted multilingual topic rules (feed title, URL, and synced article titles)
 * - Optionally upgrades to LLM-powered categorization when an AI API key/endpoint is configured
 */

const CATEGORY_RULES = [
  {
    category: 'iOS & Swift',
    titleKeywords: [
      /\bswift(ui)?\b/i,
      /\bios\b/i,
      /\bxcode\b/i,
      /\buikit\b/i,
      /\bcocoa(pods)?\b/i,
      /\bwwdc\b/i,
      /\bvisionos\b/i,
      /\bipad(os)?\b/i,
      /\bmacos\b/i,
      /\bobjective-?c\b/i,
      /蘋果開發|苹果开发|swift/i,
    ],
    articleKeywords: [
      /\bswift(ui)?\b/i,
      /\bxcode\b/i,
      /\bios\s*\d*/i,
      /\bapp\s*store\b/i,
      /\buikit\b/i,
      /\bcoredata\b/i,
      /\bswiftdata\b/i,
      /\bwwdc\b/i,
    ],
  },
  {
    category: '程式開發',
    titleKeywords: [
      /\b(javascript|typescript|css|html5?|react|vue|angular|svelte|next\.?js|node\.?js|python|rust|golang|java|kotlin|php|ruby|docker|kubernetes|k8s|linux|devops|github|gitlab|git)\b/i,
      /\b(dev|developer|coding|code|programming|frontend|backend|fullstack|software\s*(?:dev|engineer)|engineering|algorithm|self-?host|selfh|open\s*source|webdev|api|cloud)\b/i,
      /程式|程序|開發|开发|前端|後端|后端|工程師|工程师|架構|架构|開源|开源|執行緒|执行绪|網絡日誌|网络日志|技術|技术|月刊|代碼|代码|設計資源|免费資源|免費的磚|免费的砖/i,
    ],
    articleKeywords: [
      /\b(github|javascript|typescript|css|react|python|rust|docker|api|cli|sdk|llm|agent|open\s*source|framework|library|database|sql|self-?hosted|browser)\b/i,
      /開源|开源|程式碼|代码|開發者|开发者|前端|後端|框架|演算法|算法|資料庫|数据库|部署|伺服器|服务器|免費|免费|工具/i,
    ],
  },
  {
    category: '遊戲娛樂',
    titleKeywords: [
      /(?:\bgame\b|gamers?|gaming|steam|steamdeck|nintendo|playstation|ps5|xbox|switch|esports?|\brpg\b|indie\s*game)/i,
      /遊戲|游戏|電玩|电玩|主機|主机|掌機|掌机|動漫|动漫|實況|电竞|電競/i,
    ],
    articleKeywords: [
      /\b(steam|playstation|xbox|nintendo|switch|dlc|fps|rpg|patch\s*notes|gameplay|trailer)\b/i,
      /遊戲|游戏|玩家|發售|发售|更新檔|電玩|任天堂|索尼|暴雪|Steam/i,
    ],
  },
  {
    category: '科技與 3C',
    titleKeywords: [
      /\b(tech|technology|tesla|ev|ai|openai|gemini|claude|apple|iphone|android|mobile|phone|gadget|hardware|pc|laptop|startup|cyber|security|infosec|it|ithome|solidot|verge|wired|ars\s*technica|engadget|rocket)\b/i,
      /科技|3C|流動|流动|行動|電腦|电脑|手機|手机|數位|數碼|数码|硬體|硬件|資訊|资讯|資安|创业|創業|電動車|电动车|晶片|芯片|人工智慧|人工智能/i,
    ],
    articleKeywords: [
      /\b(tesla|fsd|apple|iphone|macbook|google|microsoft|openai|nvidia|amd|intel|android|cybersecurity|ransomware|ev|battery|chip)\b/i,
      /科技|手機|手机|晶片|芯片|資安|漏洞|攻擊|更新|發表|发布|模型|AI|電動車|蘋果|谷歌|微軟|輝達/i,
    ],
  },
  {
    category: '音樂與生活',
    titleKeywords: [
      /\b(music|guitar|fret|piano|audio|synth|sound|health|wellness|fitness|nutrition|medical|doctor|science|life|lifestyle|food|travel|book|coffee|photo)\b/i,
      /音樂|音乐|吉他|樂器|養生|养生|保健|健康|醫學|医学|科學|科学|營養|营养|運動|运动|生活|美食|旅遊|旅游|攝影|摄影|閱讀|阅读/i,
    ],
    articleKeywords: [
      /\b(guitar|chord|scale|fretboard|music|health|study|clinical|vitamin|diet|sleep|exercise|medicine)\b/i,
      /健康|養生|研究|臨床|醫學|維生素|飲食|運動|睡眠|音樂|吉他|和弦/i,
    ],
  },
  {
    category: '財經與商業',
    titleKeywords: [
      /\b(finance|financial|invest|investing|stock|market|economy|economics|business|money|crypto|bitcoin|fintech|bloomberg|wsj|ft)\b/i,
      /財經|财经|投資|投资|理財|理财|股市|股票|金融|經濟|经济|商業|商业|市場|市场|加密貨幣/i,
    ],
    articleKeywords: [
      /\b(stock|etf|fed|inflation|earnings|revenue|ipo|valuation|market|economy)\b/i,
      /財報|營收|股市|股價|聯準會|通膨|利率|投資|經濟|商業/i,
    ],
  },
  {
    category: '新聞與時事',
    titleKeywords: [
      /\b(news|daily|times|post|herald|tribune|bbc|cnn|reuters|guardian|nytimes|npr)\b/i,
      /新聞|新闻|時事|时事|日報|日报|早報|晚報|週報|周报|快訊/i,
    ],
    articleKeywords: [],
  },
];

/**
 * Categorize a single feed using weighted scoring on title, URL, and optional synced article titles.
 */
export function categorizeFeed(feed, articles = []) {
  const titleText = feed.title || '';
  const urlText = `${feed.xmlUrl || ''} ${feed.htmlUrl || ''}`;
  const articleText = articles
    .slice(0, 12)
    .map((a) => a.title || '')
    .join(' ');

  let bestCategory = '未分類';
  let bestScore = 0;

  for (const rule of CATEGORY_RULES) {
    let score = 0;

    for (const re of rule.titleKeywords) {
      if (re.test(titleText)) score += 6;
      if (re.test(urlText)) score += 4;
    }

    if (articleText && rule.articleKeywords.length > 0) {
      let artHits = 0;
      for (const re of rule.articleKeywords) {
        const matches = articleText.match(new RegExp(re.source, 'gi'));
        if (matches) artHits += Math.min(matches.length, 4);
      }
      score += Math.min(artHits * 1.5, 10);
    }

    // Slight priority bonus for more specific technical categories over generic "新聞與時事"
    if (rule.category === '新聞與時事' && score > 0) {
      score *= 0.45;
    }

    if (score > bestScore) {
      bestScore = score;
      bestCategory = rule.category;
    }
  }

  return bestScore >= 3 ? bestCategory : '未分類';
}

/**
 * Batch auto-categorize feeds.
 * If useAI is true and user has an AI API endpoint+key (or local Ollama), uses LLM for semantic grouping;
 * otherwise falls back seamlessly to the fast built-in rule+article engine.
 */
export async function autoCategorizeFeeds(feeds, articlesByFeed = new Map(), settings = {}, options = {}) {
  const { onlyUncategorized = false, allowAI = true } = options;

  const targetFeeds = onlyUncategorized
    ? feeds.filter((f) => !f.category || f.category === '未分類')
    : feeds;

  if (targetFeeds.length === 0) {
    return { updatedCount: 0, method: 'none' };
  }

  // Try AI categorization if explicitly allowed and configured
  const endpoint = (settings.aiEndpoint || '').trim();
  const apiKey = (settings.aiApiKey || '').trim();
  const isLocal = endpoint.includes('localhost') || endpoint.includes('127.0.0.1');

  if (allowAI && endpoint && (apiKey || isLocal)) {
    try {
      const mapping = await categorizeWithAI(targetFeeds, articlesByFeed, settings);
      let updatedCount = 0;
      for (const feed of targetFeeds) {
        const nextCat = mapping[feed.id];
        if (nextCat && typeof nextCat === 'string' && nextCat.trim() && nextCat.trim() !== feed.category) {
          feed.category = nextCat.trim().slice(0, 20);
          updatedCount++;
        }
      }
      return { updatedCount, method: 'ai' };
    } catch (err) {
      console.warn('AI categorization failed, falling back to built-in rules:', err);
    }
  }

  // Built-in smart rule + article title categorizer
  let updatedCount = 0;
  for (const feed of targetFeeds) {
    const articles = articlesByFeed.get(feed.id) || [];
    const nextCat = categorizeFeed(feed, articles);
    if (nextCat && nextCat !== feed.category) {
      feed.category = nextCat;
      updatedCount++;
    }
  }

  return { updatedCount, method: 'rules' };
}

async function categorizeWithAI(feeds, articlesByFeed, settings) {
  const endpoint = settings.aiEndpoint.trim();
  const apiKey = (settings.aiApiKey || '').trim();
  const model = (settings.aiModel || 'gemini-2.5-flash').trim();

  const payload = feeds.map((f) => {
    const sampleTitles = (articlesByFeed.get(f.id) || [])
      .slice(0, 3)
      .map((a) => a.title)
      .filter(Boolean);
    return {
      id: f.id,
      title: f.title,
      url: f.htmlUrl || f.xmlUrl,
      samples: sampleTitles,
    };
  });

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        {
          role: 'system',
          content:
            '你是 RSS 訂閱分類整理助手。請將輸入的訂閱源整理為 4 到 7 個簡潔清晰的繁體中文分類名稱（例如：iOS & Swift、程式開發、科技與 3C、遊戲娛樂、音樂與生活、財經與商業）。' +
            '只回傳一個合法的 JSON 物件，key 是每個訂閱源的 id，value 是分類名稱，不要有任何額外說明或 markdown 標記。',
        },
        {
          role: 'user',
          content: JSON.stringify(payload),
        },
      ],
    }),
  });

  if (!res.ok) throw new Error(`AI HTTP ${res.status}`);
  const data = await res.json();
  const content = (data?.choices?.[0]?.message?.content || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const parsed = JSON.parse(content);
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid AI category JSON');
  return parsed;
}
