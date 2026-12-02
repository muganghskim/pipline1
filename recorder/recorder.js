import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { chromium, devices } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'assets', 'videos');
const DURATION = 30;
const MOBILE_VIEWPORT = { width: 540, height: 960 };
const OUTPUT_SIZE = { width: 1080, height: 1920 };

export function mobileContextOptions(videoDir) {
  return {
    ...devices['Pixel 7'],
    viewport: { ...MOBILE_VIEWPORT }, screen: { ...MOBILE_VIEWPORT },
    deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    colorScheme: 'light', reducedMotion: 'reduce',
    // Match the CSS viewport to avoid Playwright padding a small image with gray.
    ...(videoDir ? { recordVideo: { dir: videoDir, size: { ...MOBILE_VIEWPORT } } } : {}),
  };
}
const BLOCKED_DOMAINS = ['googletagmanager.com', 'google-analytics.com', 'doubleclick.net', 'hotjar.com', 'segment.io'];

export async function resolveInput(explicit) {
  if (explicit) return path.resolve(explicit);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date());
  const dir = path.join(ROOT, 'data');
  const files = (await fs.readdir(dir)).filter(f => /^test_\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
  const file = files.includes(`test_${today}.json`) ? `test_${today}.json` : files[0];
  if (!file) throw new Error(`No test_YYYY-MM-DD.json in ${dir}`);
  return path.join(dir, file);
}

export async function attachCandidateMetadata(payload) {
  const file = path.join(ROOT, 'collector', 'yt-tech-auto', 'data', `candidates_${payload.selected_date}.json`);
  let candidates;
  try { candidates = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code === 'ENOENT') return payload; throw error; }
  const key = value => {
    try {
      const u = new URL(value); u.hash = '';
      for (const k of [...u.searchParams.keys()]) if (/^utm_|^(gclid|fbclid)$/i.test(k)) u.searchParams.delete(k);
      return u.href.replace(/\/$/, '');
    } catch { return value; }
  };
  const index = new Map(candidates.map(item => [key(item.url), item]));
  payload.items = payload.items.map(item => {
    const candidate = index.get(key(item.url));
    return candidate ? { ...candidate, ...item } : item;
  });
  return payload;
}

export function run(command, args, { timeoutMs = 15000, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stderr = '';
    let timedOut = false, progressBuffer = '';
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
    // Drain stdout even when progress is unused, so a full pipe cannot stall FFmpeg.
    child.stdout.on('data', chunk => {
      progressBuffer += chunk;
      const lines = progressBuffer.split(/\r?\n/);
      progressBuffer = lines.pop();
      for (const line of lines) {
        const m = line.match(/^out_time_us=(\d+)$/);
        if (m) onProgress?.(Number(m[1]) / 1000000);
      }
    });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`Process timed out after ${timeoutMs / 1000}s: ${path.basename(command)}`));
      else resolve({ code, stderr });
    });
  });
}

export async function findFFmpeg() {
  const candidates = [process.env.FFMPEG_PATH, 'ffmpeg'];
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || '', 'ms-playwright')
    : path.join(os.homedir(), '.cache', 'ms-playwright'));
  for (const name of await fs.readdir(cache).catch(() => [])) {
    if (name.startsWith('ffmpeg-')) candidates.push(path.join(cache, name, process.platform === 'win32' ? 'ffmpeg-win64.exe' : 'ffmpeg-linux'));
  }
  for (const candidate of candidates.filter(Boolean)) {
    if ((await run(candidate, ['-version']).catch(() => ({ code: 1 }))).code === 0) return candidate;
  }
  throw new Error('FFmpeg is required to remove loading frames. Set FFMPEG_PATH or install Playwright FFmpeg.');
}

