// thumbd test suite — node:test (no framework needed)
// Run: node --test tests/thumbd.test.js
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const sharp = require('sharp');

// Set env BEFORE require (constants are read at module load)
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbd-test-'));
const ROOT = path.join(TMP, 'media');
const CACHE = path.join(TMP, 'cache');
fs.mkdirSync(ROOT, { recursive: true });

process.env.THUMBD_CACHE = CACHE;
process.env.THUMBD_TOKEN = 'testtoken123';
process.env.THUMBD_PORT = '0'; // ephemeral
process.env.THUMBD_MAX_JOBS = '2'; // deterministic lock/stats assertions regardless of host CPU count

const thumbd = require('../server.js');
thumbd.setRoots([ROOT]); // tests run on a temp dir; production root is always /data

let server;
let baseUrl;
let testImage;   // test image path inside the root
let testVideo;   // test video path inside the root
let testAvi;     // test AVI video path inside the root (HLS transcoding)
let shortVideo;  // SHORT video (2s) — regression: mix/preview used to seek past the end → 500
let rotatedVideo; // video with a 90° display matrix (phone-style portrait recording)

before(async () => {
  // Generate a test image (sharp) — small red PNG
  const sharp = require('sharp');
  testImage = path.join(ROOT, 'test.png');
  await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 30, b: 30 } } })
    .png().toFile(testImage);

  // Generate a test video — 12s color bars, H.264 (software decode, runs everywhere)
  testVideo = path.join(ROOT, 'test.mp4');
  await new Promise((resolve, reject) => {
    const { execFile } = require('node:child_process');
    execFile('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=s=64x48:d=12:r=10',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      '-t', '12', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      testVideo,
    ], { timeout: 90000 }, (err) => err ? reject(err) : resolve());
  });

  // Generate a test AVI video — 12s color bars, MPEG-4 + PCM (built-in codecs)
  testAvi = path.join(ROOT, 'test.avi');
  await new Promise((resolve, reject) => {
    const { execFile } = require('node:child_process');
    execFile('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=s=64x48:d=12:r=10',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      '-t', '12', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le',
      testAvi,
    ], { timeout: 90000 }, (err) => err ? reject(err) : resolve());
  });

  // Short video (2s) — shorter than the default preview window (t=1 + d=3 = 4s).
  // Regression (2026-08-15): mix/preview used to seek past the video end → ffmpeg
  // finds no frame at ts >= duration → HTTP 500. Must clamp to the video end.
  shortVideo = path.join(ROOT, 'short.mp4');
  await new Promise((resolve, reject) => {
    const { execFile } = require('node:child_process');
    execFile('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=s=64x48:d=2:r=10',
      '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      shortVideo,
    ], { timeout: 90000 }, (err) => err ? reject(err) : resolve());
  });

  // Video with a 90° display matrix: stored landscape, displayed portrait —
  // exactly what phones produce. `-display_rotation` needs ffmpeg >= 6; older
  // builds ignore/refuse it, so the fixture falls back to a plain copy (the
  // /dimensions test then asserts the unrotated case).
  const { execFile } = require('node:child_process');
  rotatedVideo = path.join(ROOT, 'rotated.mp4');
  await new Promise((resolve) => {
    execFile('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-display_rotation', '90', '-i', testVideo, '-t', '2', '-c', 'copy',
      rotatedVideo,
    ], { timeout: 90000 }, (err) => {
      if (!err) return resolve();
      execFile('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error', '-i', testVideo, '-t', '2',
        '-c', 'copy', rotatedVideo,
      ], { timeout: 90000 }, () => resolve());
    });
  });

  // Start the server (port 0 = ephemeral)
  await new Promise((resolve) => {
    server = http.createServer(thumbd.handle);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(() => {
  thumbd.stopAllHlsSessions();
  if (server) server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function get(p, headers = {}) {
  return new Promise((resolve) => {
    http.get(baseUrl + p, { headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', (e) => resolve({ status: 0, error: e.message, body: Buffer.alloc(0) }));
  });
}

function post(p, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request(baseUrl + p, { method: 'POST', headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message, body: Buffer.alloc(0) }));
    req.end();
  });
}

// ffprobe rotation read — decides whether the rotated fixture really carries a
// display matrix (ffmpeg < 6 cannot write one, then the test asserts the
// unrotated case instead of failing).
function probeRotation(file) {
  return new Promise((resolve) => {
    const { execFile } = require('node:child_process');
    execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream_side_data=rotation', '-of', 'json', file],
      { timeout: 15000 }, (err, stdout) => {
        if (err) return resolve(0);
        try {
          const d = JSON.parse(stdout);
          const sd = (d.streams && d.streams[0] && d.streams[0].side_data_list) || [];
          const r = sd.length ? parseFloat(sd[0].rotation) : 0;
          resolve(Number.isFinite(r) ? ((Math.round(r) % 360) + 360) % 360 : 0);
        } catch { resolve(0); }
      });
  });
}

// ---------- Unit: pickDecoder ----------
test('withJobLock: serializes concurrent jobs (max 2 parallel)', async () => {
  const { withJobLock } = thumbd;
  let running = 0, maxRunning = 0, done = 0;
  const job = () => withJobLock(async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise(r => setTimeout(r, 30));
    running--;
    done++;
  });
  await Promise.all([job(), job(), job(), job(), job()]);
  assert.equal(done, 5);
  assert.ok(maxRunning <= 2, `expected max 2 parallel, got ${maxRunning}`);
});

test('pickDecoder: HEVC gets the drm hwaccel (stateless V4L2, Pi 5)', () => {
  // hevc_v4l2m2m (stateful mem2mem) fails on the rpi-hevc-dec; the stateless
  // path uses `-hwaccel drm` (requires the rpt ffmpeg build in the container).
  assert.equal(thumbd.pickDecoder('hevc', true), 'drm');
  assert.equal(thumbd.pickDecoder('h265', true), 'drm');
});

test('pickDecoder: H.264/others software only (Pi 5 has no HW H.264)', () => {
  assert.equal(thumbd.pickDecoder('h264', true), null);
  assert.equal(thumbd.pickDecoder('vp9', true), null);
});

test('pickDecoder: without v4l2 devices always null', () => {
  assert.equal(thumbd.pickDecoder('hevc', false), null);
  assert.equal(thumbd.pickDecoder('hevc', null), null);
});

// ---------- Unit: resolveAllowed ----------
test('resolveAllowed: path inside root is allowed', async () => {
  const r = await thumbd.resolveAllowed(testImage);
  assert.equal(r, testImage);
});

test('resolveAllowed: ..-traversal is rejected', async () => {
  const r = await thumbd.resolveAllowed(path.join(ROOT, '..', '..', 'etc', 'passwd'));
  assert.equal(r, null);
});

test('resolveAllowed: path outside the root is rejected', async () => {
  const r = await thumbd.resolveAllowed('/etc/passwd');
  assert.equal(r, null);
});

test('resolveAllowed: non-existent file -> null', async () => {
  const r = await thumbd.resolveAllowed(path.join(ROOT, 'doesnotexist.png'));
  assert.equal(r, null);
});

// ---------- Integration: health + auth ----------
test('GET /health -> 200 without token', async () => {
  const r = await get('/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.toString(), 'ok');
});

test('GET /thumb without token -> 401', async () => {
  const r = await get('/thumb?path=test.png&w=100&h=100');
  assert.equal(r.status, 401);
});

test('GET /thumb with wrong token -> 401', async () => {
  const r = await get('/thumb?path=test.png&w=100&h=100', { 'X-Thumb-Token': 'wrong' });
  assert.equal(r.status, 401);
});

// ---------- Integration: path security ----------
test('GET /thumb with path outside root -> 403', async () => {
  const r = await get(`/thumb?path=${encodeURIComponent('/etc/passwd')}&w=100&h=100`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 403);
});

test('GET /thumb with ..-traversal -> 403', async () => {
  const r = await get(`/thumb?path=${encodeURIComponent('../../etc/passwd')}&w=100&h=100`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 403);
});

test('GET /thumb without path -> 400', async () => {
  const r = await get('/thumb?w=100&h=100', { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 400);
});

// ---------- Integration: image thumbnail ----------
test('GET /thumb image -> 200 WebP, generated', async () => {
  const r = await get(`/thumb?path=${encodeURIComponent('test.png')}&w=100&h=100`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'image/webp');
  assert.match(r.headers['x-thumb-source'], /generated|cache/);
  // WebP magic: RIFF....WEBP
  assert.equal(r.body.subarray(0, 4).toString(), 'RIFF');
  assert.equal(r.body.subarray(8, 12).toString(), 'WEBP');
});

test('GET /thumb image second call -> cache', async () => {
  const p = `/thumb?path=${encodeURIComponent('test.png')}&w=100&h=100`;
  await get(p, { 'X-Thumb-Token': 'testtoken123' });
  const r = await get(p, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-thumb-source'], 'cache');
});

test('GET /thumb image keeps source aspect ratio (contain, no crop)', async () => {
  // test.png is 64x48 (4:3). Requesting 32x32 must NOT crop to 32x32,
  // it must scale proportionally to 32x24 (like the legacy thumbnailer).
  const r = await get(`/thumb?path=${encodeURIComponent('test.png')}&w=32&h=32`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200);
  const meta = await sharp(r.body).metadata();
  assert.equal(meta.width, 32);
  assert.equal(meta.height, 24);
});

test('GET /thumb image does not enlarge small sources', async () => {
  // 64x48 source, requesting 200x200: withoutEnlargement keeps it at 64x48.
  const r = await get(`/thumb?path=${encodeURIComponent('test.png')}&w=200&h=200`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200);
  const meta = await sharp(r.body).metadata();
  assert.equal(meta.width, 64);
  assert.equal(meta.height, 48);
});

test('GET /thumb image fit=cover fills the box (crop)', async () => {
  // 64x48 (4:3) source, fit=cover with 32x32 box → exactly 32x32 (cropped).
  const r = await get(`/thumb?path=${encodeURIComponent('test.png')}&w=32&h=32&fit=cover`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200);
  const meta = await sharp(r.body).metadata();
  assert.equal(meta.width, 32);
  assert.equal(meta.height, 32);
});

test('GET /thumb BMP -> 200 WebP via ffmpeg fallback', async () => {
  // sharp/libvips in this image is built WITHOUT bmp support ("Input file
  // contains unsupported image format") — the BMP fallback decodes via ffmpeg
  // (which has a BMP decoder). Regression for the 2026-08-16 xplorer error
  // "thumb failed ... r_20260816_23.19.03_70%.bmp".
  const bmpPath = path.join(ROOT, 'test.bmp');
  await new Promise((resolve, reject) => {
    const { execFile } = require('node:child_process');
    execFile('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=red:s=64x48',
      '-frames:v', '1',
      bmpPath,
    ], { timeout: 30000 }, (err) => err ? reject(err) : resolve());
  });
  const r = await get(`/thumb?path=${encodeURIComponent('test.bmp')}&w=100&h=100`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'image/webp');
  assert.equal(r.body.subarray(0, 4).toString(), 'RIFF');
  assert.equal(r.body.subarray(8, 12).toString(), 'WEBP');
  const meta = await sharp(r.body).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 100);  // 64x48 upscaled? No — withoutEnlargement applies in sharp only;
  // the ffmpeg path scales to fit the box (contain): 100x100 box, 64x48 source → 100x75.
  assert.equal(meta.height, 75);
});

test('GET /thumb contain and cover use separate cache entries', async () => {
  const p = (fit) => `/thumb?path=${encodeURIComponent('test.png')}&w=40&h=40${fit ? '&fit=' + fit : ''}`;
  const r1 = await get(p(''), { 'X-Thumb-Token': 'testtoken123' });      // contain (default)
  const r2 = await get(p('cover'), { 'X-Thumb-Token': 'testtoken123' }); // cover
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r1.headers['x-thumb-source'], 'generated');
  assert.equal(r2.headers['x-thumb-source'], 'generated');
  const m1 = await sharp(r1.body).metadata();
  const m2 = await sharp(r2.body).metadata();
  assert.notDeepEqual([m1.width, m1.height], [m2.width, m2.height]);
  // cache hits must stay separate too
  const r3 = await get(p('cover'), { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r3.headers['x-thumb-source'], 'cache');
});

test('GET /thumb nocache=1 skips cache read but still writes', async () => {
  const p = `/thumb?path=${encodeURIComponent('test.png')}&w=50&h=50`;
  // prime the cache
  const r1 = await get(p, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r1.headers['x-thumb-source'], 'generated');
  // normal second call -> cache hit
  const r2 = await get(p, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r2.headers['x-thumb-source'], 'cache');
  // nocache -> regenerated, even though cache entry exists
  const r3 = await get(p + '&nocache=1', { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r3.status, 200);
  assert.equal(r3.headers['x-thumb-source'], 'generated');
  // cache entry was refreshed, so the next normal call is a cache hit again
  const r4 = await get(p, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r4.headers['x-thumb-source'], 'cache');
});

// ---------- Integration: video thumbnail ----------
test('GET /duration video -> JSON with duration', async () => {
  const r = await get(`/duration?path=${encodeURIComponent('test.mp4')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  assert.match(r.headers['content-type'], /application\/json/);
  const body = JSON.parse(r.body.toString());
  assert.ok(Math.abs(body.duration - 12) < 1, `expected ~12s, got ${body.duration}`);
  // second call served from cache
  const r2 = await get(`/duration?path=${encodeURIComponent('test.mp4')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r2.status, 200);
  assert.equal(JSON.parse(r2.body.toString()).duration, body.duration);
});

test('GET /duration short video -> 200', async () => {
  const r = await get(`/duration?path=${encodeURIComponent('short.mp4')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  const body = JSON.parse(r.body.toString());
  assert.ok(Math.abs(body.duration - 2) < 0.5, `expected ~2s, got ${body.duration}`);
});

test('GET /duration missing path -> 400, outside root -> 403', async () => {
  const r1 = await get('/duration', { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r1.status, 400);
  const r2 = await get(`/duration?path=${encodeURIComponent('/etc/passwd')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r2.status, 403);
});

// ---------- Integration: /dimensions (media-wall tile shape) ----------
test('GET /dimensions video -> JSON with display width/height', async () => {
  const r = await get(`/dimensions?path=${encodeURIComponent('test.mp4')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  assert.match(r.headers['content-type'], /application\/json/);
  const body = JSON.parse(r.body.toString());
  assert.equal(body.width, 64);          // fixture is 64x48 landscape
  assert.equal(body.height, 48);
  assert.equal(body.rotation, 0);
  // second call served from cache
  const r2 = await get(`/dimensions?path=${encodeURIComponent('test.mp4')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r2.status, 200);
  assert.deepEqual(JSON.parse(r2.body.toString()), body);
});

test('GET /dimensions rotated video -> display dimensions (portrait)', async () => {
  // Stored landscape + 90° display matrix = displayed portrait. ffprobe reports
  // the raw sensor size, so the endpoint must swap the axes — otherwise the
  // media wall would give a phone portrait video a wide landscape tile.
  const rotation = await probeRotation(rotatedVideo);
  const r = await get(`/dimensions?path=${encodeURIComponent('rotated.mp4')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  const body = JSON.parse(r.body.toString());
  if (rotation === 0) {
    // Old ffmpeg (< 6) cannot write the fixture matrix → unrotated case.
    assert.equal(body.rotation, 0);
    assert.equal(body.width, 64);
    assert.equal(body.height, 48);
    return;
  }
  assert.equal(body.rotation, 90);
  assert.equal(body.width, 48, 'display width must be the swapped (portrait) width');
  assert.equal(body.height, 64, 'display height must be the swapped (portrait) height');
});

test('GET /dimensions missing path -> 400, outside root -> 403', async () => {
  const r1 = await get('/dimensions', { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r1.status, 400);
  const r2 = await get(`/dimensions?path=${encodeURIComponent('/etc/passwd')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r2.status, 403);
});

test('GET /thumb video (H.264) -> 200 WebP', async () => {
  const r = await get(`/thumb?path=${encodeURIComponent('test.mp4')}&w=100&h=100&t=0`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  assert.equal(r.headers['content-type'], 'image/webp');
  assert.equal(r.body.subarray(0, 4).toString(), 'RIFF');
});

test('GET /thumb video mode=preview -> animated WebP', async () => {
  const r = await get(`/thumb?path=${encodeURIComponent('test.mp4')}&w=100&h=100&mode=preview&t=0&d=2&fps=5`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  assert.equal(r.headers['content-type'], 'image/webp');
  assert.equal(r.body.subarray(0, 4).toString(), 'RIFF');
  // animated webp: VP8X chunk present (animation flag) or multiple frames
  const meta = await sharp(r.body).metadata();
  assert.ok(meta.pages > 1, `expected animated webp (pages>1), got pages=${meta.pages}`);
});

test('GET /thumb video mode=slideshow count=3 -> animated WebP', async () => {
  const r = await get(`/thumb?path=${encodeURIComponent('test.mp4')}&w=100&h=100&mode=slideshow&count=3`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  assert.equal(r.headers['content-type'], 'image/webp');
  const meta = await sharp(r.body).metadata();
  assert.ok(meta.pages > 1, `expected animated webp, got pages=${meta.pages}`);
});

test('GET /thumb video mode=slideshow interval=4 -> animated WebP', async () => {
  const r = await get(`/thumb?path=${encodeURIComponent('test.mp4')}&w=100&h=100&mode=slideshow&interval=4`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  assert.equal(r.headers['content-type'], 'image/webp');
  const meta = await sharp(r.body).metadata();
  assert.ok(meta.pages > 1, `expected animated webp, got pages=${meta.pages}`);
});

test('GET /thumb video mode=mix -> animated WebP (preview + slideshow)', async () => {
  // 12s video, defaults t=1 d=3 fps=10 count=3:
  // preview = 30 frames (1s..4s at 10fps), slideshow = 3 frames over the rest (4s..12s)
  const r = await get(`/thumb?path=${encodeURIComponent('test.mp4')}&w=100&h=100&mode=mix`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  assert.equal(r.headers['content-type'], 'image/webp');
  const meta = await sharp(r.body).metadata();
  assert.ok(meta.pages > 1, `expected animated webp, got pages=${meta.pages}`);
  // 30 preview + 3 slideshow = 33 frames (allow ffmpeg rounding ±2)
  assert.ok(meta.pages >= 31 && meta.pages <= 35, `expected ~33 frames, got pages=${meta.pages}`);
});

test('GET /thumb video mode=mix custom params -> animated WebP', async () => {
  // custom: preview t=0 d=2 fps=5 (10 frames), slideshow count=2 over the rest
  const r = await get(`/thumb?path=${encodeURIComponent('test.mp4')}&w=100&h=100&mode=mix&t=0&d=2&fps=5&count=2`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  const meta = await sharp(r.body).metadata();
  assert.ok(meta.pages >= 11 && meta.pages <= 13, `expected ~12 frames, got pages=${meta.pages}`);
});

test('GET /thumb SHORT video (2s) mode=mix -> 200 (clamped preview window)', async () => {
  // Regression 2026-08-15: videos shorter than the default preview window (t=1+d=3=4s)
  // used to fail with 500 — ffmpeg seeks past the last frame (ts >= duration).
  // The preview window must be clamped to the video end; slideshow falls back to
  // a single frame at the middle when the preview already covers the whole video.
  const r = await get(`/thumb?path=${encodeURIComponent('short.mp4')}&w=100&h=100&mode=mix`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  assert.equal(r.headers['content-type'], 'image/webp');
  const meta = await sharp(r.body).metadata();
  assert.ok(meta.pages >= 2, `expected animated webp, got pages=${meta.pages}`);
});

test('GET /thumb SHORT video (2s) mode=preview -> 200 (clamped preview window)', async () => {
  const r = await get(`/thumb?path=${encodeURIComponent('short.mp4')}&w=100&h=100&mode=preview&t=1&d=3&fps=10`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  assert.equal(r.headers['content-type'], 'image/webp');
  const meta = await sharp(r.body).metadata();
  assert.ok(meta.pages >= 2, `expected animated webp, got pages=${meta.pages}`);
});

test('GET /thumb SHORT video (2s) mode=slideshow count=3 -> 200', async () => {
  const r = await get(`/thumb?path=${encodeURIComponent('short.mp4')}&w=100&h=100&mode=slideshow&count=3`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  assert.equal(r.headers['content-type'], 'image/webp');
  const meta = await sharp(r.body).metadata();
  assert.ok(meta.pages >= 2, `expected animated webp, got pages=${meta.pages}`);
});

test('mix animation frame delays are correct (webp ANMF chunks)', async () => {
  // Regression for ffmpeg-8 webp muxer bug (mixed/short delays corrupted).
  // mix t=0 d=1 fps=4 count=1: preview = 4 frames @250ms, slideshow = 1 frame @1000ms
  const r = await get(`/thumb?path=${encodeURIComponent('test.mp4')}&w=100&h=100&mode=mix&t=0&d=1&fps=4&count=1`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  const delays = parseWebpDelays(r.body);
  assert.equal(delays.length, 5, `expected 5 frames, got ${delays.length}: ${delays}`);
  assert.deepEqual(delays, [250, 250, 250, 250, 1000], `unexpected delays: ${delays}`);
});

// Parse the per-frame durations (ms) out of an animated WebP (ANMF chunks)
function parseWebpDelays(buf) {
  if (buf.toString('latin1', 0, 4) !== 'RIFF') return [];
  const out = [];
  let i = 12;
  while (i + 8 <= buf.length) {
    const tag = buf.toString('latin1', i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    if (tag === 'ANMF') {
      // payload: x(3) y(3) w(3) h(3) duration(3 LE) flags(1)
      out.push(buf.readUIntLE(i + 8 + 12, 3));
    }
    i += 8 + size + (size % 2);
  }
  return out;
}

test('GET /thumb video modes have separate cache entries', async () => {
  const p = (extra) => `/thumb?path=${encodeURIComponent('test.mp4')}&w=60&h=60${extra}`;
  const r1 = await get(p(''), { 'X-Thumb-Token': 'testtoken123' });                                  // still
  const r2 = await get(p('&mode=preview&t=0&d=1&fps=2'), { 'X-Thumb-Token': 'testtoken123' });       // preview
  const r3 = await get(p('&mode=slideshow&count=2'), { 'X-Thumb-Token': 'testtoken123' });          // slideshow
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);
  // all three should be generated (different cache keys)
  assert.equal(r1.headers['x-thumb-source'], 'generated');
  assert.equal(r2.headers['x-thumb-source'], 'generated');
  assert.equal(r3.headers['x-thumb-source'], 'generated');
});

// ---------- Integration: unsupported ----------
test('GET /thumb with text file -> 415', async () => {
  fs.writeFileSync(path.join(ROOT, 'test.txt'), 'hello');
  const r = await get(`/thumb?path=${encodeURIComponent('test.txt')}&w=100&h=100`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 415);
});

// ---------- Integration: POST rejected ----------
test('POST /thumb -> 405 (GET only)', async () => {
  const r = await post('/thumb?path=test.png&w=100&h=100', { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 405);
});

// ---------- Unit & Integration: logging & concurrency metrics ----------
test('parseLogLevel maps all levels and defaults to info', () => {
  assert.equal(thumbd.parseLogLevel(''), 3);
  assert.equal(thumbd.parseLogLevel(undefined), 3);
  assert.equal(thumbd.parseLogLevel('unknown'), 3);
  assert.equal(thumbd.parseLogLevel('off'), 0);
  assert.equal(thumbd.parseLogLevel('0'), 0);
  assert.equal(thumbd.parseLogLevel('error'), 1);
  assert.equal(thumbd.parseLogLevel('1'), 1);
  assert.equal(thumbd.parseLogLevel('warn'), 2);
  assert.equal(thumbd.parseLogLevel('warning'), 2);
  assert.equal(thumbd.parseLogLevel('2'), 2);
  assert.equal(thumbd.parseLogLevel('info'), 3);
  assert.equal(thumbd.parseLogLevel('3'), 3);
  assert.equal(thumbd.parseLogLevel('debug'), 4);
  assert.equal(thumbd.parseLogLevel('all'), 4);
  assert.equal(thumbd.parseLogLevel('4'), 4);
});

test('withJobLock tracks peakJobs, peakQueue, maxWaitMs and invokes hooks', async () => {
  thumbd.resetStats();
  let queuedCalls = 0;
  let startedCalls = 0;
  const hooks = {
    onQueued: () => { queuedCalls++; },
    onStart: () => { startedCalls++; },
  };
  const job = () => thumbd.withJobLock(async () => {
    await new Promise(r => setTimeout(r, 25));
  }, hooks);
  await Promise.all([job(), job(), job(), job(), job()]);
  const snap = thumbd.getStatsSnapshot();
  assert.equal(startedCalls, 5);
  assert.ok(queuedCalls >= 3, `expected at least 3 queued callbacks, got ${queuedCalls}`);
  assert.equal(snap.peakJobs, 2);
  assert.ok(snap.peakQueue >= 3, `expected peakQueue >= 3, got ${snap.peakQueue}`);
  assert.ok(snap.maxWaitMs >= 15, `expected maxWaitMs >= 15, got ${snap.maxWaitMs}`);
});

test('stats snapshot and formatStatsLine record thumb/probe hits and misses', async () => {
  thumbd.resetStats();
  const prevLevel = thumbd.getLogLevel();
  thumbd.setLogLevel('off');
  try {
    const imgPath = `/thumb?path=${encodeURIComponent('test.png')}&w=77&h=77`;
    const r1 = await get(imgPath, { 'X-Thumb-Token': 'testtoken123' });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers['x-thumb-source'], 'generated');

    const r2 = await get(imgPath, { 'X-Thumb-Token': 'testtoken123' });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers['x-thumb-source'], 'cache');

    // Use a separate file for probe miss + hit check
    const probeImg = path.join(ROOT, 'probe-stats.png');
    await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 10, g: 20, b: 30 } } })
      .png().toFile(probeImg);
    const dimUrl = `/dimensions?path=${encodeURIComponent('probe-stats.png')}`;
    const d1 = await get(dimUrl, { 'X-Thumb-Token': 'testtoken123' });
    assert.equal(d1.status, 200);
    const d2 = await get(dimUrl, { 'X-Thumb-Token': 'testtoken123' });
    assert.equal(d2.status, 200);

    const snap = thumbd.getStatsSnapshot();
    assert.equal(snap.reqs, 4);
    assert.equal(snap.thumbGenImg, 1);
    assert.equal(snap.thumbHit, 1);
    assert.equal(snap.probeMiss, 1);
    assert.equal(snap.probeHit, 1);
    assert.equal(snap.inFlight, 0);
    assert.ok(snap.peakInFlight >= 1);

    const line = thumbd.formatStatsLine(snap, 30);
    assert.match(line, /^stats window=30s reqs=4 thumb_hit=1 thumb_gen=1\(img=1,still=0,anim=0\) probe_hit=1 probe_miss=1/);
    assert.match(line, /peak_jobs=\d+\/2 peak_queue=\d+/);
  } finally {
    thumbd.setLogLevel(prevLevel);
  }
});

test('mapConcurrent bounds parallelism, preserves order, and propagates errors', async () => {
  const items = [10, 20, 30, 40, 50];
  let running = 0;
  let maxRunning = 0;
  const results = await thumbd.mapConcurrent(items, 2, async (val, idx) => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise(r => setTimeout(r, (items.length - idx) * 10));
    running--;
    return `${idx}:${val * 2}`;
  });
  assert.ok(maxRunning <= 2 && maxRunning >= 1, `expected concurrency in 1..2, got ${maxRunning}`);
  assert.deepEqual(results, ['0:20', '1:40', '2:60', '3:80', '4:100']);

  let startedAfterError = 0;
  await assert.rejects(
    () => thumbd.mapConcurrent([1, 2, 3, 4], 2, async (v) => {
      if (v === 1) throw new Error('boom');
      if (v >= 3) startedAfterError++;
      await new Promise(r => setTimeout(r, 20));
      return v;
    }),
    /boom/
  );
  assert.equal(startedAfterError, 0);
});

test('withImageLock bounds concurrent image jobs to MAX_IMG_JOBS and reports waitMs', async () => {
  thumbd.resetStats();
  let running = 0;
  let maxRunning = 0;
  const waits = [];
  const total = thumbd.MAX_IMG_JOBS + 3;
  const jobs = Array.from({ length: total }, () => thumbd.withImageLock(async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise(r => setTimeout(r, 25));
    running--;
  }, {
    onStart: ({ waitMs }) => { waits.push(waitMs); },
  }));
  await Promise.all(jobs);
  assert.ok(maxRunning <= thumbd.MAX_IMG_JOBS, `expected max ${thumbd.MAX_IMG_JOBS}, got ${maxRunning}`);
  assert.ok(maxRunning >= 1);
  assert.equal(waits.length, total);
  assert.ok(waits.some((w) => w >= 10), `expected queued jobs to report waitMs >= 10, got ${waits}`);
  assert.ok(thumbd.getStatsSnapshot().maxWaitMs >= 10);
});

test('GET /thumb EXIF-rotated JPEG keeps portrait dimensions for contain and cover', async () => {
  const rotPath = path.join(ROOT, 'exif-rot6.jpg');
  await sharp({ create: { width: 64, height: 32, channels: 3, background: { r: 20, g: 120, b: 200 } } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toFile(rotPath);

  const rContain = await get(`/thumb?path=${encodeURIComponent('exif-rot6.jpg')}&w=32&h=32`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(rContain.status, 200);
  const mContain = await sharp(rContain.body).metadata();
  assert.equal(mContain.width, 16);
  assert.equal(mContain.height, 32);

  const rCover = await get(`/thumb?path=${encodeURIComponent('exif-rot6.jpg')}&w=20&h=30&fit=cover`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(rCover.status, 200);
  const mCover = await sharp(rCover.body).metadata();
  assert.equal(mCover.width, 20);
  assert.equal(mCover.height, 30);
});

test('withJobLock rejects queued job immediately on AbortSignal without invoking callback', async () => {
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const activeHolders = [];
  for (let i = 0; i < thumbd.MAX_JOBS; i++) {
    activeHolders.push(thumbd.withJobLock(() => gate));
  }

  const ac = new AbortController();
  let invoked = false;
  const queued = thumbd.withJobLock(async () => {
    invoked = true;
    return 'ok';
  }, { signal: ac.signal });

  ac.abort();
  await assert.rejects(queued, (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  assert.equal(invoked, false);

  releaseGate();
  await Promise.all(activeHolders);
  assert.equal(invoked, false);
});

test('withImageLock rejects queued job immediately on AbortSignal without invoking callback', async () => {
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const activeHolders = [];
  for (let i = 0; i < thumbd.MAX_IMG_JOBS; i++) {
    activeHolders.push(thumbd.withImageLock(() => gate));
  }

  const ac = new AbortController();
  let invoked = false;
  const queued = thumbd.withImageLock(async () => {
    invoked = true;
    return 'ok';
  }, { signal: ac.signal });

  ac.abort();
  await assert.rejects(queued, (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  assert.equal(invoked, false);

  releaseGate();
  await Promise.all(activeHolders);
  assert.equal(invoked, false);
});

test('GET /probe returns unified dimensions + duration and shares cache with /dimensions and /duration', async () => {
  thumbd.resetStats();
  const r = await get(`/probe?path=${encodeURIComponent('test.mp4')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(r.status, 200, r.body.toString().slice(0, 200));
  const body = JSON.parse(r.body.toString());
  assert.equal(body.width, 64);
  assert.equal(body.height, 48);
  assert.equal(body.rotation, 0);
  assert.ok(Math.abs(body.duration - 12) < 1, `expected ~12s, got ${body.duration}`);

  thumbd.resetStats();
  const rDim = await get(`/dimensions?path=${encodeURIComponent('test.mp4')}`, { 'X-Thumb-Token': 'testtoken123' });
  const rDur = await get(`/duration?path=${encodeURIComponent('test.mp4')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(rDim.status, 200);
  assert.equal(rDur.status, 200);
  const snap = thumbd.getStatsSnapshot();
  assert.equal(snap.probeMiss, 0, `expected 0 probe misses after /probe warmed cache, got ${snap.probeMiss}`);
  assert.equal(snap.probeHit, 2);
});

test('runSingleFlight deduplicates concurrent callers and preserves shared work when one waiter aborts', async () => {
  const inflight = new Map();
  let calls = 0;
  const ac1 = new AbortController();
  const ac2 = new AbortController();

  const p1 = thumbd.runSingleFlight(inflight, 'k1', async (sig) => {
    calls++;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sig.aborted, false);
    return 'shared-result';
  }, ac1.signal);

  const p2 = thumbd.runSingleFlight(inflight, 'k1', async () => {
    calls++;
    return 'should-not-run';
  }, ac2.signal);

  ac1.abort();
  await assert.rejects(p1, (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  const res2 = await p2;
  assert.equal(res2, 'shared-result');
  assert.equal(calls, 1);
  assert.equal(inflight.size, 0);
});

test('withStillLock bounds concurrent still jobs to MAX_STILL_JOBS', async () => {
  let running = 0;
  let maxRunning = 0;
  const total = thumbd.MAX_STILL_JOBS + 3;
  const jobs = Array.from({ length: total }, () => thumbd.withStillLock(async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
  }));
  await Promise.all(jobs);
  assert.ok(maxRunning <= thumbd.MAX_STILL_JOBS, `expected max ${thumbd.MAX_STILL_JOBS}, got ${maxRunning}`);
  assert.ok(maxRunning >= 1);
});

test('parseWebpDimsSync reads dimensions from lossy (VP8) and lossless (VP8L) WebP buffers', async () => {
  const lossy = await sharp({ create: { width: 42, height: 24, channels: 3, background: { r: 10, g: 20, b: 30 } } })
    .webp({ quality: 80 })
    .toBuffer();
  assert.deepEqual(thumbd.parseWebpDimsSync(lossy), { width: 42, height: 24 });

  const lossless = await sharp({ create: { width: 31, height: 19, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } } })
    .webp({ lossless: true })
    .toBuffer();
  assert.deepEqual(thumbd.parseWebpDimsSync(lossless), { width: 31, height: 19 });
});

// ---------- Unit & Integration: on-demand VOD HLS ----------
test('computeHlsSegments and buildHlsVodPlaylist handle exact, padding, tail, short, and invalid durations', () => {
  assert.deepEqual(thumbd.computeHlsSegments(12, 4), [
    { idx: 0, dur: 4 },
    { idx: 1, dur: 4 },
    { idx: 2, dur: 4 },
  ]);
  const padded = thumbd.computeHlsSegments(12.08, 4);
  assert.equal(padded.length, 3);
  assert.ok(Math.abs(padded[2].dur - 4.08) < 1e-6);

  const tail = thumbd.computeHlsSegments(13.5, 4);
  assert.equal(tail.length, 4);
  assert.ok(Math.abs(tail[3].dur - 1.5) < 1e-6);

  assert.deepEqual(thumbd.computeHlsSegments(2, 4), [{ idx: 0, dur: 2 }]);
  assert.deepEqual(thumbd.computeHlsSegments(0, 4), []);
  assert.deepEqual(thumbd.computeHlsSegments(-5, 4), []);
  assert.equal(thumbd.buildHlsVodPlaylist(0, 4), null);
  assert.equal(thumbd.buildHlsVodPlaylist(NaN, 4), null);

  const m3u8 = thumbd.buildHlsVodPlaylist(12, 4);
  assert.match(m3u8, /^#EXTM3U\n/);
  assert.match(m3u8, /#EXT-X-PLAYLIST-TYPE:VOD/);
  assert.match(m3u8, /#EXT-X-INDEPENDENT-SEGMENTS/);
  assert.match(m3u8, /#EXT-X-TARGETDURATION:6/);
  assert.match(m3u8, /seg_00000\.ts\n/);
  assert.match(m3u8, /seg_00001\.ts\n/);
  assert.match(m3u8, /seg_00002\.ts\n/);
  assert.match(m3u8, /#EXT-X-ENDLIST\n$/);
});

test('buildHlsFfmpegArgs builds expected args for start=0 and seek with hwaccel', () => {
  const args0 = thumbd.buildHlsFfmpegArgs('/data/a.avi', '/cache/hls/k1', 0, 4, null);
  assert.equal(args0.includes('-ss'), false);
  assert.equal(args0.includes('-output_ts_offset'), false);
  assert.equal(args0.includes('-hwaccel'), false);
  assert.equal(args0[args0.indexOf('-fflags') + 1], '+genpts');
  assert.equal(args0[args0.indexOf('-preset') + 1], 'superfast');
  assert.equal(args0[args0.indexOf('-crf') + 1], '24');
  assert.equal(args0[args0.indexOf('-profile:v') + 1], 'main');
  assert.equal(args0[args0.indexOf('-maxrate') + 1], '3500k');
  assert.equal(args0[args0.indexOf('-bufsize') + 1], '7000k');
  assert.equal(args0[args0.indexOf('-flags') + 1], '+cgop');
  assert.equal(args0[args0.indexOf('-forced-idr') + 1], '1');
  assert.equal(args0[args0.indexOf('-af') + 1], 'aresample=async=1:min_hard_comp=0.100000:first_pts=0');
  const vf0 = args0[args0.indexOf('-vf') + 1];
  assert.match(vf0, /720/);
  assert.match(vf0, /flags=bilinear/);
  assert.equal(args0[args0.indexOf('-force_key_frames') + 1], 'expr:gte(t,4+n_forced*4)');
  assert.equal(args0[args0.indexOf('-hls_time') + 1], '3.9');
  assert.equal(args0[args0.indexOf('-max_muxing_queue_size') + 1], '1024');
  assert.equal(args0[args0.indexOf('-start_number') + 1], '0');

  const argsSeek = thumbd.buildHlsFfmpegArgs('/data/b.mkv', '/cache/hls/k2', 5, 4, 'drm');
  assert.equal(argsSeek[argsSeek.indexOf('-ss') + 1], '20');
  assert.equal(argsSeek[argsSeek.indexOf('-hwaccel') + 1], 'drm');
  assert.equal(argsSeek[argsSeek.indexOf('-output_ts_offset') + 1], '20');
  assert.equal(argsSeek[argsSeek.indexOf('-start_number') + 1], '5');
});

test('HLS endpoints enforce auth, root containment, media type, and HTTP methods', async () => {
  const rNoAuth = await get(`/hls/playlist.m3u8?path=${encodeURIComponent('test.avi')}`);
  assert.equal(rNoAuth.status, 401);

  const rOutside = await get(`/hls/playlist.m3u8?path=${encodeURIComponent('/etc/passwd')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(rOutside.status, 403);

  const rImg = await get(`/hls/playlist.m3u8?path=${encodeURIComponent('test.png')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(rImg.status, 415);

  const rStopGet = await get(`/hls/stop?path=${encodeURIComponent('test.avi')}`, { 'X-Thumb-Token': 'testtoken123' });
  assert.equal(rStopGet.status, 405);
});

test('HLS playlist, segment transcoding, cache hit, seek, validation, and stop for AVI', async () => {
  const auth = { 'X-Thumb-Token': 'testtoken123' };
  const rPl = await get(`/hls/playlist.m3u8?path=${encodeURIComponent('test.avi')}`, auth);
  assert.equal(rPl.status, 200, rPl.body.toString().slice(0, 200));
  assert.match(String(rPl.headers['content-type'] || ''), /application\/vnd\.apple\.mpegurl/);
  const m3u8 = rPl.body.toString('utf8');
  assert.match(m3u8, /#EXTM3U/);
  assert.match(m3u8, /#EXT-X-PLAYLIST-TYPE:VOD/);
  assert.match(m3u8, /seg_00000\.ts/);
  assert.match(m3u8, /seg_00001\.ts/);
  assert.match(m3u8, /seg_00002\.ts/);
  assert.match(m3u8, /#EXT-X-ENDLIST/);

  const rSeg0 = await get(`/hls/segment?path=${encodeURIComponent('test.avi')}&idx=0`, auth);
  assert.equal(rSeg0.status, 200, rSeg0.body.toString().slice(0, 200));
  assert.equal(rSeg0.headers['content-type'], 'video/mp2t');
  assert.ok(rSeg0.body.length > 0 && rSeg0.body[0] === 0x47, 'expected MPEG-TS sync byte 0x47');

  const rSeg0Cached = await get(`/hls/segment?path=${encodeURIComponent('test.avi')}&idx=0`, auth);
  assert.equal(rSeg0Cached.status, 200);
  assert.equal(rSeg0Cached.headers['x-hls-source'], 'cache');

  const rSeg2 = await get(`/hls/segment?path=${encodeURIComponent('test.avi')}&idx=2`, auth);
  assert.equal(rSeg2.status, 200, rSeg2.body.toString().slice(0, 200));
  assert.ok(rSeg2.body.length > 0 && rSeg2.body[0] === 0x47, 'expected MPEG-TS sync byte 0x47 for seek segment');

  const rOob = await get(`/hls/segment?path=${encodeURIComponent('test.avi')}&idx=999`, auth);
  assert.equal(rOob.status, 404);
  const rBadAbc = await get(`/hls/segment?path=${encodeURIComponent('test.avi')}&idx=abc`, auth);
  assert.equal(rBadAbc.status, 400);
  const rBadNeg = await get(`/hls/segment?path=${encodeURIComponent('test.avi')}&idx=-1`, auth);
  assert.equal(rBadNeg.status, 400);

  const rStop = await post(`/hls/stop?path=${encodeURIComponent('test.avi')}`, auth);
  assert.equal(rStop.status, 200);
  assert.deepEqual(JSON.parse(rStop.body.toString('utf8')), { ok: true });
});
