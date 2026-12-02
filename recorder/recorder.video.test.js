import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';
import { recordItem, findFFmpeg } from './recorder.js';

test('30-second article/media video excludes loading and contains no editorial cards', { timeout: 180000 }, async () => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'recorder-video-test-'));
  const browser = await chromium.launch();
  const ffmpeg = await findFFmpeg();
  // Real Chromium, recording and encoder; only network responses are a local fixture.
  const harness = { newContext: async options => {
    const context = await browser.newContext(options);
    const route = context.route.bind(context);
    context.route = async (pattern, handler) => route(pattern, async request => {
      if (request.request().resourceType() === 'image') return request.fulfill({ contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="700"><rect width="1000" height="700" fill="#146c94"/><text x="80" y="350" fill="white" font-size="64">LOCAL MEDIA TEST</text></svg>' });
      if (!request.request().isNavigationRequest()) return handler(request);
      await new Promise(resolve => setTimeout(resolve, 1500));
      return request.fulfill({ contentType: 'text/html', body: `<!doctype html>
        <title>Local recorder test</title><nav>file list</nav><article class="markdown-body">
        <h1>Local recording test</h1><p>Layout test fixture. This is not a product demo.</p>
        <img src="/demo.svg" alt="Local media fixture">
        <h2>Overview</h2><p>Readable content</p><div style="height:1200px"></div>
        <h2>Usage</h2><pre>example --test</pre><img src="/other.svg" alt="Second fixture"><div style="height:1200px"></div>
        <h2>Output</h2><p>Example output</p><div style="height:1600px"></div></article>` });
    });
    return context;
  } };
  try {
    const result = await recordItem(harness, { title: 'LOCAL TEST', selected_date: '2000-01-01',
      metric_badge: 'Local regression fixture', visual_plan: { target_url: 'https://github.com/local-test',
        focus_keywords: ['Overview', 'Usage', 'Output'] } }, 0, ffmpeg, output);
    assert.equal(result.status, 'ok', result.error);
    assert.equal(result.scenes.length, 4);
    assert.equal(result.warnings.length, 0);
    assert.equal(result.plan_mode, 'article_media_scenes');
    assert.equal(result.media_count, 2);
    assert.equal(result.device_mode, 'mobile');
    assert.deepEqual(result.viewport, { width: 540, height: 960 });
    assert.equal(result.scenes[0].type, 'media');
    assert.equal(result.scenes[2].type, 'media');
    const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', result.video_path], { encoding: 'utf8', windowsHide: true });
    assert.match(probe.stderr, /Duration: 00:00:30\.0/);
    assert.match(probe.stderr, /1080x1920/);
    const frame = path.join(output, 'first-frame.png');
    const extract = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', result.video_path,
      '-vf', 'scale=540:960', '-frames:v', '1', '-y', frame], { encoding: 'utf8', windowsHide: true });
    assert.equal(extract.status, 0, extract.stderr);
    console.log(`Review first frame and scene screenshots: ${output}`);
  } finally { await browser.close(); }
});