export async function openWithFallback(page, primary, fallback, log = () => {}) {
  const errors = [];
  for (const url of [...new Set([primary, fallback].filter(Boolean))]) {
    try {
      log(`Opening ${url} (timeout 30s)`);
      if (!/^https?:\/\//i.test(url)) throw new Error('Only HTTP(S) URLs are supported');
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (!response || !response.ok()) throw new Error(`HTTP ${response?.status() ?? 'no response'}`);
      await page.locator('body').waitFor();
      if (new URL(page.url()).hostname === 'github.com') {
        await page.locator('article.markdown-body').first().waitFor({ timeout: 15000 });
      }
      const text = await page.locator('body').innerText();
      if (text.trim().length < 80 || /^(Access denied|Just a moment|Page not found)/i.test(await page.title())) {
        throw new Error('Empty page or access challenge');
      }
      return page.url();
    } catch (error) {
      log(`Navigation failed: ${error.message.split('\n')[0]}`);
      errors.push(`${url}: ${error.message}`);
    }
  }
  throw new Error(errors.join('\n') || 'No target URL');
}

export async function preparePage(page) {
  // Record source content only. Titles, captions and cards belong to Remotion.
  await page.evaluate(() => {
    let viewport = document.querySelector('meta[name="viewport"]');
    if (!viewport) { viewport = document.createElement('meta'); viewport.name = 'viewport'; document.head.append(viewport); }
    viewport.content = 'width=device-width, initial-scale=1';
    const roots = [...document.querySelectorAll('article.markdown-body,article,main,[role="main"],.post-content,.entry-content')];
    roots.sort((a, b) => b.innerText.length - a.innerText.length);
    const root = document.querySelector('article.markdown-body') || roots[0];
    if (root) {
      document.body.replaceChildren(root);
      root.id = 'recorder-content';
      root.classList.add('recorder-content');
      root.querySelectorAll('nav,aside,form,button,[role="navigation"],script,noscript').forEach(el => el.remove());
    }
    document.documentElement.setAttribute('data-color-mode', 'light');
    document.documentElement.setAttribute('data-light-theme', 'light');
    document.body.className = '';
  });
  await page.addStyleTag({ content: `
    html { scroll-behavior:auto !important; -webkit-text-size-adjust:100% !important; text-size-adjust:100% !important; }
    body { margin:0 !important; background:#fff !important; color:#1f2328 !important; font-family:Arial,'Malgun Gothic',sans-serif !important; }
    #recorder-content { display:block !important; box-sizing:border-box !important; width:100% !important; max-width:none !important;
      margin:0 !important; padding:32px 24px 60px !important; font-size:24px !important; line-height:1.6 !important; overflow-wrap:anywhere !important; }
    #recorder-content * { min-width:0 !important; max-width:100% !important; box-sizing:border-box; }
    #recorder-content h1 { font-size:34px !important; } #recorder-content h2 { font-size:30px !important; }
    #recorder-content h3 { font-size:26px !important; }
    #recorder-content pre { font-size:18px !important; white-space:pre-wrap !important; overflow-wrap:anywhere; }
    #recorder-content p, #recorder-content li { font-size:inherit !important; line-height:inherit !important; }
    #recorder-content img, #recorder-content video { max-width:100% !important; height:auto; object-fit:contain; }
    #recorder-content table { display:block !important; max-width:100%; overflow:auto; }
    #recorder-content a:has(img[src*="shields.io"]), #recorder-content a:has(img[src*="badge"]) { display:none; }
    [data-recorder-media] { display:block !important; width:100% !important; max-height:800px !important;
      height:auto !important; object-fit:contain !important; margin:20px auto !important; }
  ` });
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    document.querySelectorAll('img').forEach(img => {
      img.loading = 'eager';
      if (img.dataset.src && (!img.getAttribute('src') || img.src.startsWith('data:'))) img.src = img.dataset.src;
    });
    document.querySelectorAll('video').forEach(video => { video.muted = true; video.loop = true; video.playsInline = true; });
  });
  await page.evaluate(() => Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 5000))]));
  await page.waitForFunction(() => [...document.images].filter(i => !/badge|shields\.io|avatar|logo/i.test(i.src)).slice(0, 12)
    .every(i => i.complete), null, { timeout: 5000 }).catch(() => {});
}

