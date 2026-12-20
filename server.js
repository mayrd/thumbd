// thumbd — persistent thumbnail daemon (images: sharp/libvips, videos: ffmpeg with HW decode)
// Single-user, Docker, ARM64-optimized. No Express — only Node built-in http.
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

// ---------- Configuration (env) ----------
const PORT = parseInt(process.env.THUMBD_PORT || '8090', 10);
// The media root is ALWAYS /data — mount your folders there (docker-compose).
// No THUMBD_ROOTS env: keeps the whitelist simple and predictable.
let ROOTS = ['/data'];
const TOKEN = process.env.THUMBD_TOKEN || '';            // empty = no auth (internal only)
const CACHE_DIR = process.env.THUMBD_CACHE || '/cache';
const CACHE_MAX_AGE = 60 * 60 * 24 * 7;                  // 7 day disk cache
const MAX_SRC_MB = parseInt(process.env.THUMBD_MAX_SRC_MB || '4096', 10); // source file limit (TV episodes are often 1-2 GB)
const VIDEO_MAX_SEC = parseInt(process.env.THUMBD_VIDEO_MAX_SEC || '600', 10); // videos >10min: only first 10min
const FFMPEG = process.env.THUMBD_FFMPEG || 'ffmpeg';
const FFPROBE = process.env.THUMBD_FFPROBE || 'ffprobe';
const V4L2 = process.env.THUMBD_V4L2 || 'drm';            // HW accel: 'drm' = stateless V4L2 (Pi 5 HEVC); '' = off
const CPUS = Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
const WEBP_EFFORT = (() => {
  const raw = (process.env.THUMBD_WEBP_EFFORT ?? '').trim();
  if (raw === '') return 2;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? Math.max(0, Math.min(6, n)) : 2;
})();
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.tif', '.tiff', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mpg', '.mpeg', '.avi', '.flv', '.wmv', '.asf', '.mkv', '.webm', '.m4v', '.ts', '.3gp', '.qt', '.ogv']);
const HLS_DIR = path.join(CACHE_DIR, 'hls');
const HLS_SEG_DURATION = Math.max(2, Math.min(10, parseInt(process.env.THUMBD_HLS_SEG_SEC || '4', 10) || 4));
const HLS_TTL_MS = Math.max(30_000, (parseInt(process.env.THUMBD_HLS_TTL_SEC || '600', 10) || 600) * 1000);
const HLS_WORKER_IDLE_MS = Math.max(10_000, (parseInt(process.env.THUMBD_HLS_IDLE_SEC || '30', 10) || 30) * 1000);
const HLS_MAX_SESSIONS = Math.max(1, parseInt(process.env.THUMBD_HLS_MAX_SESSIONS || '2', 10) || 2);
const HLS_MAX_AHEAD_SEGMENTS = Math.max(4, parseInt(process.env.THUMBD_HLS_MAX_AHEAD || '20', 10) || 20);
const HLS_SEEK_THRESHOLD = 6;
const HLS_RESUME_AHEAD = Math.min(8, Math.max(2, Math.floor(HLS_MAX_AHEAD_SEGMENTS / 2)));
const HLS_SEGMENT_TIMEOUT_MS = 45_000;
const HLS_PRESET = (process.env.THUMBD_HLS_PRESET || 'superfast').trim() || 'superfast';
const HLS_CRF = (() => {
  const n = parseInt(process.env.THUMBD_HLS_CRF || '24', 10);
  return Number.isFinite(n) ? Math.max(15, Math.min(35, n)) : 24;
})();
const HLS_MAX_HEIGHT = (() => {
  const raw = (process.env.THUMBD_HLS_MAX_HEIGHT ?? '').trim().toLowerCase();
  if (raw === '') return 720;
  if (raw === '0' || raw === 'off' || raw === 'none') return 0;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return 720;
  if (n <= 0) return 0;
  return Math.max(240, Math.min(2160, n));
})();
const HLS_MAXRATE_KBPS = (() => {
  const raw = (process.env.THUMBD_HLS_MAXRATE ?? '').trim().toLowerCase();
  if (raw === '') return 3500;
  if (raw === '0' || raw === 'off' || raw === 'none') return 0;
  const m = raw.match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
  if (!m) return 3500;
  const val = parseFloat(m[1]);
  const kbps = m[2] === 'm' ? val * 1000 : val;
  if (!Number.isFinite(kbps) || kbps <= 0) return 3500;
  return Math.max(250, Math.min(25000, Math.round(kbps)));
})();

let sharpMod = null;
function getSharp() {
  if (!sharpMod) {
    sharpMod = require('sharp');
    // Disk cache in /cache already deduplicates thumbnails; disabling libvips'
    // in-memory op cache avoids cross-thread mutex contention and saves RAM.
    sharpMod.cache(false);
    // JPEG/PNG decode and WebP encode are single-threaded per image; 1 thread
    // per pipeline + parallel jobs avoids 4x4 thread thrashing on 4-core CPUs.
    const rawConc = (process.env.THUMBD_SHARP_CONCURRENCY ?? '').trim();
    if (rawConc !== '') {
      const n = parseInt(rawConc, 10);
      if (Number.isFinite(n) && n >= 0) sharpMod.concurrency(n);
    } else {
      sharpMod.concurrency(1);
    }
  }
  return sharpMod;
}

const LOG_LEVEL_MAP = {
  off: 0, '0': 0,
  error: 1, '1': 1,
  warn: 2, warning: 2, '2': 2,
  info: 3, '3': 3,
  debug: 4, all: 4, '4': 4,
};
const LOG_LEVEL_NAMES = ['off', 'error', 'warn', 'info', 'debug'];

function parseLogLevel(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '') return 3; // info
  return Object.prototype.hasOwnProperty.call(LOG_LEVEL_MAP, s) ? LOG_LEVEL_MAP[s] : 3;
}

function levelName(lvl) {
  return LOG_LEVEL_NAMES[lvl] || 'info';
}

let logLevel = parseLogLevel(process.env.THUMBD_LOG_LEVEL);
function setLogLevel(lvl) {
  if (typeof lvl === 'string') {
    logLevel = parseLogLevel(lvl);
  } else if (Number.isFinite(lvl)) {
    logLevel = Math.max(0, Math.min(4, Math.trunc(lvl)));
  }
  return logLevel;
}
function getLogLevel() { return logLevel; }

const STATS_INTERVAL_SEC = (() => {
  const raw = (process.env.THUMBD_STATS_INTERVAL_SEC ?? '').trim();
  if (raw === '') return 30;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 30;
})();

// ---------- Helpers ----------
function logAt(levelNum, tag, ...a) {
  if (logLevel >= levelNum) {
    console.log(new Date().toISOString(), tag, ...a);
  }
}
function logError(...a) { logAt(1, 'ERROR', ...a); }
function logWarn(...a) { logAt(2, 'WARN', ...a); }
function logInfo(...a) { logAt(3, 'INFO', ...a); }
function logDebug(...a) { logAt(4, 'DEBUG', ...a); }
function log(...a) { logInfo(...a); }

function safeVal(v) {
  return String(v ?? '-').replace(/[\r\n]+/g, ' ');
}

function makeAbortError() {
  const err = new Error('aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isAbortErr(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

// Is the path inside one of the roots? (symlink-safe via realpath)
let resolvedRootsCache = null;
const REALPATH_CACHE_TTL_MS = 60_000;
const REALPATH_CACHE_MAX = 4096;
const realPathCache = new Map();

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

async function getResolvedRoots() {
  if (!resolvedRootsCache) {
    const resolved = await Promise.all(ROOTS.map((root) => fsp.realpath(root).catch(() => null)));
    resolvedRootsCache = resolved.filter(Boolean);
  }
  return resolvedRootsCache;
}

async function resolveAllowed(absPath) {
  const now = Date.now();
  const cached = realPathCache.get(absPath);
  if (cached && cached.expiresAt > now) {
    realPathCache.delete(absPath);
    realPathCache.set(absPath, cached);
    return cached.real;
  }
  if (cached) realPathCache.delete(absPath);

  const real = await fsp.realpath(absPath).catch(() => null);
  if (!real) return null;
  const roots = await getResolvedRoots();
  for (const r of roots) {
    if (real === r || real.startsWith(r + path.sep)) {
      lruSet(realPathCache, absPath, { real, expiresAt: now + REALPATH_CACHE_TTL_MS }, REALPATH_CACHE_MAX);
      return real;
    }
  }
  return null;
}

// Single-flight deduplication: concurrent callers for the same key share one workFn(sharedSignal).
// Each caller still honors its own AbortSignal; the underlying work is only aborted if all waiters abort.
function runSingleFlight(map, key, workFn, signal = undefined) {
  if (signal && signal.aborted) return Promise.reject(makeAbortError());
  let entry = map.get(key);
  if (!entry) {
    const ac = new AbortController();
    entry = { ac, waiters: 0, promise: null };
    entry.promise = Promise.resolve()
      .then(() => workFn(ac.signal))
      .finally(() => {
        if (map.get(key) === entry) map.delete(key);
      });
    map.set(key, entry);
  }
  entry.waiters++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) entry.ac.abort();
      reject(makeAbortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (val) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(val);
      },
      (err) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(err);
      }
    );
  });
}

function cachePath(realPath, w, h, t, fit) {
  const key = crypto.createHash('sha1').update(`${realPath}|${w}|${h}|${t}|${fit}`).digest('hex');
  return path.join(CACHE_DIR, key.slice(0, 2), key + '.webp');
}

function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(body);
}

// ---------- Video: codec + duration + display dimensions + HW-decode check ----------
function probeVideo(realPath, signal) {
  // returns {codec, duration, width, height, rotation} or null.
  // width/height are the DISPLAY dimensions: ffprobe reports the raw sensor size,
  // while ffmpeg auto-rotates on playback. A 90/270 display matrix (phone
  // recordings are stored landscape) is therefore applied here — otherwise a
  // portrait video would be reported as landscape and the media wall would pick
  // the wrong tile shape.
  if (signal && signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(FFPROBE, ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries',
      'stream=codec_name,width,height:stream_side_data=rotation:format=duration',
      '-of', 'json', realPath], { timeout: 15000, ...(signal ? { signal } : {}) }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const d = JSON.parse(stdout);
        const s = (d.streams && d.streams[0]) || {};
        const codec = s.codec_name || null;
        const dur = d.format && d.format.duration ? parseFloat(d.format.duration) : null;
        let width = Number.isFinite(s.width) ? s.width : null;
        let height = Number.isFinite(s.height) ? s.height : null;
        let rotation = 0;
        const sd = Array.isArray(s.side_data_list) ? s.side_data_list : [];
        for (const e of sd) {
          const r = parseFloat(e.rotation);
          if (Number.isFinite(r)) { rotation = ((Math.round(r) % 360) + 360) % 360; break; }
        }
        if ((rotation === 90 || rotation === 270) && width && height) {
          const tmp = width; width = height; height = tmp;
        }
        resolve({ codec, duration: Number.isFinite(dur) ? dur : null,
                  width, height, rotation });
      } catch { resolve(null); }
    });
  });
}

