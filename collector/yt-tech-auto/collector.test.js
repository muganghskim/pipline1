import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUrl, parseFeed, extractArticle, deduplicate, collect, request } from './collector.js';

const source = { id: 'blog', name: 'Test blog', url: 'https://example.com', feed_url: 'https://example.com/feed' };
const article = `<!doctype html><html><head><title>AI tool</title><meta name="author" content="Author">
  <meta property="og:image" content="/cover.jpg"><link rel="license" href="/license"></head><body>
  <nav>irrelevant</nav><article><h1>AI tool</h1><p>${'Actual article content. '.repeat(20)}</p>
  <img src="/logo.png" width="500" height="300"><img data-src="/demo.gif" width="800" height="600" alt="Demo">
  <picture><img srcset="/small.png 300w, /large.png 1200w" alt="Output"></picture>
  <video><source src="/clip.mp4"></video><h2>Results</h2></article></body></html>`;

test('URL normalization rejects empty/unsafe values and strips tracking', () => {
  assert.equal(normalizeUrl(undefined, source.url), '');
  assert.equal(normalizeUrl('javascript:alert(1)'), '');
  assert.equal(normalizeUrl('/post/?utm_source=x#part', source.url), 'https://example.com/post');
});
test('RSS and Atom extract URLs, dates and decoded summaries', () => {
  const rss = parseFeed(`<rss><channel><item><title>AI &amp; tools</title><link>https://example.com/post</link>
    <pubDate>Tue, 01 Dec 2026 09:00:00 GMT</pubDate><description><![CDATA[<p>Demo</p>]]></description></item></channel></rss>`, source);
  assert.equal(rss[0].title, 'AI & tools'); assert.equal(rss[0].raw_content, 'Demo');
  const atom = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Launch</title>
    <link rel="self" href="/api"/><link rel="alternate" href="/launch"/><content>Details</content></entry></feed>`, source);
  assert.equal(atom[0].url, 'https://example.com/launch');
  assert.throws(() => parseFeed('<html>Challenge</html>', source), /Not an RSS/);
});
test('article media retains GIF/video/srcset, drops logos, distinguishes thumbnails', () => {
  const item = extractArticle(article, 'https://example.com/post');
  assert.equal(item.capture_mode, 'article_media');
  assert.deepEqual(item.visual_summary, { images: 1, gifs: 1, videos: 1 });
  assert.ok(item.media_assets.some(m => m.url === 'https://example.com/large.png'));
  assert.ok(item.capture_targets.some(t => t.selector === 'img[data-src="/demo.gif"]'));
  assert.ok(!item.raw_content.includes('irrelevant'));
  assert.equal(item.credit.author, 'Author'); assert.equal(item.reuse_status, 'unknown');
  assert.equal(item.credit.declared_license_url, 'https://example.com/license');
});
test('cross-source dedup keeps metrics and reactions', () => {
  const items = deduplicate([{ source: 'github_trending', url: 'https://example.com/post/', metrics: { stars_today: 5 } },
    { source: 'hacker_news', url: 'https://example.com/post?utm_source=hn', metrics: { hn_score: 200 }, community_reactions: ['Useful'] }]);
  assert.equal(items.length, 1); assert.equal(items[0].metrics.hn_score, 200);
  assert.deepEqual(items[0].community_reactions, ['Useful']); assert.equal(items[0].discovered_on.length, 2);
});
test('source failures are isolated and HN accepts non-GitHub AI news', async () => {
  const fetcher = async url => {
    if (url.includes('/trending')) return new Response('blocked', { status: 403 });
    if (url.includes('/topstories.json')) return Response.json([1]);
    if (url.endsWith('/item/1.json')) return Response.json({ id: 1, type: 'story', score: 200, title: 'New AI model released', url: 'https://example.com/post', kids: [2] });
    if (url.endsWith('/item/2.json')) return Response.json({ text: '<p>Useful in production</p>' });
    if (url === source.feed_url) return new Response('<rss><channel><item><title>AI tool</title><link>https://example.com/post</link></item></channel></rss>');
    return new Response(article, { headers: { 'content-type': 'text/html;charset=utf-8' } });
  };
  const result = await collect({ sources: [source], fetcher, log: () => {} });
  assert.equal(result.items.length, 1); assert.equal(result.items[0].fetch_status, 'ok');
  assert.equal(result.items[0].metrics.hn_score, 200);
  assert.equal(result.reports.find(r => r.source === 'github_trending').status, 'error');
  assert.deepEqual(result.items[0].community_reactions, ['Useful in production']);
});
test('request rejects oversized responses before parsing', async () => {
  await assert.rejects(request('https://example.com', async () => new Response('data', {
    headers: { 'content-length': String(6 * 1024 * 1024) } })), /too large/);
});

test('GeekNews follows the original article while retaining the discussion URL', async () => {
  const feed = { ...source, id: 'geeknews', feed_url: 'https://news.hada.io/rss/news' };
  const fetcher = async url => {
    if (url.includes('/trending')) return new Response('<html><body>No repos</body></html>');
    if (url.includes('/topstories.json')) return Response.json([]);
    if (url === feed.feed_url) return new Response('<rss><channel><item><title>AI article</title><link>https://news.hada.io/topic?id=1</link></item></channel></rss>');
    if (url.startsWith('https://news.hada.io/topic')) return new Response('<html><body><div class="topictitle"><a href="https://example.com/original">Original</a></div></body></html>');
    return new Response(article, { headers: { 'content-type': 'text/html' } });
  };
  const result = await collect({ sources: [feed], fetcher, log: () => {} });
  assert.equal(result.items[0].article_url, 'https://example.com/original');
  assert.equal(result.items[0].discussion_url, 'https://news.hada.io/topic?id=1');
  assert.equal(result.items[0].visual_summary.gifs, 1);
});