// Only media actually present and loaded on the source page is eligible for recording.
export async function discoverMedia(page, assets = []) {
  return page.evaluate(preferred => {
    const root = document.querySelector('#recorder-content') || document.querySelector('main') || document.body;
    const wanted = preferred.filter(m => m.role !== 'thumbnail').map(m => m.url);
    const found = [...root.querySelectorAll('img,video')].filter(el => {
      const src = el.currentSrc || el.src || el.querySelector('source')?.src || '';
      const rect = el.getBoundingClientRect();
      const width = el.naturalWidth || el.videoWidth || rect.width;
      const height = el.naturalHeight || el.videoHeight || rect.height;
      return rect.width > 0 && rect.height > 0 && width >= 300 && height >= 150 &&
        !/shields\.io|badge|avatar|favicon|logo|tracking|pixel/i.test(src) &&
        (el.tagName === 'VIDEO' || (el.complete && el.naturalWidth > 0));
    }).map((el, index) => {
      const src = el.currentSrc || el.src || el.querySelector('source')?.src || '';
      const id = `media-${index}`; el.setAttribute('data-recorder-id', id);
      return { id, url: src, type: el.tagName === 'VIDEO' ? 'video' : /\.gif(?:$|\?)/i.test(src) ? 'gif' : 'image',
        alt: el.alt || '', preferred: wanted.includes(src), order: index };
    });
    return found.sort((a, b) => Number(b.preferred) - Number(a.preferred) || a.order - b.order).slice(0, 6);
  }, assets);
}

export async function focusMedia(page, media) {
  return page.evaluate(async id => {
    const el = [...document.querySelectorAll('[data-recorder-id]')].find(e => e.getAttribute('data-recorder-id') === id);
    if (!el) return null;
    document.querySelectorAll('[data-recorder-media]').forEach(e => e.removeAttribute('data-recorder-media'));
    el.setAttribute('data-recorder-media', '');
    if (el.tagName === 'VIDEO') {
      el.muted = true; el.loop = true;
      await Promise.race([el.play().catch(() => {}), new Promise(resolve => setTimeout(resolve, 2000))]);
    }
    const rect = el.getBoundingClientRect();
    return { y: Math.max(0, Math.min(document.documentElement.scrollHeight - innerHeight,
      scrollY + rect.top - Math.max(40, (innerHeight - rect.height) / 2))), text: el.alt || '', media_url: el.currentSrc || el.src };
  }, media.id);
}

export async function findFocus(page, keyword) {
  return page.evaluate(needle => {
    document.querySelectorAll('[data-recorder-focus]').forEach(e => e.removeAttribute('data-recorder-focus'));
    const root = document.querySelector('#recorder-content') || document.querySelector('main') || document.body;
    const candidates = [...root.querySelectorAll('h1,h2,h3,h4,p,li,pre')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !el.closest('nav,header,#recorder-header,#recorder-section') &&
        el.textContent.trim().toLowerCase().includes(needle.toLowerCase());
    });
    // Prefer real headings over a matching table of contents or broad parent container.
    candidates.sort((a, b) => Number(!/^H[1-4]$/.test(a.tagName)) - Number(!/^H[1-4]$/.test(b.tagName)) ||
      a.textContent.length - b.textContent.length);
    const match = candidates[0];
    if (!match) return null;
    // Keep source pixels free of editorial highlights and overlays.
    const max = Math.max(0, document.documentElement.scrollHeight - innerHeight);
    const top = 50;
    return { y: Math.min(max, Math.max(0, scrollY + match.getBoundingClientRect().top - top)), text: match.textContent.trim().slice(0, 160) };
  }, keyword);
}

async function scrollTo(page, y) {
  await page.evaluate(target => new Promise(resolve => {
    const start = scrollY, time = performance.now(), duration = 700;
    function frame(now) {
      const t = Math.min(1, (now - time) / duration);
      window.scrollTo(0, start + (target - start) * (1 - Math.pow(1 - t, 3)));
      if (t < 1) requestAnimationFrame(frame); else resolve();
    }
    requestAnimationFrame(frame);
  }), y);
}