// ---------- Image: display dimensions incl. EXIF orientation ----------
// sharp reads only the header (no full decode), so this is cheap even on slow
// mounts, and it reports orientation 1-8. Same rule as xplorer's local path:
// orientation 5-8 means rotated 90/270 -> swap the axes, so the tile shape
// matches what the browser shows. ffprobe is NOT usable for this: it does not
// report a JPEG's EXIF orientation and its process start is too slow for
// per-item calls.
function probeImageDimensions(realPath, signal) {
  if (signal && signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let sharp;
    try {
      sharp = getSharp();
    } catch {
      return resolve(null);            // no sharp -> caller falls back to its own path
    }
    sharp(realPath).metadata().then((m) => {
      if (!m || !m.width || !m.height) return resolve(null);
      const ori = Number(m.orientation) || 1;
      const swap = ori >= 5 && ori <= 8;
      resolve({
        width: swap ? m.height : m.width,
        height: swap ? m.width : m.height,
        rotation: swap ? 90 : 0,
      });
    }).catch(() => resolve(null));
  });
}

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp',
                           '.tif', '.tiff', '.avif', '.heic']);

// Unified probe cache (memory LRU + disk cache + single-flight) shared across
// /dimensions, /duration, /probe, and /thumb so each video is ffprobed at most once.
const PROBE_MEM_CACHE_MAX = 4096;
const videoProbeMemCache = new Map();
const imageDimsMemCache = new Map();
const probeInFlight = new Map();
const thumbInFlight = new Map();

function probeCacheFile(prefix, realPath) {
  const key = crypto.createHash('sha1').update(`${prefix}|${realPath}`).digest('hex');
  return path.join(CACHE_DIR, key.slice(0, 2), key + '.json');
}

async function getVideoProbeCached(realPath, signal = undefined) {
  if (signal && signal.aborted) throw makeAbortError();
  const mem = videoProbeMemCache.get(realPath);
  if (mem) {
    lruSet(videoProbeMemCache, realPath, mem, PROBE_MEM_CACHE_MAX);
    return { info: mem, cached: true };
  }
  const pFile = probeCacheFile('probe', realPath);
  try {
    const raw = await fsp.readFile(pFile, 'utf8');
    if (signal && signal.aborted) throw makeAbortError();
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      lruSet(videoProbeMemCache, realPath, parsed, PROBE_MEM_CACHE_MAX);
      return { info: parsed, cached: true };
    }
  } catch (err) {
    if (isAbortErr(err)) throw err;
  }

  const info = await runSingleFlight(probeInFlight, `video|${realPath}`, async (sharedSig) => {
    activeProbes++;
    bumpPeak('peakProbes', activeProbes);
    try {
      const res = await probeVideo(realPath, sharedSig);
      if (res && (res.duration !== null || (res.width && res.height))) {
        lruSet(videoProbeMemCache, realPath, res, PROBE_MEM_CACHE_MAX);
        await fsp.mkdir(path.dirname(pFile), { recursive: true }).catch(() => {});
        await fsp.writeFile(pFile, JSON.stringify(res)).catch(() => {});
      }
      return res;
    } finally {
      activeProbes = Math.max(0, activeProbes - 1);
    }
  }, signal);
  return { info, cached: false };
}

async function getImageDimsCached(realPath, signal = undefined) {
  if (signal && signal.aborted) throw makeAbortError();
  const mem = imageDimsMemCache.get(realPath);
  if (mem) {
    lruSet(imageDimsMemCache, realPath, mem, PROBE_MEM_CACHE_MAX);
    return { info: mem, cached: true };
  }
  const mFile = probeCacheFile('dimensions', realPath);
  try {
    const raw = await fsp.readFile(mFile, 'utf8');
    if (signal && signal.aborted) throw makeAbortError();
    const parsed = JSON.parse(raw);
    if (parsed && parsed.width && parsed.height) {
      lruSet(imageDimsMemCache, realPath, parsed, PROBE_MEM_CACHE_MAX);
      return { info: parsed, cached: true };
    }
  } catch (err) {
    if (isAbortErr(err)) throw err;
  }

  const info = await runSingleFlight(probeInFlight, `image|${realPath}`, async (sharedSig) => {
    activeProbes++;
    bumpPeak('peakProbes', activeProbes);
    try {
      const res = await probeImageDimensions(realPath, sharedSig);
      if (res && res.width && res.height) {
        lruSet(imageDimsMemCache, realPath, res, PROBE_MEM_CACHE_MAX);
        await fsp.mkdir(path.dirname(mFile), { recursive: true }).catch(() => {});
        await fsp.writeFile(mFile, JSON.stringify(res)).catch(() => {});
      }
      return res;
    } finally {
      activeProbes = Math.max(0, activeProbes - 1);
    }
  }, signal);
  return { info, cached: false };
}

// Videos -> ffprobe (display matrix), images -> sharp (EXIF orientation).
function probeMediaDimensions(realPath, signal) {
  return IMAGE_EXT.has(path.extname(realPath).toLowerCase())
    ? probeImageDimensions(realPath, signal)
    : probeVideo(realPath, signal);
}

function hasV4l2Decoder(decoder) {
  return new Promise((resolve) => {
    // HW decode needs real /dev/video* devices in the container (Pi 5: video19+)
    let hasDev = false;
    try {
      hasDev = fs.readdirSync('/dev').some(n => n.startsWith('video'));
    } catch { hasDev = false; }
    if (!hasDev) return resolve(false);
    // `drm` is a HWACCEL (checked via -hwaccels), not a codec in -decoders.
    // The Pi 5 stateless V4L2 HEVC path is reached with `-hwaccel drm` (rpt ffmpeg).
    const args = decoder === 'drm' ? ['-hide_banner', '-hwaccels'] : ['-hide_banner', '-decoders'];
    execFile(FFMPEG, args, { timeout: 10000 }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(stdout.includes(decoder));
    });
  });
}

let v4l2Promise = null;
function getV4l2Available() {
  if (!v4l2Promise) {
    v4l2Promise = hasV4l2Decoder(V4L2).catch(() => false);
  }
  return v4l2Promise;
}

// Pi 5: NO HW H.264 decoder (only HEVC via rpi-hevc-dec) — h264 stays software.
// HEVC HW decode uses the STATELESS V4L2 path (`-hwaccel drm`), NOT the mem2mem
// wrapper: `hevc_v4l2m2m` fails on the rpi-hevc-dec with "can't configure decoder:
// Invalid argument" (the rpi decoder is stateless, the wrapper is stateful m2m).
// Requires the Raspberry-Pi-OS ffmpeg (rpt build) in the container — bind it from
// the host (see compose: /usr/bin/ffmpeg → /custom-ffmpeg/bin/ffmpeg) or install
// the rpi packages; the stock Debian ffmpeg has no "V4L2 HEVC stateless" hwaccel.
function pickDecoder(codec, v4l2Available) {
  if (!v4l2Available || !codec) return null;
  if (codec === 'hevc' || codec === 'h265') return 'drm';   // -hwaccel drm (stateless)
  return null; // h264/mpeg/... => software
}

// ---------- Thumbnail generation ----------
async function makeImageThumb(realPath, w, h, outTmp, fit = 'contain', signal = undefined) {
  if (signal && signal.aborted) throw makeAbortError();
  const sharp = getSharp();
  const sharpFit = fit === 'cover' ? 'cover' : 'inside';  // cover = fill+crop, inside = contain (keep ratio)
  const vf = fit === 'cover'
    ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
    : `scale=${w}:${h}:force_original_aspect_ratio=decrease`;
  try {
    await sharp(realPath, { failOn: 'none', limitInputPixels: 100_000_000 })
      .resize(w, h, { fit: sharpFit, withoutEnlargement: true })
      .rotate()                       // after resize: keeps JPEG/WebP shrink-on-load enabled while auto-swapping w/h for 90/270 EXIF
      .webp({ quality: 80, effort: WEBP_EFFORT })
      .toFile(outTmp);
    return 'sharp';
  } catch (err) {
    // sharp/libvips is built WITHOUT bmp (and without ImageMagick) support —
    // BMP files fail with "Input file contains unsupported image format".
    // ffmpeg has a BMP decoder, so fall back to ffmpeg for image formats
    // sharp cannot read. The explicit -f webp is required (.tmp suffix).
    if (signal && signal.aborted) throw makeAbortError();
    const ext = path.extname(realPath).toLowerCase();
    if (ext !== '.bmp') throw err;
    await new Promise((resolve, reject) => {
      execFile(FFMPEG, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', realPath,
        '-frames:v', '1',
        '-vf', vf,
        '-q:v', '4',
        '-f', 'webp',
        outTmp,
      ], { timeout: 60000, ...(signal ? { signal } : {}) }, (e) => e ? reject(e) : resolve());
    });
    return 'ffmpeg-bmp';
  }
}

async function makeVideoThumb(realPath, w, h, t, outTmp, decoder, fit = 'contain', signal = undefined) {
  if (signal && signal.aborted) throw makeAbortError();
  const seek = Math.max(0, t);
  const decArgs = decoder ? ['-hwaccel', decoder] : [];   // null = software; 'drm' = stateless V4L2 (Pi 5 HEVC)
  // cover = scale up to fill + crop to exact box; contain = keep source ratio
  const vf = fit === 'cover'
    ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
    : `scale=${w}:${h}:force_original_aspect_ratio=decrease`;
  await new Promise((resolve, reject) => {
    execFile(FFMPEG, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-ss', String(seek),                 // input seeking (fast)
      ...decArgs,                          // HW decoder when suitable, otherwise software
      '-i', realPath,
      '-frames:v', '1',
      '-vf', vf,
      '-q:v', '4',
      '-f', 'webp',                        // explicit, since .tmp suffix breaks detection
      outTmp,
    ], { timeout: 60000, ...(signal ? { signal } : {}) }, (err) => err ? reject(err) : resolve());
  });
}

// Bounded async concurrency helper; preserves output order and lets active workers
// settle on error before rejecting so caller cleanup in `finally` is race-free.
async function mapConcurrent(items, limit, fn, signal = undefined) {
  if (!items.length) return [];
  if (signal && signal.aborted) throw makeAbortError();
  const cap = Math.max(1, Math.min(limit || 1, items.length));
  const results = new Array(items.length);
  let nextIdx = 0;
  let firstErr = null;
  const worker = async () => {
    while (!firstErr) {
      if (signal && signal.aborted) {
        firstErr = makeAbortError();
        break;
      }
      const idx = nextIdx++;
      if (idx >= items.length) break;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (err) {
        if (!firstErr) firstErr = err;
        break;
      }
    }
  };
  await Promise.all(Array.from({ length: cap }, worker));
  if (firstErr) throw firstErr;
  return results;
}

