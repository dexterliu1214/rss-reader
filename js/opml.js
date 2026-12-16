/**
 * OPML 1.0 / 2.0 Parser & Exporter
 */

import { categorizeFeed } from './categorizer.js';

export function generateFeedId(xmlUrl) {
  let hash = 0;
  for (let i = 0; i < xmlUrl.length; i++) {
    hash = ((hash << 5) - hash + xmlUrl.charCodeAt(i)) | 0;
  }
  return 'feed-' + Math.abs(hash).toString(36);
}

/**
 * Parse an OPML XML string into an array of feed objects.
 * Preserves nested folder categories if present.
 */
export function parseOPML(xmlString) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlString, 'text/xml');
  const parseError = doc.querySelector('parsererror');
  if (parseError) {
    throw new Error('OPML XML 格式無法解析，請確認檔案格式正確。');
  }

  const feeds = [];
  const seen = new Set();

  function walk(node, category = '未分類') {
    const children = Array.from(node.children).filter(
      (el) => el.tagName.toLowerCase() === 'outline'
    );
    for (const el of children) {
      const xmlUrl = el.getAttribute('xmlUrl') || el.getAttribute('xmlurl');
      const title =
        el.getAttribute('title') ||
        el.getAttribute('text') ||
        xmlUrl ||
        '未命名訂閱源';
      const htmlUrl = el.getAttribute('htmlUrl') || el.getAttribute('htmlurl') || '';

      if (xmlUrl) {
        const normalized = xmlUrl.trim();
        if (!seen.has(normalized)) {
          seen.add(normalized);
          const feedObj = {
            id: generateFeedId(normalized),
            title: title.trim(),
            xmlUrl: normalized,
            htmlUrl: htmlUrl.trim(),
            category: category || '未分類',
            lang: detectTitleLang(title),
          };
          // Auto-categorize flat OPML items that have no parent folder
          if (feedObj.category === '未分類') {
            feedObj.category = categorizeFeed(feedObj);
          }
          feeds.push(feedObj);
        }
      } else {
        // Folder outline
        const folderName = (el.getAttribute('title') || el.getAttribute('text') || '').trim();
        walk(el, folderName || category);
      }
    }
  }

  const body = doc.querySelector('body');
  if (body) {
    walk(body, '未分類');
  }

  return feeds;
}

function detectTitleLang(text) {
  if (!text) return '';
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  // Don't assume ASCII brand names (e.g. iThome, 4Gamers, Solidot, OneV's Den) are English — wait for synced articles!
  return cjk >= 2 ? 'zh' : '';
}

function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Export an array of feed objects to OPML 2.0 XML string.
 */
export function exportOPML(feeds, title = 'My RSS Reader Subscriptions') {
  const groups = new Map();
  for (const feed of feeds) {
    const cat = feed.category || '未分類';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(feed);
  }

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    `    <title>${escapeXml(title)}</title>`,
    `    <dateCreated>${new Date().toUTCString()}</dateCreated>`,
    '  </head>',
    '  <body>',
  ];

  for (const [cat, items] of groups.entries()) {
    lines.push(`    <outline text="${escapeXml(cat)}" title="${escapeXml(cat)}">`);
    for (const f of items) {
      lines.push(
        `      <outline type="rss" text="${escapeXml(f.title)}" title="${escapeXml(f.title)}" xmlUrl="${escapeXml(f.xmlUrl)}" htmlUrl="${escapeXml(f.htmlUrl || '')}" />`
      );
    }
    lines.push('    </outline>');
  }

  lines.push('  </body>', '</opml>');
  return lines.join('\n');
}
