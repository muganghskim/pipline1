import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(HERE, 'data');
const TOPICS = /\b(ai|llm|agent|model|coding|code|developer|software|programming|browser|open.source|database|gpu|robot|automation|api|inference|javascript|typescript|python|rust|security|linux|tool)\b|인공지능|개발|자동화|모델|에이전트|브라우저|오픈소스|보안/i;
const HEADERS = { 'User-Agent': 'yt-tech-auto/2.0 (public article and feed collector)' };
const MAX_BYTES = 5 * 1024 * 1024;

export function normalizeUrl(value, base) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const u = new URL(value, base);
    if (!['http:', 'https:'].includes(u.protocol)) return '';
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) if (/^utm_|^(fbclid|gclid)$/i.test(key)) u.searchParams.delete(key);
    return u.href.replace(/\/$/, '');
  } catch { return ''; }
}

export async function request(url, fetcher = fetch) {
  const res = await fetcher(url, { headers: HEADERS, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new Error(`Response too large: ${url}`);
  const reader = res.body.getReader();
  const chunks = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_BYTES) throw new Error(`Response too large: ${url}`);
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = Buffer.concat(chunks);
  const encoding = res.headers.get('content-type')?.match(/charset=["']?([^;\s"']+)/i)?.[1] ||
    bytes.subarray(0, 2048).toString('latin1').match(/charset=["']?([^\s"'/>;]+)/i)?.[1] || 'utf-8';
  let text;
  try { text = new TextDecoder(encoding).decode(bytes); } catch { text = bytes.toString('utf8'); }
  return { text, url: res.url || url, contentType: res.headers.get('content-type') || '' };
}

export async function mapLimit(items, limit, fn) {
  const result = new Array(items.length); let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) { const i = cursor++; result[i] = await fn(items[i], i); }
  }));
  return result;
}

function plain(html) { return cheerio.load(html || '').text().replace(/\s+/g, ' ').trim(); }

export function parseFeed(xml, source) {
  const $ = cheerio.load(xml, { xmlMode: true });
  const entries = $('item, entry');
  if (!entries.length && !$('rss, feed').length) throw new Error('Not an RSS/Atom feed');
  return entries.toArray().map(el => {
    const node = $(el);
    const link = node.children('link').filter((_, n) => !$(n).attr('rel') || $(n).attr('rel') === 'alternate').first();
    const url = normalizeUrl(link.attr('href') || link.text(), source.feed_url);
    const summary = node.children().filter((_, n) => ['description', 'summary', 'content', 'content:encoded'].includes(n.tagName)).first().text();
    return { source: source.id, source_name: source.name, source_url: source.url,
      title: plain(node.children('title').text()), url, article_url: url, demo_url: url,
      description: plain(summary).slice(0, 600), language: 'Unknown', metrics: {},
      published_at: node.children('pubDate, published, updated').first().text().trim(),
      raw_content: plain(summary).slice(0, 8000), community_reactions: [] };
  }).filter(i => i.url && i.title && (!source.topic_filter || TOPICS.test(`${i.title} ${i.description}`)));
}

export function extractArticle(html, url) {
  const $ = cheerio.load(html);
  const roots = $('article.markdown-body, article, main, [role="main"], .post-content, .entry-content').toArray();
  roots.sort((a, b) => $(b).text().length - $(a).text().length);
  const root = roots.length ? $(roots.find(el => $(el).is('article.markdown-body')) || roots[0]) : $('body');
  const title = $('meta[property="og:title"]').attr('content') || $('h1').first().text() || $('title').text();
  const description = $('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || '';
  const media = [], seen = new Set();
  root.find('img, video').each((_, el) => {
    const node = $(el), tag = el.tagName;
    const srcset = node.attr('srcset') || node.closest('picture').find('source').last().attr('srcset');
    const setSource = srcset?.split(',').map(x => x.trim().split(/\s+/)[0]).filter(Boolean).pop();
    const attr = node.attr('data-src') ? 'data-src' : 'src';
    const original = node.attr(attr) || setSource || node.find('source').first().attr('src');
    const mediaUrl = normalizeUrl(original, url);
    const width = parseInt(node.attr('width'), 10) || null, height = parseInt(node.attr('height'), 10) || null;
    if (!mediaUrl || seen.has(mediaUrl) || /shields\.io|badge|avatar|favicon|tracking|pixel|logo/i.test(mediaUrl) ||
      (width && width < 200) || (height && height < 100)) return;
    seen.add(mediaUrl);
    const selector = node.attr(attr) ? `${tag}[${attr}=${JSON.stringify(node.attr(attr))}]` : tag;
    media.push({ type: tag === 'video' ? 'video' : /\.gif(?:$|\?)/i.test(mediaUrl) ? 'gif' : 'image',
      url: mediaUrl, original_src: original, selector, alt: node.attr('alt') || node.attr('title') || '',
      width, height, role: 'article_media', source_page: url, reuse_status: 'unknown' });
  });
  const thumbnail = normalizeUrl($('meta[property="og:image"]').attr('content'), url);
  if (thumbnail && !seen.has(thumbnail)) media.push({ type: 'image', url: thumbnail, selector: '',
    alt: plain(title), role: 'thumbnail', source_page: url, reuse_status: 'unknown' });
  const headings = root.find('h1,h2,h3').toArray().map(el => $(el).text().replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 20);
  const licenseUrl = normalizeUrl($('a[rel~="license"], link[rel~="license"]').first().attr('href'), url);
  const author = $('meta[name="author"]').attr('content') || $('[rel="author"]').first().text().trim();
  root.find('script,style,nav,footer,form,button,aside,noscript').remove();
  root.find('h1,h2,h3,h4,p,li,pre,blockquote').each((_, el) => $(el).append('\n'));
  const text = root.text().replace(/[\t ]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim().slice(0, 8000);
  return { title: plain(title), description: plain(description), raw_content: text, headings,
    media_assets: media.slice(0, 20), article_url: url, capture_mode: media.some(m => m.role === 'article_media') ? 'article_media' : 'article',
    capture_targets: [ ...media.filter(m => m.role === 'article_media').slice(0, 6).map(m => ({ type: 'media', selector: m.selector, url: m.url })),
      ...headings.slice(0, 4).map(text => ({ type: 'heading', text })) ],
    visual_summary: { images: media.filter(m => m.role === 'article_media' && m.type === 'image').length,
      gifs: media.filter(m => m.type === 'gif').length, videos: media.filter(m => m.type === 'video').length },
    credit: { source_url: url, author: author || '', declared_license_url: licenseUrl }, reuse_status: 'unknown' };
}

async function githubTrending(fetcher) {
  const { text } = await request('https://github.com/trending?since=daily', fetcher);
  const $ = cheerio.load(text);
  return $('article.Box-row').toArray().map(el => {
    const node = $(el), repo = node.find('h2 a').attr('href')?.replace(/^\//, '').trim();
    if (!repo || /awesome|roadmap|interview|free-programming-books/i.test(repo)) return null;
    const url = `https://github.com/${repo}`;
    return { source: 'github_trending', source_name: 'GitHub Trending', title: repo, url, article_url: url, demo_url: url,
      description: node.find('p').first().text().trim(), language: node.find('[itemprop="programmingLanguage"]').text().trim() || 'Unknown',
      metrics: { stars_today: Number(node.find('span.d-inline-block.float-sm-right').text().replace(/\D/g, '')) || 0 }, community_reactions: [] };
  }).filter(Boolean).sort((a, b) => b.metrics.stars_today - a.metrics.stars_today);
}

async function hackerNews(fetcher) {
  const json = async url => JSON.parse((await request(url, fetcher)).text);
  const ids = (await json('https://hacker-news.firebaseio.com/v0/topstories.json')).slice(0, 40);
  const stories = await mapLimit(ids, 4, async id => {
    try { return await json(`https://hacker-news.firebaseio.com/v0/item/${id}.json`); } catch { return null; }
  });
  const selected = stories.filter(i => i && !i.deleted && !i.dead && i.url && i.type === 'story' &&
    i.score >= (/^Show HN:/i.test(i.title) ? 50 : 100) && (TOPICS.test(i.title) || /github\.com\//.test(i.url))).slice(0, 6);
  return mapLimit(selected, 3, async i => {
    const comments = await mapLimit((i.kids || []).slice(0, 3), 3, async id => {
      try { const c = await json(`https://hacker-news.firebaseio.com/v0/item/${id}.json`); return c && !c.deleted && !c.dead ? plain(c.text).slice(0, 600) : ''; } catch { return ''; }
    });
    return { source: 'hacker_news', source_name: 'Hacker News', title: i.title, url: normalizeUrl(i.url),
      article_url: normalizeUrl(i.url), demo_url: normalizeUrl(i.url), discussion_url: `https://news.ycombinator.com/item?id=${i.id}`,
      description: i.title, language: 'Unknown', metrics: { hn_score: i.score, comments_count: i.descendants || 0 }, community_reactions: comments.filter(Boolean) };
  });
}

export function deduplicate(items) {
  const urls = new Map();
  for (const item of items) {
    const key = normalizeUrl(item.url);
    if (!key) continue;
    const previous = urls.get(key);
    if (previous) {
      previous.metrics = { ...previous.metrics, ...item.metrics };
      previous.community_reactions = [...new Set([...(previous.community_reactions || []), ...(item.community_reactions || [])])];
      previous.discovered_on = [...new Set([...(previous.discovered_on || [previous.source]), item.source])];
      if (item.discussion_url) previous.discussion_url = item.discussion_url;
    } else urls.set(key, { ...item, url: key, discovered_on: [item.source] });
  }
  return [...urls.values()];
}

export async function collect({ sources, seen = new Set(), fetcher = fetch, log = console.log } = {}) {
  const jobs = [
    { id: 'github_trending', limit: 3, load: () => githubTrending(fetcher) },
    { id: 'hacker_news', limit: 6, load: () => hackerNews(fetcher) },
    ...sources.filter(s => s.enabled !== false).map(s => ({ id: s.id, limit: s.limit || 3,
      load: async () => parseFeed((await request(s.feed_url, fetcher)).text, s) })),
  ];
  const reports = await mapLimit(jobs, 3, async job => {
    log(`Collecting ${job.id}`);
    try {
      const items = (await job.load()).filter(i => !seen.has(normalizeUrl(i.url))).slice(0, job.limit);
      return { source: job.id, status: 'ok', items };
    } catch (error) { log(`  ${job.id}: ${error.message}`); return { source: job.id, status: 'error', error: error.message, items: [] }; }
  });
  const candidates = deduplicate(reports.flatMap(r => r.items));
  const enriched = await mapLimit(candidates, 4, async item => {
    log(`Extracting: ${item.title}`);
    try {
      let response = await request(item.url, fetcher);
      // GeekNews topic pages are discussion hubs; prefer the linked original article.
      if (item.source === 'geeknews' && new URL(response.url).hostname === 'news.hada.io') {
        const $ = cheerio.load(response.text);
        const original = normalizeUrl($('.topictitle a[href], a.topictitle[href], h1 a[href]').first().attr('href'), response.url);
        if (original && new URL(original).hostname !== 'news.hada.io') {
          item.discussion_url = item.url;
          response = await request(original, fetcher);
        }
      }
      if (/application\/pdf|image\//i.test(response.contentType)) throw new Error('Not an HTML article');
      if (!/<(?:html|body|article|main)\b/i.test(response.text)) throw new Error('Not an HTML article');
      const extracted = extractArticle(response.text, response.url);
      if (extracted.raw_content.length < 100) throw new Error('Article empty or blocked');
      return { ...item, ...extracted, title: item.title, description: extracted.description || item.description,
        fetch_status: 'ok', collected_at: new Date().toISOString() };
    } catch (error) {
      return { ...item, raw_content: item.raw_content || '', media_assets: [], capture_targets: [], headings: [],
        capture_mode: 'article', reuse_status: 'unknown', fetch_status: 'error', fetch_error: error.message,
        collected_at: new Date().toISOString() };
    }
  });
  return { items: enriched, reports: reports.map(({ items, ...report }) => ({ ...report, count: items.length })) };
}

async function readJson(file, missing) {
  try { return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code === 'ENOENT') return missing; throw error; }
}
async function writeJson(file, value) {
  await fs.writeFile(`${file}.tmp`, JSON.stringify(value, null, 2) + '\n', 'utf8');
  await fs.rename(`${file}.tmp`, file);
}

export async function main() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date());
  const output = path.join(DATA_DIR, `candidates_${date}.json`);
  const sources = await readJson(path.join(HERE, 'sources.json'), []);
  const seen = new Set((await readJson(path.join(DATA_DIR, 'seen_items.json'), [])).map(u => normalizeUrl(u)));
  const previous = await readJson(output, []);
  const result = await collect({ sources, seen });
  await writeJson(path.join(DATA_DIR, `collector_report_${date}.json`), { date, sources: result.reports });
  if (result.reports.every(r => r.status === 'error')) throw new Error('All sources failed; previous candidates preserved. See collector_report.');
  // Merge same-day reruns instead of overwriting a usable batch with an empty array.
  const merged = deduplicate([...previous, ...result.items]);
  // Replace old extraction for refreshed entries, while keeping merged discussion metrics.
  for (const fresh of result.items) {
    const stored = merged.find(i => normalizeUrl(i.url) === normalizeUrl(fresh.url));
    if (stored) Object.assign(stored, fresh, { metrics: { ...stored.metrics, ...fresh.metrics } });
  }
  await writeJson(output, merged);
  for (const item of result.items) if (item.fetch_status === 'ok') seen.add(normalizeUrl(item.url));
  await writeJson(path.join(DATA_DIR, 'seen_items.json'), [...seen]);
  console.log(`Saved ${merged.length} candidates (${result.items.length} new). ${output}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