// Extract `nFrames` contiguous preview frames from `t` at `fps` in a single ffmpeg pass.
async function extractVideoPreviewFrames(realPath, t, w, h, fps, nFrames, outTmp, decoder, fit = 'contain', signal = undefined) {
  if (signal && signal.aborted) throw makeAbortError();
  const seek = Math.max(0, t);
  const singleFile = `${outTmp}.p0`;
  const extractFallbackFrame = async () => {
    try {
      await extractVideoFrame(realPath, seek, w, h, singleFile, decoder, fit, signal);
    } catch (err) {
      if (seek <= 0 || (signal && signal.aborted) || isAbortErr(err)) throw err;
      await extractVideoFrame(realPath, Math.max(0, seek - 0.5), w, h, singleFile, decoder, fit, signal);
    }
    return fsp.readFile(singleFile);
  };
  if (nFrames <= 1) {
    try {
      return [await extractFallbackFrame()];
    } finally {
      await fsp.unlink(singleFile).catch(() => {});
    }
  }

  const decArgs = decoder ? ['-hwaccel', decoder] : [];
  const scaleVf = fit === 'cover'
    ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
    : `scale=${w}:${h}:force_original_aspect_ratio=decrease`;
  const pattern = `${outTmp}.p%03d.webp`;
  const dir = path.dirname(outTmp);
  const prefix = `${path.basename(outTmp)}.p`;
  let createdFiles = [];
  try {
    await new Promise((resolve, reject) => {
      execFile(FFMPEG, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-ss', String(seek),
        ...decArgs,
        '-i', realPath,
        '-vf', `fps=${fps},${scaleVf}`,
        '-frames:v', String(nFrames),
        '-q:v', '4',
        '-c:v', 'libwebp',
        '-f', 'image2',
        pattern,
      ], { timeout: 60000, ...(signal ? { signal } : {}) }, (err) => err ? reject(err) : resolve());
    });
    if (signal && signal.aborted) throw makeAbortError();
    const bufs = [];
    for (let i = 1; i <= nFrames; i++) {
      const f = path.join(dir, `${prefix}${String(i).padStart(3, '0')}.webp`);
      try {
        const data = await fsp.readFile(f);
        createdFiles.push(f);
        bufs.push(data);
      } catch (readErr) {
        if (readErr && readErr.code === 'ENOENT') break;
        throw readErr;
      }
    }
    // Near-EOF edge case: fps filter can yield 0 frames if seek lands past the last PTS.
    if (bufs.length === 0) {
      bufs.push(await extractFallbackFrame());
    }
    return bufs;
  } finally {
    await fsp.unlink(singleFile).catch(() => {});
    for (const f of createdFiles) await fsp.unlink(f).catch(() => {});
  }
}

// Extract discrete timestamped frames in parallel (bounded per job across CPUS).
async function extractVideoFramesParallel(realPath, times, w, h, outTmp, tag, decoder, fit = 'contain', signal = undefined) {
  const concurrency = Math.max(1, Math.ceil(CPUS / Math.max(1, activeJobs)));
  try {
    return await mapConcurrent(times, concurrency, async (ts, i) => {
      const f = `${outTmp}.${tag}${i}`;
      await extractVideoFrame(realPath, ts, w, h, f, decoder, fit, signal);
      return fsp.readFile(f);
    }, signal);
  } finally {
    for (let i = 0; i < times.length; i++) {
      await fsp.unlink(`${outTmp}.${tag}${i}`).catch(() => {});
    }
  }
}

// Animated preview: `mode=preview` — animated WebP from `t` for `d` seconds at `fps`
// (matches the legacy AnimatedVideoThumbnail: -ss 1 -t 3 -vf fps=10 -loop 0).
// Frames are assembled in Node (buildAnimatedWebP) — ffmpeg's webp muxer (v8) uses
// delta-frames/partial ANMF chunks with merged delays, which is inconsistent.
async function makeVideoPreview(realPath, w, h, t, d, fps, outTmp, decoder, fit = 'contain', signal = undefined) {
  const nFrames = Math.max(1, Math.round(fps * d));
  const bufs = await extractVideoPreviewFrames(realPath, t, w, h, fps, nFrames, outTmp, decoder, fit, signal);
  if (signal && signal.aborted) throw makeAbortError();
  const anim = await buildAnimatedWebP(bufs, bufs.map(() => Math.round(1000 / fps)));
  await fsp.writeFile(outTmp, anim);
}

// Extract a single still frame to a file (helper for slideshow)
async function extractVideoFrame(realPath, ts, w, h, outFile, decoder, fit = 'contain', signal = undefined) {
  if (signal && signal.aborted) throw makeAbortError();
  const decArgs = decoder ? ['-hwaccel', decoder] : [];   // 'drm' = stateless V4L2 (Pi 5 HEVC)
  const vf = fit === 'cover'
    ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
    : `scale=${w}:${h}:force_original_aspect_ratio=decrease`;
  await new Promise((resolve, reject) => {
    execFile(FFMPEG, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-ss', String(Math.max(0, ts)),
      ...decArgs,
      '-i', realPath,
      '-frames:v', '1',
      '-vf', vf,
      '-q:v', '4',
      '-f', 'webp',
      outFile,
    ], { timeout: 60000, ...(signal ? { signal } : {}) }, (err) => err ? reject(err) : resolve());
  });
}

// Slideshow: `mode=slideshow` — animated WebP with N frames. Either `interval`
// (one frame every N seconds) or `count` (N frames evenly spaced over the video).
// Each frame is shown for 1 second.
async function makeVideoSlideshow(realPath, w, h, times, outTmp, decoder, fit = 'contain', signal = undefined) {
  const frames = await extractVideoFramesParallel(realPath, times, w, h, outTmp, 'f', decoder, fit, signal);
  if (signal && signal.aborted) throw makeAbortError();
  const anim = await buildAnimatedWebP(frames, frames.map(() => 1000));  // 1s per frame
  await fsp.writeFile(outTmp, anim);
}

// Mix: `mode=mix` — animated preview (t..t+d at fps) followed by a slideshow of the
// remaining video (count evenly spaced frames, or one frame every interval seconds).
// Preview frames are shown at 1/fps s each, slideshow frames for 1 s each.
async function makeVideoMix(realPath, w, h, t, d, fps, times, outTmp, decoder, fit = 'contain', signal = undefined) {
  const nPrev = Math.max(1, Math.round(fps * d));
  const prevBufs = await extractVideoPreviewFrames(realPath, t, w, h, fps, nPrev, outTmp, decoder, fit, signal);
  if (signal && signal.aborted) throw makeAbortError();
  const slideBufs = await extractVideoFramesParallel(realPath, times, w, h, outTmp, 's', decoder, fit, signal);
  if (signal && signal.aborted) throw makeAbortError();
  const frames = [
    ...prevBufs.map((buf) => ({ buf, dur: 1000 / fps })),
    ...slideBufs.map((buf) => ({ buf, dur: 1000 })),
  ];
  // Assemble the animated WebP in Node (ffmpeg 8's webp muxer corrupts mixed delays)
  const anim = await buildAnimatedWebP(frames.map(fr => fr.buf), frames.map(fr => fr.dur));
  await fsp.writeFile(outTmp, anim);
}

// Build an animated WebP from still frames (each a RIFF/WEBP file with a single
// VP8/VP8L image chunk). Deterministic, version-independent — ffmpeg's webp muxer
// corrupts mixed/short frame delays (observed with ffmpeg 8: 0ms / garbage delays).
// frames: array of Buffers (still webp files). delaysMs: per-frame duration.
async function buildAnimatedWebP(frames, delaysMs) {
  if (!frames.length) throw new Error('buildAnimatedWebP: no frames');
  // canvas size from the first frame's VP8/VP8L image header
  const dims = await getWebpDims(frames[0]);
  const W = dims.width, H = dims.height;

  // VP8X chunk (animation flag 0x02), 10 bytes payload
  const vp8x = Buffer.alloc(10);
  vp8x.writeUInt8(0x02, 0);                       // flags: animation
  vp8x.writeUIntLE(W - 1, 4, 3);                  // canvas width - 1
  vp8x.writeUIntLE(H - 1, 7, 3);                  // canvas height - 1

  // ANIM chunk: background color (4B) + loop count (2B, 0 = infinite)
  const anim = Buffer.alloc(6);
  anim.writeUInt32LE(0, 0);                       // background: black
  anim.writeUInt16LE(0, 4);                       // loop forever

  const chunks = [chunk('VP8X', vp8x), chunk('ANIM', anim)];
  for (let i = 0; i < frames.length; i++) {
    const img = stripWebpContainer(frames[i]);
    const anmf = Buffer.alloc(16 + img.length);
    anmf.writeUIntLE(0, 0, 3);                    // frame x
    anmf.writeUIntLE(0, 3, 3);                    // frame y
    anmf.writeUIntLE(W - 1, 6, 3);                // frame width - 1
    anmf.writeUIntLE(H - 1, 9, 3);                // frame height - 1
    anmf.writeUIntLE(Math.max(1, Math.round(delaysMs[i])), 12, 3); // duration ms
    anmf.writeUInt8(0, 15);                       // flags: no blending (dispose to bg)
    img.copy(anmf, 16);
    chunks.push(chunk('ANMF', anmf));
  }

  const body = Buffer.concat(chunks.map(c => c));
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'latin1');
  riff.writeUInt32LE(4 + body.length, 4);         // file size - 8
  riff.write('WEBP', 8, 'latin1');
  return Buffer.concat([riff, body]);
}

function chunk(tag, payload) {
  const b = Buffer.alloc(8 + payload.length);
  b.write(tag, 0, 'latin1');
  b.writeUInt32LE(payload.length, 4);
  payload.copy(b, 8);
  return b;
}

