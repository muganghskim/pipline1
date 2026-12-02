import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { openWithFallback, preparePage, findFocus, discoverMedia, focusMedia, run, mobileContextOptions } from './recorder.js';

test('subprocess stdout is drained and a stalled subprocess times out', async () => {
  const result = await run(process.execPath, ['-e', 'process.stdout.write("x".repeat(1024*1024))']);
  assert.equal(result.code, 0);
  await assert.rejects(run(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 200 }), /timed out/);
});

test('recording page preparation and navigation regressions', async t => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage(mobileContextOptions());
    await page.route('**/*', route => {
      const url = route.request().url();
      if (url.includes('/bad')) return route.fulfill({ status: 404, body: 'Not found '.repeat(100) });
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Example</title>
        <nav>Scrape menu</nav><div id="files">file list</div>
        <article class="markdown-body"><h1>Tool</h1><p>${'intro '.repeat(40)}</p>
        <p><a href="#scrape">Scrape</a></p><div style="height:1100px"></div>
        <h2>Scrape</h2><p>${'Example output '.repeat(40)}</p>
        <h2 style="display:none">Hidden</h2><div style="height:1000px"></div></article>` });
    });
    await t.test('HTTP error body does not count as a successful recording', async () => {
      const used = await openWithFallback(page, 'https://github.com/bad', 'https://github.com/example');
      assert.equal(used, 'https://github.com/example');
    });
    await t.test('all targets failing propagates an error', async () => {
      await assert.rejects(openWithFallback(page, 'https://github.com/bad', 'https://github.com/bad'), /HTTP 404/);
    });
    await page.goto('https://github.com/example');
    await preparePage(page, { title: '<Tool>', metric_badge: '오늘 스타 +1' });
    await t.test('file list removed; no editorial overlays; readable README layout', async () => {
      assert.equal(await page.locator('#files').count(), 0);
      assert.equal(await page.locator('#recorder-header,#recorder-section').count(), 0);
      assert.equal(await page.locator('article').evaluate(el => getComputedStyle(el).fontSize), '24px');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    });
    await t.test('actual heading wins over table of contents and menus', async () => {
      const focus = await findFocus(page, 'Scrape');
      assert.equal(focus.text, 'Scrape');
      assert.ok(focus.y > 1000);
      assert.equal(await page.locator('[data-recorder-focus]').count(), 0);
    });
    await t.test('missing and hidden keywords do not match', async () => {
      assert.equal(await findFocus(page, 'Not present'), null);
      assert.equal(await findFocus(page, 'Hidden'), null);
    });
  } finally { await browser.close(); }
});

test('generic blog article records loaded media and ignores logos without adding cards', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage(mobileContextOptions());
    await page.route('https://example.com/**', route => route.request().resourceType() === 'image'
      ? route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="teal"/></svg>' })
      : route.fulfill({ contentType: 'text/html', body: `<html><body><nav>Navigation</nav><article><h1>Article</h1>
        <p>${'Actual content '.repeat(30)}</p><img src="/logo.svg"><img data-src="/result.svg" width="800" height="600" alt="Result">
        <h2>Results</h2><p>${'Output '.repeat(50)}</p></article></body></html>` }));
    await page.goto('https://example.com/post');
    await preparePage(page);
    const media = await discoverMedia(page, [{ url: 'https://example.com/result.svg', role: 'article_media' }]);
    assert.equal(media.length, 1); assert.equal(media[0].preferred, true);
    const focused = await focusMedia(page, media[0]); assert.match(focused.media_url, /result.svg/);
    assert.equal(await page.locator('#recorder-header,#recorder-section').count(), 0);
    assert.equal(await page.locator('nav').count(), 0);
  } finally { await browser.close(); }
});

test('all sites use mobile viewport, touch and mobile user agent with responsive layout', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage(mobileContextOptions());
    await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1">
      <style>.desktop {display:block} .mobile {display:none}
      @media(max-width:640px) {.desktop {display:none} .mobile {display:block}}</style>
      <article><h1>Mobile test</h1><div class="desktop">Desktop sidebar</div><div class="mobile">Mobile content</div>
      <p>${'Readable article text '.repeat(30)}</p><pre>${'long_command_'.repeat(40)}</pre></article>`);
    await preparePage(page);
    assert.equal(await page.evaluate(() => innerWidth), 540);
    assert.equal(await page.evaluate(() => innerHeight), 960);
    assert.match(await page.evaluate(() => navigator.userAgent), /Mobile/);
    assert.ok(await page.evaluate(() => navigator.maxTouchPoints > 0));
    assert.equal(await page.locator('.desktop').isVisible(), false);
    assert.equal(await page.locator('.mobile').isVisible(), true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await page.locator('#recorder-header,#recorder-section').count(), 0);
  } finally { await browser.close(); }
});