export async function recordItem(browser, item, index, ffmpeg, outputDir = OUT_DIR) {
  const jobStarted = performance.now();
  const log = message => console.log(`  [+${((performance.now() - jobStarted) / 1000).toFixed(1)}s] ${message}`);
  const slug = String(item.title || `item_${index + 1}`).replace(/[^a-zA-Z0-9_-]+/g, '_').toLowerCase().slice(0, 100);
  const tag = `${item.selected_date}_rank${item.rank || index + 1}_${slug}`;
  await fs.mkdir(outputDir, { recursive: true });
  const work = await fs.mkdtemp(path.join(outputDir, '.recording-'));
  let context, video, usedUrl = '';
  const scenes = [], warnings = [];
  try {
    log('Starting mobile browser (540x960 CSS viewport, touch enabled)');
    context = await browser.newContext(mobileContextOptions(work));
    // Apply viewport rules before page readiness checks, including on fallback URLs.
    await context.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        let meta = document.querySelector('meta[name="viewport"]');
        if (!meta) { meta = document.createElement('meta'); meta.name = 'viewport'; document.head.append(meta); }
        meta.content = 'width=device-width, initial-scale=1';
      });
    });
    context.setDefaultTimeout(15000);
    await context.route('**/*', route => {
      const host = new URL(route.request().url()).hostname;
      return BLOCKED_DOMAINS.some(d => host === d || host.endsWith(`.${d}`)) ? route.abort() : route.continue();
    });
    const page = await context.newPage(); video = page.video();
    const vp = item.visual_plan || {};
    usedUrl = await openWithFallback(page, item.article_url || vp.target_url || item.url || item.demo_url, vp.fallback_url || item.url, log);
    log('Preparing source article, fonts and media');
    await preparePage(page);
    const keywords = Array.isArray(vp.focus_keywords) ? vp.focus_keywords.filter(k => typeof k === 'string' && k.trim()).slice(0, 3) : [];
    const media = await discoverMedia(page, item.media_assets || []);
    const headingKeywords = keywords.length ? keywords : (item.headings || []).slice(1, 4);
    const shots = [];
    if (media.length) shots.push({ type: 'media', media: media[0] });
    else shots.push({ type: 'intro' });
    // Four scenes: mix source text and loaded media, avoiding one long README scroll.
    for (let k = 0; shots.length < 4 && k < 3; k++) {
      if (k === 1 && media.length > 1) shots.push({ type: 'media', media: media[1] });
      else if (headingKeywords[k]) shots.push({ type: 'heading', keyword: headingKeywords[k] });
      else if (media[k + 1]) shots.push({ type: 'media', media: media[k + 1] });
      else shots.push({ type: 'scroll', ratio: (k + 1) * 0.7 });
    }
    const first = shots[0].media ? await focusMedia(page, shots[0].media) : null;
    if (first) await page.evaluate(y => window.scrollTo(0, y), first.y);
    await page.waitForTimeout(200);
    const started = performance.now();
    log(`Recording ${DURATION}s (${media.length} usable media assets)`);
    const until = async seconds => { const ms = started + seconds * 1000 - performance.now(); if (ms > 0) await page.waitForTimeout(ms); };
    scenes.push({ start: 0, type: shots[0].type, media_url: first?.media_url || '', scroll_y: first?.y || 0 });
    await page.screenshot({ path: path.join(work, 'scene-0.png') });
    await until(5);
    const count = shots.length - 1;
    for (let k = 0; k < count; k++) {
      const shot = shots[k + 1];
      const focus = shot.type === 'media' ? await focusMedia(page, shot.media)
        : shot.type === 'heading' ? await findFocus(page, shot.keyword) : null;
      let y = focus?.y;
      if (y === undefined) {
        if (shot.keyword) warnings.push(`Keyword missing: ${shot.keyword}`);
        y = await page.evaluate(ratio => Math.max(0, Math.min(document.documentElement.scrollHeight - innerHeight, innerHeight * ratio)), shot.ratio || (k + 1) * 0.7);
      }
      await scrollTo(page, y);
      log(`Scene ${k + 1}/${count}: ${shot.keyword || shot.type}`);
      scenes.push({ start: Number(((performance.now() - started) / 1000).toFixed(2)), type: shot.type,
        keyword: shot.keyword || '', matched_text: focus?.text || '', media_url: focus?.media_url || '', scroll_y: y });
      await page.screenshot({ path: path.join(work, `scene-${k + 1}.png`) });
      await until(5 + (k + 1) * 25 / count);
    }
    await until(DURATION);
    log('Recording finished; finalizing source video');
    await context.close(); context = null;
    const raw = await video.path();
    const probe = await run(ffmpeg, ['-hide_banner', '-i', raw]);
    const m = probe.stderr.match(/Duration: (\d+):(\d+):([\d.]+)/);
    if (!m) throw new Error('Cannot read video duration');
    const total = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    if (total < DURATION) throw new Error(`Incomplete video: ${total}s`);
    const rendered = path.join(work, 'final.webm');
    log('Encoding VP9 in realtime mode (timeout 180s)');
    let lastProgress = -Infinity;
    const result = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', String(total - DURATION), '-i', raw,
      '-t', String(DURATION), '-vf', `scale=${OUTPUT_SIZE.width}:${OUTPUT_SIZE.height}`, '-an', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '6',
      '-row-mt', '1', '-b:v', '2500k', '-threads', '4', '-progress', 'pipe:1', '-nostats', '-y', rendered], {
      timeoutMs: 180000,
      onProgress: seconds => {
        if (performance.now() - lastProgress >= 3000 || seconds >= DURATION - 0.1) {
          lastProgress = performance.now();
          log(`Encoding ${Math.min(100, Math.round(seconds / DURATION * 100))}% (${seconds.toFixed(1)}/${DURATION}s)`);
        }
      },
    });
    if (result.code !== 0) throw new Error(`Video trim failed: ${result.stderr}`);
    if ((await fs.stat(rendered)).size < 1000) throw new Error('Empty rendered video');
    const final = path.join(outputDir, `${tag}.webm`);
    // Preserve the previous render before replacing a successfully verified asset.
    if (await fs.stat(final).catch(() => null)) {
      const backups = path.join(outputDir, 'previous'); await fs.mkdir(backups, { recursive: true });
      await fs.copyFile(final, path.join(backups, `${tag}_${Date.now()}.webm`));
    }
    await fs.copyFile(rendered, final);
    for (let k = 0; k <= count; k++) await fs.copyFile(path.join(work, `scene-${k}.png`), path.join(outputDir, `${tag}_scene${k}.png`));
    // Remove only files created in this unique work directory, without recursive deletion.
    for (const name of await fs.readdir(work)) await fs.unlink(path.join(work, name));
    await fs.rmdir(work);
    log(`Saved: ${final}`);
    return { status: 'ok', used_url: usedUrl, video_path: final, error: '', duration_seconds: DURATION,
      width: OUTPUT_SIZE.width, height: OUTPUT_SIZE.height, viewport: { ...MOBILE_VIEWPORT }, device_mode: 'mobile',
      scenes, warnings, recording_notes: vp.recording_notes || '',
      plan_mode: 'article_media_scenes', media_count: media.length };
  } catch (error) {
    return { status: 'error', used_url: usedUrl, video_path: '', error: error.message, warnings, debug_directory: work };
  } finally { if (context) await context.close(); }
}