// Parse width/height synchronously from a WebP RIFF container (VP8X, VP8, or VP8L)
// to avoid an unnecessary sharp/libuv threadpool hop.
function parseWebpDimsSync(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 30) return null;
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') return null;
  let i = 12;
  while (i + 8 <= buf.length) {
    const tag = buf.toString('latin1', i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    const payload = i + 8;
    if (tag === 'VP8X' && payload + 10 <= buf.length) {
      const width = buf.readUIntLE(payload + 4, 3) + 1;
      const height = buf.readUIntLE(payload + 7, 3) + 1;
      if (width > 0 && height > 0) return { width, height };
    } else if (tag === 'VP8 ' && payload + 10 <= buf.length) {
      if (buf[payload + 3] === 0x9d && buf[payload + 4] === 0x01 && buf[payload + 5] === 0x2a) {
        const width = buf.readUInt16LE(payload + 6) & 0x3fff;
        const height = buf.readUInt16LE(payload + 8) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      }
    } else if (tag === 'VP8L' && payload + 5 <= buf.length && buf[payload] === 0x2f) {
      const bits = buf.readUInt32LE(payload + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    }
    i += 8 + size + (size % 2);
  }
  return null;
}

// Read width/height from a still WebP's VP8/VP8L image header
async function getWebpDims(buf) {
  const fast = parseWebpDimsSync(buf);
  if (fast) return fast;
  const sharp = getSharp();
  const m = await sharp(buf).metadata();
  return { width: m.width, height: m.height };
}

// Strip the RIFF/WEBP container, return the image chunk(s) (VP8 or VP8L) verbatim
function stripWebpContainer(buf) {
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') {
    throw new Error('stripWebpContainer: not a webp');
  }
  let i = 12;
  const parts = [];
  while (i + 8 <= buf.length) {
    const tag = buf.toString('latin1', i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    // skip VP8X (the stills are plain VP8/VP8L; VP8X would need frame-level handling)
    if (tag !== 'VP8X' && tag !== 'ALPH') {
      parts.push(buf.subarray(i, i + 8 + size));
    }
    i += 8 + size + (size % 2);
  }
  if (!parts.length) throw new Error('stripWebpContainer: no image chunk');
  return Buffer.concat(parts);
}

// ---------- Concurrency limiter & metrics ----------
// 20 parallel mode=mix requests would spawn 600+ ffmpeg processes on a Pi 5 and
// time everything out. Serialize video generation: MAX_JOBS ffmpeg jobs run in
// parallel, the rest wait in a FIFO queue. Images are cheap — they bypass it.
const DEFAULT_MAX_JOBS = Math.max(1, Math.min(8, CPUS));
const MAX_JOBS = Math.max(1, parseInt(process.env.THUMBD_MAX_JOBS || String(DEFAULT_MAX_JOBS), 10) || DEFAULT_MAX_JOBS);
const DEFAULT_MAX_STILL_JOBS = Math.max(2, Math.min(8, CPUS));
const MAX_STILL_JOBS = Math.max(1, parseInt(process.env.THUMBD_MAX_STILL_JOBS || String(DEFAULT_MAX_STILL_JOBS), 10) || DEFAULT_MAX_STILL_JOBS);
const DEFAULT_MAX_IMG_JOBS = Math.max(4, Math.min(16, CPUS * 2));
const MAX_IMG_JOBS = Math.max(1, parseInt(process.env.THUMBD_MAX_IMG_JOBS || String(DEFAULT_MAX_IMG_JOBS), 10) || DEFAULT_MAX_IMG_JOBS);
let activeJobs = 0;
const jobQueue = [];
let activeStillJobs = 0;
const stillQueue = [];
let activeImgJobs = 0;
const imgQueue = [];
let tmpSeq = 0;
let inFlight = 0;
let activeImages = 0;
let activeVideoStill = 0;
let activeProbes = 0;

function makeEmptyStats() {
  return {
    reqs: 0,
    thumbHit: 0,
    thumbGenImg: 0,
    thumbGenStill: 0,
    thumbGenAnim: 0,
    probeHit: 0,
    probeMiss: 0,
    errors: 0,
    aborted: 0,
    peakInFlight: 0,
    peakImg: 0,
    peakStill: 0,
    peakJobs: 0,
    peakQueue: 0,
    peakProbes: 0,
    genCount: 0,
    genTotalMs: 0,
    maxGenMs: 0,
    maxWaitMs: 0,
  };
}

let stats = makeEmptyStats();

function bumpPeak(key, val) {
  if (val > stats[key]) stats[key] = val;
}

function getStatsSnapshot() {
  return {
    ...stats,
    inFlight,
    activeImages,
    activeVideoStill,
    activeJobs,
    queueLen: jobQueue.length,
    activeProbes,
    maxJobs: MAX_JOBS,
  };
}

function resetStats() {
  const snap = getStatsSnapshot();
  stats = makeEmptyStats();
  // Seed peaks with currently active gauges so an ongoing request is reflected in the next window.
  stats.peakInFlight = inFlight;
  stats.peakImg = activeImages;
  stats.peakStill = activeVideoStill;
  stats.peakJobs = activeJobs;
  stats.peakQueue = jobQueue.length;
  stats.peakProbes = activeProbes;
  return snap;
}

function formatStatsLine(snap, windowSec) {
  const genTotal = snap.thumbGenImg + snap.thumbGenStill + snap.thumbGenAnim;
  const avgGenMs = snap.genCount > 0 ? Math.round(snap.genTotalMs / snap.genCount) : 0;
  const load1m = os.loadavg()[0].toFixed(2);
  const mem = process.memoryUsage();
  const rssMb = Math.round(mem.rss / (1024 * 1024));
  const heapMb = Math.round(mem.heapUsed / (1024 * 1024));
  return (
    `stats window=${windowSec}s reqs=${snap.reqs} thumb_hit=${snap.thumbHit} ` +
    `thumb_gen=${genTotal}(img=${snap.thumbGenImg},still=${snap.thumbGenStill},anim=${snap.thumbGenAnim}) ` +
    `probe_hit=${snap.probeHit} probe_miss=${snap.probeMiss} err=${snap.errors} aborted=${snap.aborted} ` +
    `peak_inflight=${snap.peakInFlight} peak_img=${snap.peakImg} peak_still=${snap.peakStill} ` +
    `peak_jobs=${snap.peakJobs}/${snap.maxJobs} peak_queue=${snap.peakQueue} peak_probes=${snap.peakProbes} ` +
    `avg_gen_ms=${avgGenMs} max_gen_ms=${snap.maxGenMs} max_wait_ms=${snap.maxWaitMs} ` +
    `load1m=${load1m} rss_mb=${rssMb} heap_mb=${heapMb}`
  );
}

function startStatsReporter(intervalSec) {
  if (!intervalSec || intervalSec <= 0) return null;
  const timer = setInterval(() => {
    const snap = resetStats();
    if (snap.reqs > 0 || snap.inFlight > 0 || snap.activeJobs > 0 || snap.queueLen > 0) {
      logInfo(formatStatsLine(snap, intervalSec));
    }
  }, intervalSec * 1000);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

function hasActiveHlsWorker() {
  for (const s of hlsSessions.values()) {
    if (s.starting || (s.worker && !s.worker.exited)) return true;
  }
  return false;
}

function hasUrgentHlsWorker() {
  for (const s of hlsSessions.values()) {
    if (s.starting) return true;
    if (s.worker && !s.worker.exited && (s.waiters.length > 0 || (s.worker.highestProducedIdx - s.lastRequestedIdx) < 4)) {
      return true;
    }
  }
  return false;
}

function effectiveMaxJobs() {
  if (hasUrgentHlsWorker()) return 0;
  if (hasActiveHlsWorker()) return Math.min(MAX_JOBS, 1);
  return MAX_JOBS;
}

function drainJobQueue() {
  while (activeJobs < effectiveMaxJobs() && jobQueue.length > 0) {
    const next = jobQueue.shift();
    if (next) next();
  }
}

function withJobLock(fn, hooks = null) {
  const signal = hooks && hooks.signal ? hooks.signal : null;
  if (signal && signal.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    const enqueuedAt = Date.now();
    let onAbort = null;
    const run = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
      if (signal && signal.aborted) {
        reject(makeAbortError());
        return;
      }
      activeJobs++;
      bumpPeak('peakJobs', activeJobs);
      const waitMs = Date.now() - enqueuedAt;
      if (waitMs > stats.maxWaitMs) stats.maxWaitMs = waitMs;
      if (hooks && typeof hooks.onStart === 'function') {
        hooks.onStart({ waitMs, activeJobs, queueLen: jobQueue.length, maxJobs: MAX_JOBS });
      }
      fn().then(
        (v) => { activeJobs--; drainJobQueue(); resolve(v); },
        (e) => { activeJobs--; drainJobQueue(); reject(e); }
      );
    };
    if (activeJobs < effectiveMaxJobs()) {
      run();
    } else {
      if (signal) {
        onAbort = () => {
          const idx = jobQueue.indexOf(run);
          if (idx !== -1) jobQueue.splice(idx, 1);
          reject(makeAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      jobQueue.push(run);
      bumpPeak('peakQueue', jobQueue.length);
      if (hooks && typeof hooks.onQueued === 'function') {
        hooks.onQueued({ queueLen: jobQueue.length, activeJobs, maxJobs: MAX_JOBS });
      }
    }
  });
}

function withStillLock(fn, hooks = null) {
  const signal = hooks && hooks.signal ? hooks.signal : null;
  if (signal && signal.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    const enqueuedAt = Date.now();
    let onAbort = null;
    const pump = () => {
      const next = stillQueue.shift();
      if (next) next();
    };
    const run = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
      if (signal && signal.aborted) {
        reject(makeAbortError());
        pump();
        return;
      }
      activeStillJobs++;
      const waitMs = Date.now() - enqueuedAt;
      if (waitMs > stats.maxWaitMs) stats.maxWaitMs = waitMs;
      if (hooks && typeof hooks.onStart === 'function') {
        hooks.onStart({ waitMs, activeStillJobs, queueLen: stillQueue.length, maxStillJobs: MAX_STILL_JOBS });
      }
      fn().then(
        (v) => { activeStillJobs--; pump(); resolve(v); },
        (e) => { activeStillJobs--; pump(); reject(e); }
      );
    };
    if (activeStillJobs < MAX_STILL_JOBS) {
      run();
    } else {
      if (signal) {
        onAbort = () => {
          const idx = stillQueue.indexOf(run);
          if (idx !== -1) stillQueue.splice(idx, 1);
          reject(makeAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      stillQueue.push(run);
    }
  });
}

function withImageLock(fn, hooks = null) {
  const signal = hooks && hooks.signal ? hooks.signal : null;
  if (signal && signal.aborted) {
    return Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    const enqueuedAt = Date.now();
    let onAbort = null;
    const pump = () => {
      const next = imgQueue.shift();
      if (next) next();
    };
    const run = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
      if (signal && signal.aborted) {
        reject(makeAbortError());
        pump();
        return;
      }
      activeImgJobs++;
      const waitMs = Date.now() - enqueuedAt;
      if (waitMs > stats.maxWaitMs) stats.maxWaitMs = waitMs;
      if (hooks && typeof hooks.onStart === 'function') {
        hooks.onStart({ waitMs, activeImgJobs, queueLen: imgQueue.length, maxImgJobs: MAX_IMG_JOBS });
      }
      fn().then(
        (v) => { activeImgJobs--; pump(); resolve(v); },
        (e) => { activeImgJobs--; pump(); reject(e); }
      );
    };
    if (activeImgJobs < MAX_IMG_JOBS) {
      run();
    } else {
      if (signal) {
        onAbort = () => {
          const idx = imgQueue.indexOf(run);
          if (idx !== -1) imgQueue.splice(idx, 1);
          reject(makeAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      imgQueue.push(run);
    }
  });
}

// ---------- On-demand VOD HLS transcoding ----------
function hlsSegFileName(idx) {
  return `seg_${String(idx).padStart(5, '0')}.ts`;
}

function computeHlsSegments(duration, segDur = HLS_SEG_DURATION) {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(segDur) || segDur <= 0) {
    return [];
  }
  if (duration <= segDur + 0.25) {
    return [{ idx: 0, dur: Math.max(0.1, duration) }];
  }
  const fullCount = Math.floor(duration / segDur);
  const rem = duration - fullCount * segDur;
  const segs = [];
  if (rem < 0.25) {
    for (let i = 0; i < fullCount; i++) {
      segs.push({ idx: i, dur: i === fullCount - 1 ? segDur + rem : segDur });
    }
  } else {
    for (let i = 0; i < fullCount; i++) {
      segs.push({ idx: i, dur: segDur });
    }
    segs.push({ idx: fullCount, dur: rem });
  }
  return segs;
}

function buildHlsVodPlaylist(duration, segDur = HLS_SEG_DURATION) {
  const segs = computeHlsSegments(duration, segDur);
  if (!segs.length) return null;
  const maxDur = segs.reduce((m, s) => Math.max(m, s.dur), segDur);
  const targetDuration = Math.ceil(maxDur) + 2;
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS',
  ];
  for (const seg of segs) {
    lines.push(`#EXTINF:${seg.dur.toFixed(3)},`);
    lines.push(hlsSegFileName(seg.idx));
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

function buildHlsFfmpegArgs(realPath, sessionDir, startIdx, segDur = HLS_SEG_DURATION, decoder = null) {
  const startSec = startIdx * segDur;
  const hlsCutTime = Math.max(1, +(segDur - 0.1).toFixed(2));
  const vf = HLS_MAX_HEIGHT > 0
    ? `scale=w='trunc((iw*min(1,${HLS_MAX_HEIGHT}/max(1,min(iw,ih)))+0.001)/2)*2':h='trunc((ih*min(1,${HLS_MAX_HEIGHT}/max(1,min(iw,ih)))+0.001)/2)*2':flags=bilinear`
    : 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-fflags', '+genpts'];
  if (startSec > 0) {
    args.push('-ss', String(startSec));
  }
  if (decoder) {
    args.push('-hwaccel', decoder);
  }
  args.push(
    '-i', realPath,
    '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
    '-c:v', 'libx264', '-preset', HLS_PRESET, '-crf', String(HLS_CRF), '-profile:v', 'main', '-pix_fmt', 'yuv420p',
  );
  if (HLS_MAXRATE_KBPS > 0) {
    args.push('-maxrate', `${HLS_MAXRATE_KBPS}k`, '-bufsize', `${HLS_MAXRATE_KBPS * 2}k`);
  }
  args.push(
    '-vf', vf,
    '-g', '1200', '-keyint_min', '1', '-sc_threshold', '0', '-flags', '+cgop', '-forced-idr', '1',
    '-force_key_frames', `expr:gte(t,${segDur}+n_forced*${segDur})`,
    '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '128k',
    '-af', 'aresample=async=1:min_hard_comp=0.100000:first_pts=0',
    '-max_muxing_queue_size', '1024',
  );
  if (startSec > 0) {
    args.push('-output_ts_offset', String(startSec));
  }
  args.push(
    '-f', 'hls',
    '-hls_time', String(hlsCutTime),
    '-hls_list_size', '0',
    '-hls_segment_type', 'mpegts',
    '-hls_flags', 'temp_file+independent_segments',
    '-start_number', String(startIdx),
    '-hls_segment_filename', path.join(sessionDir, 'seg_%05d.ts'),
    path.join(sessionDir, `worker_${startIdx}.m3u8`),
  );
  return args;
}

const hlsSessions = new Map();
let hlsGcTimer = null;

function hlsSessionKey(realPath, stat) {
  return crypto.createHash('sha1')
    .update(`${realPath}|${stat.size}|${Math.trunc(stat.mtimeMs)}`)
    .digest('hex')
    .slice(0, 24);
}

function runHlsGc() {
  const now = Date.now();
  for (const [key, session] of hlsSessions.entries()) {
    const workerRunning = Boolean(session.starting || (session.worker && !session.worker.exited));
    if (workerRunning && session.waiters.length === 0 && (now - session.lastAccessAt) >= HLS_WORKER_IDLE_MS) {
      stopHlsWorker(session, 'idle_gc');
    }
    const activeAfter = Boolean(session.starting || (session.worker && !session.worker.exited));
    if (!activeAfter && session.waiters.length === 0 && (now - session.lastAccessAt) >= HLS_TTL_MS) {
      hlsSessions.delete(key);
      fsp.rm(session.dir, { recursive: true, force: true }).catch(() => {});
      logDebug(`hls session_evicted key=${key} path=${safeVal(session.realPath)}`);
    }
  }
}

function ensureHlsGcTimer() {
  if (hlsGcTimer) return;
  hlsGcTimer = setInterval(runHlsGc, 60_000);
  if (typeof hlsGcTimer.unref === 'function') hlsGcTimer.unref();
}

function getOrCreateHlsSession(realPath, stat) {
  ensureHlsGcTimer();
  const key = hlsSessionKey(realPath, stat);
  let session = hlsSessions.get(key);
  if (!session) {
    session = {
      key,
      realPath,
      dir: path.join(HLS_DIR, key),
      duration: null,
      totalSegments: null,
      codec: null,
      lastAccessAt: Date.now(),
      lastRequestedIdx: 0,
      worker: null,
      starting: null,
      resumingAhead: false,
      workerSeq: 0,
      waiters: [],
    };
    hlsSessions.set(key, session);
  }
  session.lastAccessAt = Date.now();
  return session;
}

function removeHlsWaiter(session, waiter) {
  if (waiter.settled) return false;
  waiter.settled = true;
  if (waiter.timer) {
    clearTimeout(waiter.timer);
    waiter.timer = null;
  }
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.onAbort = null;
  }
  const pos = session.waiters.indexOf(waiter);
  if (pos !== -1) session.waiters.splice(pos, 1);
  return true;
}

function rejectHlsWaiters(session, err) {
  const pending = session.waiters.slice();
  for (const waiter of pending) {
    if (removeHlsWaiter(session, waiter)) {
      waiter.reject(err);
    }
  }
}

function stopHlsWorker(session, reason, rejectWaitersErr = null) {
  session.workerSeq++;
  session.starting = null;
  const worker = session.worker;
  if (worker && !worker.exited) {
    worker.killedByUs = true;
    if (worker.pollTimer) {
      clearInterval(worker.pollTimer);
      worker.pollTimer = null;
    }
    try {
      worker.proc.kill('SIGTERM');
    } catch { /* already gone */ }
    if (!worker.killTimer) {
      worker.killTimer = setTimeout(() => {
        worker.killTimer = null;
        if (!worker.exited) {
          try { worker.proc.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, 2000);
      if (typeof worker.killTimer.unref === 'function') worker.killTimer.unref();
    }
    logInfo(`hls worker_stop key=${session.key} reason=${reason} produced=${worker.highestProducedIdx} path=${safeVal(session.realPath)}`);
  }
  if (rejectWaitersErr) {
    rejectHlsWaiters(session, rejectWaitersErr);
  }
  drainJobQueue();
}

function evictLruHlsWorkerIfNeeded(excludeSession) {
  while (true) {
    let activeCount = 0;
    let oldest = null;
    for (const s of hlsSessions.values()) {
      if (s.starting || (s.worker && !s.worker.exited)) {
        activeCount++;
        if (s !== excludeSession && (!oldest || s.lastAccessAt < oldest.lastAccessAt)) {
          oldest = s;
        }
      }
    }
    if (activeCount < HLS_MAX_SESSIONS || !oldest) break;
    stopHlsWorker(oldest, 'evict_lru', new Error('HLS session evicted'));
  }
}

async function cleanStaleTmpFiles(dir) {
  const entries = await fsp.readdir(dir).catch(() => []);
  for (const name of entries) {
    if (name.endsWith('.tmp')) {
      await fsp.unlink(path.join(dir, name)).catch(() => {});
    }
  }
}

function startHlsWorker(session, startIdx, allowHw = true) {
  const seq = ++session.workerSeq;
  const promise = (async () => {
    try {
      evictLruHlsWorkerIfNeeded(session);
      await fsp.mkdir(session.dir, { recursive: true });
      if (seq !== session.workerSeq) return;
      if (!session.worker || session.worker.exited) {
        await cleanStaleTmpFiles(session.dir);
        if (seq !== session.workerSeq) return;
      }
      const v4l2 = allowHw ? await getV4l2Available() : false;
      if (seq !== session.workerSeq) return;
      const decoder = allowHw ? pickDecoder(session.codec, v4l2) : null;
      const args = buildHlsFfmpegArgs(session.realPath, session.dir, startIdx, HLS_SEG_DURATION, decoder);
      const proc = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      const worker = {
        proc,
        startIdx,
        nextCheckIdx: startIdx,
        highestProducedIdx: startIdx - 1,
        decoder,
        exited: false,
        exitCode: null,
        killedByUs: false,
        stderrTail: '',
        pollTimer: null,
        killTimer: null,
      };
      session.worker = worker;
      logInfo(
        `hls worker_start key=${session.key} start_idx=${startIdx} start_sec=${startIdx * HLS_SEG_DURATION} ` +
        `dec=${decoder || 'sw'} preset=${HLS_PRESET} crf=${HLS_CRF} ` +
        `maxrate=${HLS_MAXRATE_KBPS ? `${HLS_MAXRATE_KBPS}k` : 'off'} max_h=${HLS_MAX_HEIGHT || 'off'} ` +
        `seg_sec=${HLS_SEG_DURATION} path=${safeVal(session.realPath)}`
      );

      if (proc.stderr) {
        proc.stderr.on('data', (chunk) => {
          worker.stderrTail = (worker.stderrTail + chunk.toString('utf8')).slice(-2048);
        });
      }

      let checkPromise = null;
      const checkSegments = (force = false) => {
        if (checkPromise) {
          if (!force) return checkPromise;
          return checkPromise.catch(() => {}).then(() => checkSegments(false));
        }
        checkPromise = (async () => {
          try {
            while (true) {
              const nextFile = path.join(session.dir, hlsSegFileName(worker.nextCheckIdx));
              const st = await fsp.stat(nextFile).catch(() => null);
              if (!st || !st.isFile() || st.size <= 0) break;
              worker.highestProducedIdx = worker.nextCheckIdx;
              worker.nextCheckIdx++;
            }
            const pending = session.waiters.slice();
            for (const waiter of pending) {
              if (waiter.settled) continue;
              const wf = path.join(session.dir, hlsSegFileName(waiter.idx));
              const st = await fsp.stat(wf).catch(() => null);
              if (st && st.isFile() && st.size > 0) {
                if (removeHlsWaiter(session, waiter)) {
                  waiter.resolve({ segPath: wf, source: 'transcoded' });
                }
              }
            }
            if (!worker.exited && session.worker === worker && session.waiters.length === 0) {
              if (worker.highestProducedIdx >= worker.startIdx && (worker.highestProducedIdx - session.lastRequestedIdx) >= HLS_MAX_AHEAD_SEGMENTS) {
                stopHlsWorker(session, 'lead_ahead');
              } else if ((Date.now() - session.lastAccessAt) >= HLS_WORKER_IDLE_MS) {
                stopHlsWorker(session, 'idle');
              }
            }
            drainJobQueue();
          } finally {
            checkPromise = null;
          }
        })();
        return checkPromise;
      };

      worker.pollTimer = setInterval(() => { checkSegments().catch(() => {}); }, 50);
      if (typeof worker.pollTimer.unref === 'function') worker.pollTimer.unref();

      const onFinish = (code, spawnErr = null) => {
        if (worker.exited) return;
        worker.exited = true;
        worker.exitCode = code;
        if (worker.pollTimer) {
          clearInterval(worker.pollTimer);
          worker.pollTimer = null;
        }
        if (worker.killTimer) {
          clearTimeout(worker.killTimer);
          worker.killTimer = null;
        }
        if (spawnErr) {
          worker.stderrTail = (worker.stderrTail + ' ' + spawnErr.message).slice(-2048);
        }
        checkSegments(true).catch(() => {}).finally(() => {
          drainJobQueue();
          if (session.worker !== worker || worker.killedByUs) return;
          if (code !== 0) {
            if (worker.decoder && worker.highestProducedIdx < worker.startIdx) {
              logWarn(`hls hw_decode_fallback key=${session.key} start_idx=${worker.startIdx} path=${safeVal(session.realPath)} err=${safeVal(worker.stderrTail.trim())}`);
              startHlsWorker(session, worker.startIdx, false).catch((retryErr) => {
                rejectHlsWaiters(session, retryErr);
              });
              return;
            }
            const msg = `ffmpeg hls failed: ${worker.stderrTail.trim() || `exit ${code}`}`;
            logError(`hls worker_failed key=${session.key} code=${code} start_idx=${worker.startIdx} produced=${worker.highestProducedIdx} path=${safeVal(session.realPath)} err=${safeVal(worker.stderrTail.trim())}`);
            rejectHlsWaiters(session, new Error(msg));
            return;
          }
          const eofErr = new Error('HLS segment not produced before EOF');
          eofErr.code = 'HLS_EOF_NO_SEG';
          rejectHlsWaiters(session, eofErr);
        });
      };

      proc.on('error', (err) => onFinish(-1, err));
      proc.on('exit', (code) => onFinish(code === null ? -1 : code));
    } finally {
      if (session.starting && session.starting.seq === seq) {
        session.starting = null;
      }
      drainJobQueue();
    }
  })();
  session.starting = { seq, startIdx, promise };
  return promise;
}

function prestartHlsWorker(session) {
  if (session.starting || (session.worker && !session.worker.exited)) return;
  const seq = session.workerSeq;
  const seg0 = path.join(session.dir, hlsSegFileName(0));
  fsp.stat(seg0)
    .then((st) => Boolean(st && st.isFile() && st.size > 0), () => false)
    .then((exists) => {
      if (exists || seq !== session.workerSeq) return;
      if (session.starting || (session.worker && !session.worker.exited)) return;
      startHlsWorker(session, 0, true).catch(() => {});
    })
    .catch(() => {});
}

function maybeResumeHlsAhead(session, fromIdx) {
  if (session.resumingAhead || session.starting || (session.worker && !session.worker.exited)) return;
  const seq = session.workerSeq;
  const limit = session.totalSegments !== null
    ? Math.min(session.totalSegments - 1, fromIdx + HLS_RESUME_AHEAD)
    : fromIdx + HLS_RESUME_AHEAD;
  if (fromIdx + 1 > limit) return;
  session.resumingAhead = true;
  (async () => {
    try {
      for (let k = fromIdx + 1; k <= limit; k++) {
        if (seq !== session.workerSeq || session.starting || (session.worker && !session.worker.exited)) return;
        const st = await fsp.stat(path.join(session.dir, hlsSegFileName(k))).catch(() => null);
        if (!st || !st.isFile() || st.size <= 0) {
          if (seq === session.workerSeq && !session.starting && (!session.worker || session.worker.exited)) {
            await startHlsWorker(session, k, true);
          }
          break;
        }
      }
    } catch {
      // best-effort background resume
    } finally {
      session.resumingAhead = false;
    }
  })();
}

async function ensureHlsSegment(session, idx, signal) {
  if (signal && signal.aborted) throw makeAbortError();
  session.lastAccessAt = Date.now();
  session.lastRequestedIdx = idx;
  const segPath = path.join(session.dir, hlsSegFileName(idx));

  const cached = await fsp.stat(segPath).catch(() => null);
  if (cached && cached.isFile() && cached.size > 0) {
    maybeResumeHlsAhead(session, idx);
    return { segPath, source: 'cache' };
  }

  if (session.starting) {
    if (idx >= session.starting.startIdx && idx <= session.starting.startIdx + HLS_SEEK_THRESHOLD) {
      await session.starting.promise;
    } else {
      stopHlsWorker(session, 'seek', makeAbortError());
      await startHlsWorker(session, idx, true);
    }
  } else if (session.worker && !session.worker.exited) {
    const leadBase = Math.max(session.worker.startIdx, session.worker.highestProducedIdx);
    if (idx < session.worker.startIdx || idx > leadBase + HLS_SEEK_THRESHOLD) {
      stopHlsWorker(session, 'seek', makeAbortError());
      await startHlsWorker(session, idx, true);
    }
  } else {
    await startHlsWorker(session, idx, true);
  }

  if (signal && signal.aborted) throw makeAbortError();
  let recheck = await fsp.stat(segPath).catch(() => null);
  if (recheck && recheck.isFile() && recheck.size > 0) {
    return { segPath, source: 'transcoded' };
  }
  if (!session.starting && (!session.worker || session.worker.exited)) {
    await startHlsWorker(session, idx, true);
    if (signal && signal.aborted) throw makeAbortError();
    recheck = await fsp.stat(segPath).catch(() => null);
    if (recheck && recheck.isFile() && recheck.size > 0) {
      return { segPath, source: 'transcoded' };
    }
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      idx,
      settled: false,
      signal,
      timer: null,
      onAbort: null,
      resolve,
      reject,
    };
    waiter.timer = setTimeout(() => {
      if (removeHlsWaiter(session, waiter)) {
        reject(new Error(`HLS segment ${idx} timed out after ${HLS_SEGMENT_TIMEOUT_MS}ms`));
      }
    }, HLS_SEGMENT_TIMEOUT_MS);
    if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
    if (signal) {
      waiter.onAbort = () => {
        if (removeHlsWaiter(session, waiter)) {
          reject(makeAbortError());
        }
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    session.waiters.push(waiter);
  });
}

async function waitForFallbackEventPlaylist(session, signal) {
  if (signal && signal.aborted) throw makeAbortError();
  if (session.starting) {
    await session.starting.promise;
  } else if (!session.worker || session.worker.exited) {
    await startHlsWorker(session, 0, true);
  }
  const m3u8Path = path.join(session.dir, 'worker_0.m3u8');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw makeAbortError();
    const content = await fsp.readFile(m3u8Path, 'utf8').catch(() => null);
    if (content && content.includes('.ts')) {
      return content;
    }
    if (!session.starting && (!session.worker || session.worker.exited)) {
      if (content && content.includes('.ts')) return content;
      const tail = session.worker ? session.worker.stderrTail.trim() : '';
      throw new Error(`ffmpeg hls failed: ${tail || 'no playlist generated'}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('HLS playlist timed out');
}

function stopAllHlsSessions() {
  if (hlsGcTimer) {
    clearInterval(hlsGcTimer);
    hlsGcTimer = null;
  }
  for (const session of hlsSessions.values()) {
    stopHlsWorker(session, 'shutdown', makeAbortError());
  }
  hlsSessions.clear();
}

// ---------- Request handler ----------
async function handle(req, res) {
  const startMs = Date.now();
  const u = new URL(req.url, 'http://localhost');
  // Health always reachable without auth (Docker healthcheck)
  if (u.pathname === '/health') {
    logDebug('health status=200');
    return send(res, 200, 'ok');
  }

  inFlight++;
  stats.reqs++;
  bumpPeak('peakInFlight', inFlight);

  const ac = new AbortController();
  const signal = ac.signal;

  let released = false;
  const releaseInFlight = () => {
    if (released) return;
    released = true;
    inFlight = Math.max(0, inFlight - 1);
  };
  res.on('finish', releaseInFlight);
  res.on('close', () => {
    const aborted = !res.writableEnded;
    releaseInFlight();
    if (aborted) {
      ac.abort();
      stats.aborted++;
      logWarn(
        `client_aborted ep=${u.pathname} elapsed_ms=${Date.now() - startMs} ` +
        `inflight=${inFlight} jobs=${activeJobs}/${MAX_JOBS} queue=${jobQueue.length} ` +
        `path=${safeVal(u.searchParams.get('path'))}`
      );
    }
  });

  const fail = (code, body, reason) => {
    stats.errors++;
    logWarn(
      `req ep=${u.pathname} status=${code} ms=${Date.now() - startMs} ` +
      `reason=${safeVal(reason || body)} inflight=${inFlight} path=${safeVal(u.searchParams.get('path'))}`
    );
    return send(res, code, body);
  };

  if (u.pathname === '/hls/stop') {
    if (req.method !== 'POST') return fail(405, 'method not allowed (only POST)', 'method_not_allowed');
  } else if (req.method !== 'GET') {
    return fail(405, 'method not allowed (only GET)', 'method_not_allowed');
  }
  // Auth
  if (TOKEN) {
    const got = req.headers['x-thumb-token'] || '';
    const a = Buffer.from(got);
    const b = Buffer.from(TOKEN);
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!ok) return fail(401, 'unauthorized', 'unauthorized');
  }
  // Duration metadata: GET /duration?path=<abs> -> JSON {"duration": 12.34}
  // Uses the unified video probe cache so /duration, /dimensions, /probe, and /thumb share one ffprobe.
  if (u.pathname === '/duration') {
    const dp = u.searchParams.get('path');
    if (!dp) return fail(400, 'missing path', 'missing_path');
    const dAbs = path.isAbsolute(dp) ? dp : path.join(ROOTS[0], dp);
    const dReal = await resolveAllowed(dAbs);
    if (!dReal) return fail(403, 'path not allowed or not found', 'forbidden_path');
    let probeRes;
    try {
      probeRes = await getVideoProbeCached(dReal, signal);
    } catch (err) {
      if (signal.aborted || isAbortErr(err) || res.writableEnded) return;
      probeRes = { info: null, cached: false };
    }
    if (signal.aborted || res.writableEnded) return;
    const dur = (probeRes.info && probeRes.info.duration !== null) ? probeRes.info.duration : 0;
    const body = JSON.stringify({ duration: dur });
    if (probeRes.cached) {
      stats.probeHit++;
      logDebug(`probe ep=/duration src=cache ms=${Date.now() - startMs} inflight=${inFlight} path=${safeVal(dReal)}`);
    } else {
      stats.probeMiss++;
      logInfo(`probe ep=/duration src=probed ms=${Date.now() - startMs} duration=${dur}s inflight=${inFlight} probes=${activeProbes} path=${safeVal(dReal)}`);
    }
    return send(res, 200, body, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
  }
  // Display dimensions: GET /dimensions?path=<abs> -> JSON
  //   {"width":1080,"height":1920,"rotation":90}
  if (u.pathname === '/dimensions') {
    const mp = u.searchParams.get('path');
    if (!mp) return fail(400, 'missing path', 'missing_path');
    const mAbs = path.isAbsolute(mp) ? mp : path.join(ROOTS[0], mp);
    const mReal = await resolveAllowed(mAbs);
    if (!mReal) return fail(403, 'path not allowed or not found', 'forbidden_path');
    const isImgPath = IMAGE_EXT.has(path.extname(mReal).toLowerCase());
    let probeRes;
    try {
      probeRes = isImgPath
        ? await getImageDimsCached(mReal, signal)
        : await getVideoProbeCached(mReal, signal);
    } catch (err) {
      if (signal.aborted || isAbortErr(err) || res.writableEnded) return;
      probeRes = { info: null, cached: false };
    }
    if (signal.aborted || res.writableEnded) return;
    const rw = (probeRes.info && probeRes.info.width) || 0;
    const rh = (probeRes.info && probeRes.info.height) || 0;
    const rrot = (probeRes.info && probeRes.info.rotation) || 0;
    const mBody = JSON.stringify({ width: rw, height: rh, rotation: rrot });
    if (probeRes.cached) {
      stats.probeHit++;
      logDebug(`probe ep=/dimensions src=cache ms=${Date.now() - startMs} inflight=${inFlight} path=${safeVal(mReal)}`);
    } else {
      stats.probeMiss++;
      logInfo(`probe ep=/dimensions src=probed ms=${Date.now() - startMs} dims=${rw}x${rh} rot=${rrot} inflight=${inFlight} probes=${activeProbes} path=${safeVal(mReal)}`);
    }
    return send(res, 200, mBody, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
  }
  // Combined media probe: GET /probe?path=<abs> -> JSON
  //   {"width":1080,"height":1920,"rotation":90,"duration":12.34}
  // Halves HTTP round trips when xplorer needs both dimensions and duration.
  if (u.pathname === '/probe') {
    const pp = u.searchParams.get('path');
    if (!pp) return fail(400, 'missing path', 'missing_path');
    const pAbs = path.isAbsolute(pp) ? pp : path.join(ROOTS[0], pp);
    const pReal = await resolveAllowed(pAbs);
    if (!pReal) return fail(403, 'path not allowed or not found', 'forbidden_path');
    const isImgPath = IMAGE_EXT.has(path.extname(pReal).toLowerCase());
    let probeRes;
    try {
      probeRes = isImgPath
        ? await getImageDimsCached(pReal, signal)
        : await getVideoProbeCached(pReal, signal);
    } catch (err) {
      if (signal.aborted || isAbortErr(err) || res.writableEnded) return;
      probeRes = { info: null, cached: false };
    }
    if (signal.aborted || res.writableEnded) return;
    const rw = (probeRes.info && probeRes.info.width) || 0;
    const rh = (probeRes.info && probeRes.info.height) || 0;
    const rrot = (probeRes.info && probeRes.info.rotation) || 0;
    const dur = (!isImgPath && probeRes.info && probeRes.info.duration !== null) ? probeRes.info.duration : 0;
    const pBody = JSON.stringify({ width: rw, height: rh, rotation: rrot, duration: dur });
    if (probeRes.cached) {
      stats.probeHit++;
      logDebug(`probe ep=/probe src=cache ms=${Date.now() - startMs} inflight=${inFlight} path=${safeVal(pReal)}`);
    } else {
      stats.probeMiss++;
      logInfo(`probe ep=/probe src=probed ms=${Date.now() - startMs} dims=${rw}x${rh} rot=${rrot} duration=${dur}s inflight=${inFlight} probes=${activeProbes} path=${safeVal(pReal)}`);
    }
    return send(res, 200, pBody, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=604800' });
  }
  // On-demand VOD HLS playlist: GET /hls/playlist.m3u8?path=<abs>
  if (u.pathname === '/hls/playlist.m3u8') {
    const hp = u.searchParams.get('path');
    if (!hp) return fail(400, 'missing path', 'missing_path');
    const hAbs = path.isAbsolute(hp) ? hp : path.join(ROOTS[0], hp);
    const hReal = await resolveAllowed(hAbs);
    if (!hReal) return fail(403, 'path not allowed or not found', 'forbidden_path');
    if (!VIDEO_EXTS.has(path.extname(hReal).toLowerCase())) return fail(415, 'unsupported type', 'unsupported_type');
    const hStat = await fsp.stat(hReal).catch(() => null);
    if (!hStat || !hStat.isFile()) return fail(404, 'not a file', 'not_a_file');
    if (hStat.size > MAX_SRC_MB * 1024 * 1024) return fail(413, 'source too large', 'source_too_large');

    const session = getOrCreateHlsSession(hReal, hStat);
    let probeRes;
    try {
      probeRes = await getVideoProbeCached(hReal, signal);
    } catch (err) {
      if (signal.aborted || isAbortErr(err) || res.writableEnded) return;
      probeRes = { info: null, cached: false };
    }
    if (signal.aborted || res.writableEnded) return;
    const info = probeRes ? probeRes.info : null;
    if (info && info.codec) session.codec = info.codec;

    if (info && Number.isFinite(info.duration) && info.duration > 0) {
      const segs = computeHlsSegments(info.duration, HLS_SEG_DURATION);
      const playlist = buildHlsVodPlaylist(info.duration, HLS_SEG_DURATION);
      if (playlist) {
        session.duration = info.duration;
        session.totalSegments = segs.length;
        session.lastAccessAt = Date.now();
        prestartHlsWorker(session);
        logInfo(`hls playlist key=${session.key} dur=${info.duration.toFixed(2)}s segs=${segs.length} path=${safeVal(hReal)}`);
        return send(res, 200, playlist, {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-HLS-Segments': String(segs.length),
        });
      }
    }

    try {
      const fallback = await waitForFallbackEventPlaylist(session, signal);
      if (signal.aborted || res.writableEnded) return;
      logInfo(`hls playlist_fallback key=${session.key} path=${safeVal(hReal)}`);
      return send(res, 200, fallback, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    } catch (err) {
      if (signal.aborted || isAbortErr(err) || res.writableEnded) return;
      stats.errors++;
      logError(`hls playlist_failed key=${session.key} path=${safeVal(hReal)} err=${safeVal(err.message)}`);
      return send(res, 500, 'hls playlist failed: ' + err.message);
    }
  }
  // On-demand VOD HLS segment: GET /hls/segment?path=<abs>&idx=<N>
  if (u.pathname === '/hls/segment') {
    const sp = u.searchParams.get('path');
    const rawIdx = u.searchParams.get('idx');
    if (!sp) return fail(400, 'missing path', 'missing_path');
    if (rawIdx === null || !/^\d+$/.test(rawIdx)) return fail(400, 'invalid idx', 'invalid_idx');
    const idx = parseInt(rawIdx, 10);
    const sAbs = path.isAbsolute(sp) ? sp : path.join(ROOTS[0], sp);
    const sReal = await resolveAllowed(sAbs);
    if (!sReal) return fail(403, 'path not allowed or not found', 'forbidden_path');
    if (!VIDEO_EXTS.has(path.extname(sReal).toLowerCase())) return fail(415, 'unsupported type', 'unsupported_type');
    const sStat = await fsp.stat(sReal).catch(() => null);
    if (!sStat || !sStat.isFile()) return fail(404, 'not a file', 'not_a_file');
    if (sStat.size > MAX_SRC_MB * 1024 * 1024) return fail(413, 'source too large', 'source_too_large');

    const session = getOrCreateHlsSession(sReal, sStat);
    if (session.totalSegments === null) {
      let probeRes;
      try {
        probeRes = await getVideoProbeCached(sReal, signal);
      } catch (err) {
        if (signal.aborted || isAbortErr(err) || res.writableEnded) return;
        probeRes = { info: null, cached: false };
      }
      if (signal.aborted || res.writableEnded) return;
      const info = probeRes ? probeRes.info : null;
      if (info && info.codec) session.codec = info.codec;
      if (info && Number.isFinite(info.duration) && info.duration > 0) {
        session.duration = info.duration;
        session.totalSegments = computeHlsSegments(info.duration, HLS_SEG_DURATION).length;
      }
    }
    if (session.totalSegments !== null && idx >= session.totalSegments) {
      return fail(404, 'segment out of range', 'hls_seg_oob');
    }

    let segResult;
    try {
      segResult = await ensureHlsSegment(session, idx, signal);
    } catch (err) {
      if (signal.aborted || isAbortErr(err) || res.writableEnded) return;
      if (err && err.code === 'HLS_EOF_NO_SEG') {
        return fail(404, 'segment not found', 'hls_eof');
      }
      stats.errors++;
      logError(`hls segment_failed key=${session.key} idx=${idx} ms=${Date.now() - startMs} path=${safeVal(sReal)} err=${safeVal(err.message)}`);
      return send(res, 500, 'hls segment failed: ' + err.message);
    }
    if (signal.aborted || res.writableEnded) return;
    const segStat = await fsp.stat(segResult.segPath).catch(() => null);
    if (!segStat || !segStat.isFile()) {
      return fail(404, 'segment not found', 'hls_missing');
    }
    const segMs = Date.now() - startMs;
    const segKb = Math.round(segStat.size / 1024);
    const ahead = (session.worker && !session.worker.exited)
      ? Math.max(0, session.worker.highestProducedIdx - idx)
      : '-';
    if (segResult.source === 'cache') {
      logDebug(`hls segment src=cache key=${session.key} idx=${idx} ms=${segMs} kb=${segKb} ahead=${ahead} path=${safeVal(sReal)}`);
    } else {
      logInfo(`hls segment src=transcoded key=${session.key} idx=${idx} ms=${segMs} kb=${segKb} ahead=${ahead} path=${safeVal(sReal)}`);
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp2t',
      'Content-Length': segStat.size,
      'Cache-Control': 'private, max-age=3600',
      'X-HLS-Source': segResult.source,
    });
    fs.createReadStream(segResult.segPath).pipe(res);
    return;
  }
  // Stop active HLS transcode worker(s) for a file: POST /hls/stop?path=<abs>
  if (u.pathname === '/hls/stop') {
    const tp = u.searchParams.get('path');
    if (!tp) return fail(400, 'missing path', 'missing_path');
    const tAbs = path.isAbsolute(tp) ? tp : path.join(ROOTS[0], tp);
    const tReal = await resolveAllowed(tAbs);
    if (!tReal) return fail(403, 'path not allowed or not found', 'forbidden_path');
    for (const session of hlsSessions.values()) {
      if (session.realPath === tReal) {
        stopHlsWorker(session, 'client_stop', makeAbortError());
      }
    }
    return send(res, 200, JSON.stringify({ ok: true }), { 'Content-Type': 'application/json' });
  }
  if (u.pathname !== '/thumb') return fail(404, 'not found: use /thumb?path=...&w=...&h=...&t=...', 'not_found');

  const p = u.searchParams.get('path');
  const w = Math.min(parseInt(u.searchParams.get('w') || '320', 10) || 320, 1024);
  const h = Math.min(parseInt(u.searchParams.get('h') || '320', 10) || 320, 1024);
  const t = Math.max(0, parseFloat(u.searchParams.get('t') || '1'));
  const fit = u.searchParams.get('fit') === 'cover' ? 'cover' : 'contain';  // contain (keep ratio) default, cover (fill+crop) optional
  const noCache = u.searchParams.get('nocache') === '1' || u.searchParams.get('nocache') === 'true';  // skip cache read (still writes)
  // Video modes: still (default, single frame at t), preview (animated, t..t+d at fps),
  // slideshow (animated, either interval=seconds or count=N evenly spaced over the video)
  const mode = u.searchParams.get('mode') || 'still';
  const d = Math.max(0.2, parseFloat(u.searchParams.get('d') || '3'));
  const fps = Math.max(1, Math.min(30, parseInt(u.searchParams.get('fps') || '10', 10) || 10));
  const count = Math.max(1, Math.min(60, parseInt(u.searchParams.get('count') || '3', 10) || 3));
  const interval = Math.max(0, parseFloat(u.searchParams.get('interval') || '0'));
  if (!p) return fail(400, 'missing path', 'missing_path');

  // Build absolute path (only if already absolute, otherwise relative to first root)
  const abs = path.isAbsolute(p) ? p : path.join(ROOTS[0], p);
  const real = await resolveAllowed(abs);
  if (!real) return fail(403, 'path not allowed or not found', 'forbidden_path');

  const ext = path.extname(real).toLowerCase();
  const isVideo = VIDEO_EXTS.has(ext);
  const isImage = IMAGE_EXTS.has(ext);
  if (!isVideo && !isImage) return fail(415, 'unsupported type', 'unsupported_type');

  // Cache (read is skipped when nocache=1, write still happens below).
  // Check local SSD cache BEFORE stat'ing the source file on FUSE so warm hits incur 0 source stat RPCs.
  const cacheVariant = isVideo ? `${mode}|${t}|${d}|${fps}|${count}|${interval}|${fit}` : fit;
  const cp = cachePath(real, w, h, cacheVariant);
  if (!noCache) {
    try {
      const st = await fsp.stat(cp);
      if (signal.aborted || res.writableEnded) return;
      stats.thumbHit++;
      const hitMs = Date.now() - startMs;
      const outKb = Math.round(st.size / 1024);
      const kindLabel = isVideo ? 'video' : 'image';
      const modeLabel = isVideo ? mode : 'img';
      if (hitMs >= 250) {
        logWarn(`thumb status=200 src=cache slow=true kind=${kindLabel} mode=${modeLabel} size=${w}x${h} ms=${hitMs} out_kb=${outKb} inflight=${inFlight} path=${safeVal(real)}`);
      } else {
        logDebug(`thumb status=200 src=cache kind=${kindLabel} mode=${modeLabel} size=${w}x${h} ms=${hitMs} out_kb=${outKb} inflight=${inFlight} path=${safeVal(real)}`);
      }
      res.writeHead(200, {
        'Content-Type': 'image/webp',
        'Content-Length': st.size,
        'Cache-Control': `public, max-age=${CACHE_MAX_AGE}`,
        'ETag': `"${st.size}-${st.mtimeMs}"`,
        'X-Thumb-Source': 'cache',
      });
      fs.createReadStream(cp).pipe(res);
      return;
    } catch { /* cache miss */ }
  }

  const stat = await fsp.stat(real).catch(() => null);
  if (!stat || !stat.isFile()) return fail(404, 'not a file', 'not_a_file');
  if (stat.size > MAX_SRC_MB * 1024 * 1024) return fail(413, 'source too large', 'source_too_large');

  // Generate (deduplicated via single-flight when !noCache)
  let waitMs = 0;
  let workMs = 0;
  let usedDec = isVideo ? 'sw' : 'sharp';
  const generateAndStore = async (genSignal) => {
    const outTmp = `${cp}.tmp.${process.pid}.${++tmpSeq}`;
    await fsp.mkdir(path.dirname(cp), { recursive: true });
    try {
      if (isVideo) {
        const run = async () => {
          if (genSignal.aborted) throw makeAbortError();
          const workStart = Date.now();
          const probeRes = await getVideoProbeCached(real, genSignal);
          const info = probeRes ? probeRes.info : null;
          if (genSignal.aborted) throw makeAbortError();
          const v4l2 = await getV4l2Available();
          if (genSignal.aborted) throw makeAbortError();
          const decoder = pickDecoder(info ? info.codec : null, v4l2);
          usedDec = decoder || 'sw';
          const dur = info ? info.duration : null;
          // clamp seek time for long videos (still/preview only)
          const seek = (dur !== null && t > dur) ? Math.max(0, Math.min(VIDEO_MAX_SEC, dur / 2)) : t;
          const generate = async (dec) => {
            if (genSignal.aborted) throw makeAbortError();
            if (mode === 'preview') {
              const dEff = dur !== null ? Math.max(0.05, Math.min(d, dur - seek)) : d;
              await makeVideoPreview(real, w, h, seek, dEff, fps, outTmp, dec, fit, genSignal);
            } else if (mode === 'slideshow' || mode === 'mix') {
              let times;
              if (!dur) throw new Error(`${mode} needs a probeable video duration`);
              const dEff = mode === 'mix' ? Math.max(0.05, Math.min(d, dur - seek)) : d;
              const restStart = mode === 'mix' ? Math.min(seek + dEff, dur) : 0;
              const restLen = Math.max(0, dur - restStart);
              if (interval > 0) {
                times = [];
                for (let ts = restStart + interval; ts < dur && times.length < 60; ts += interval) times.push(ts);
                if (!times.length) times = restLen >= 0.5 ? [Math.max(restStart + 0.5, dur / 2)] : [Math.max(0.1, dur / 2)];
              } else {
                times = [];
                if (restLen >= 0.5) {
                  for (let i = 1; i <= count; i++) times.push(restStart + restLen * i / (count + 1));
                } else {
                  times = [Math.max(0.1, dur / 2)];
                }
              }
              if (mode === 'mix') {
                await makeVideoMix(real, w, h, seek, dEff, fps, times, outTmp, dec, fit, genSignal);
              } else {
                await makeVideoSlideshow(real, w, h, times, outTmp, dec, fit, genSignal);
              }
            } else {
              await makeVideoThumb(real, w, h, seek, outTmp, dec, fit, genSignal);
            }
          };
          try {
            await generate(decoder);
          } catch (hwErr) {
            if (genSignal.aborted || isAbortErr(hwErr)) throw hwErr;
            if (decoder) {
              usedDec = 'sw-fallback';
              logWarn(`hw_decode_fallback path=${safeVal(real)} err=${safeVal(hwErr.message)}`);
              await generate(null);
            } else throw hwErr;
          } finally {
            workMs = Date.now() - workStart;
          }
        };
        if (mode === 'still') {
          await withStillLock(async () => {
            activeVideoStill++;
            bumpPeak('peakStill', activeVideoStill);
            try {
              await run();
            } finally {
              activeVideoStill = Math.max(0, activeVideoStill - 1);
            }
          }, {
            signal: genSignal,
            onStart: ({ waitMs: wms }) => { waitMs = wms; },
          });
          stats.thumbGenStill++;
        } else {
          await withJobLock(run, {
            signal: genSignal,
            onQueued: ({ queueLen }) => {
              const msg = `thumb queued mode=${mode} active=${activeJobs}/${MAX_JOBS} queue=${queueLen} inflight=${inFlight} path=${safeVal(real)}`;
              if (queueLen >= MAX_JOBS * 2) logWarn(msg);
              else logInfo(msg);
            },
            onStart: ({ waitMs: wms }) => { waitMs = wms; },
          });
          stats.thumbGenAnim++;
        }
      } else {
        usedDec = await withImageLock(async () => {
          activeImages++;
          bumpPeak('peakImg', activeImages);
          const workStart = Date.now();
          try {
            return await makeImageThumb(real, w, h, outTmp, fit, genSignal);
          } finally {
            workMs = Date.now() - workStart;
            activeImages = Math.max(0, activeImages - 1);
          }
        }, {
          signal: genSignal,
          onStart: ({ waitMs: wms }) => { waitMs = wms; },
        });
        stats.thumbGenImg++;
      }
      if (genSignal.aborted) {
        await fsp.unlink(outTmp).catch(() => {});
        throw makeAbortError();
      }
      let renamed = false;
      for (let attempt = 0; attempt < 3 && !renamed; attempt++) {
        try {
          await fsp.rename(outTmp, cp);
          renamed = true;
        } catch (renameErr) {
          if (renameErr.code === 'ENOENT') {
            await fsp.mkdir(path.dirname(cp), { recursive: true });
            continue;
          }
          throw renameErr;
        }
      }
      if (!renamed) {
        await fsp.unlink(outTmp).catch(() => {});
        throw new Error('rename failed');
      }
    } catch (e) {
      await fsp.unlink(outTmp).catch(() => {});
      throw e;
    }
  };

  try {
    if (noCache) {
      await generateAndStore(signal);
    } else {
      await runSingleFlight(thumbInFlight, cp, generateAndStore, signal);
    }
  } catch (e) {
    if (signal.aborted || isAbortErr(e) || res.writableEnded) {
      return;
    }
    stats.errors++;
    logError(`thumb status=500 kind=${isVideo ? 'video' : 'image'} mode=${isVideo ? mode : 'img'} wait_ms=${waitMs} total_ms=${Date.now() - startMs} inflight=${inFlight} jobs=${activeJobs}/${MAX_JOBS} queue=${jobQueue.length} path=${safeVal(real)} err=${safeVal(e.message)}`);
    return send(res, 500, 'thumbnail failed: ' + e.message);
  }
  if (signal.aborted || res.writableEnded) return;

  const st = await fsp.stat(cp);
  const totalMs = Date.now() - startMs;
  stats.genCount++;
  stats.genTotalMs += totalMs;
  if (totalMs > stats.maxGenMs) stats.maxGenMs = totalMs;
  logInfo(
    `thumb status=200 src=generated kind=${isVideo ? 'video' : 'image'} mode=${isVideo ? mode : 'img'} ` +
    `size=${w}x${h} fit=${fit} dec=${usedDec} wait_ms=${waitMs} work_ms=${workMs} total_ms=${totalMs} ` +
    `out_kb=${Math.round(st.size / 1024)} inflight=${inFlight} img=${activeImages} still=${activeVideoStill} ` +
    `jobs=${activeJobs}/${MAX_JOBS} queue=${jobQueue.length} path=${safeVal(real)}`
  );
  res.writeHead(200, {
    'Content-Type': 'image/webp',
    'Content-Length': st.size,
    'Cache-Control': `public, max-age=${CACHE_MAX_AGE}`,
    'ETag': `"${st.size}-${st.mtimeMs}"`,
    'X-Thumb-Source': 'generated',
  });
  fs.createReadStream(cp).pipe(res);
}

// ---------- Start ----------
async function main() {
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  await fsp.rm(HLS_DIR, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(HLS_DIR, { recursive: true });
  const hw = await getV4l2Available();
  let sharpConc = 'unavailable';
  try {
    sharpConc = getSharp().concurrency();
  } catch { /* sharp binary may target a different platform in dev */ }
  const uvPool = process.env.UV_THREADPOOL_SIZE || 4;
  logInfo(
    `thumbd start port=${PORT} roots=${ROOTS.join(',')} cache=${CACHE_DIR} ` +
    `max_jobs=${MAX_JOBS} max_still_jobs=${MAX_STILL_JOBS} max_img_jobs=${MAX_IMG_JOBS} sharp_concurrency=${sharpConc} webp_effort=${WEBP_EFFORT} uv_threadpool=${uvPool} ` +
    `max_src_mb=${MAX_SRC_MB} video_max_sec=${VIDEO_MAX_SEC} ` +
    `v4l2=${V4L2 || 'off'} v4l2_available=${hw} log_level=${levelName(logLevel)} ` +
    `stats_interval_s=${STATS_INTERVAL_SEC} cpus=${CPUS}`
  );
  startStatsReporter(STATS_INTERVAL_SEC);
  const srv = http.createServer(handle).listen(PORT, '0.0.0.0');
  const shutdown = (sig) => {
    logInfo(`thumbd shutdown signal=${sig}`);
    stopAllHlsSessions();
    srv.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Testability: only start when executed directly; export as module otherwise
if (require.main === module) {
  main().catch(e => { logError('fatal:', e); process.exit(1); });
}

// Test hook: tests run with a temp dir instead of /data (ROOTS is otherwise fixed).
function setRoots(roots) {
  stopAllHlsSessions();
  ROOTS = Array.isArray(roots) ? roots : [roots];
  resolvedRootsCache = null;
  realPathCache.clear();
  videoProbeMemCache.clear();
  imageDimsMemCache.clear();
}

module.exports = {
  handle, main, resolveAllowed, cachePath, probeVideo, hasV4l2Decoder, pickDecoder,
  makeImageThumb, makeVideoThumb, makeVideoPreview, makeVideoSlideshow, makeVideoMix,
  buildAnimatedWebP, stripWebpContainer, parseWebpDimsSync, getWebpDims,
  extractVideoFrame, extractVideoPreviewFrames, extractVideoFramesParallel,
  computeHlsSegments, buildHlsVodPlaylist, buildHlsFfmpegArgs, hlsSegFileName, stopAllHlsSessions,
  HLS_SEG_DURATION, HLS_PRESET, HLS_CRF, HLS_MAX_HEIGHT, HLS_MAXRATE_KBPS,
  mapConcurrent, runSingleFlight, withJobLock, withStillLock, withImageLock,
  parseLogLevel, setLogLevel, getLogLevel, getStatsSnapshot, resetStats, formatStatsLine,
  setRoots, ROOTS, CACHE_DIR, TOKEN, PORT, CPUS, MAX_JOBS, MAX_STILL_JOBS, MAX_IMG_JOBS, WEBP_EFFORT,
};