export async function main() {
  const input = await resolveInput(process.argv[2]);
  const payload = JSON.parse((await fs.readFile(input, 'utf8')).replace(/^\uFEFF/, ''));
  if (!Array.isArray(payload.items) || !/^\d{4}-\d{2}-\d{2}$/.test(payload.selected_date)) throw new Error('Invalid input schema');
  await attachCandidateMetadata(payload);
  await fs.mkdir(OUT_DIR, { recursive: true });
  const ffmpeg = await findFFmpeg();
  const browser = await chromium.launch({ headless: true });
  let failures = 0;
  try {
    for (let i = 0; i < payload.items.length; i++) {
      const item = payload.items[i];
      console.log(`[${i + 1}/${payload.items.length}] Recording: ${item.title}`);
      const result = await recordItem(browser, { ...item, selected_date: payload.selected_date }, i, ffmpeg);
      if (result.status === 'ok') {
        item.recording_asset = result;
        delete item.last_recording_attempt;
      } else {
        failures++;
        // A failed rerun must not erase the reference to a usable previous video.
        item.last_recording_attempt = result;
        if (!item.recording_asset || item.recording_asset.status !== 'ok') item.recording_asset = result;
      }
      console.log(JSON.stringify(result));
      // Checkpoint each completed item; do not lose previous results on a later failure.
      const temp = `${input}.tmp`;
      await fs.writeFile(temp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      await fs.rename(temp, input);
    }
  } finally { await browser.close(); }
  if (failures) throw new Error(`${failures} recordings failed. See recording_asset.error.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
