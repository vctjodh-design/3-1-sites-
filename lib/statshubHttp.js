import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'statshub_fetch.py');

const cache = new Map();
const MAX_CACHE_ENTRIES = 160;
const MAX_BUFFER = 64 * 1024 * 1024;
const SPAWN_TIMEOUT = 90 * 1000;

let pythonPromise = null;
let bootstrapAttempted = false;

/**
 * A project-local package directory the bridge can always fall back to.
 * The system Python here is itself a virtualenv, where `pip --user` is refused,
 * so the only reliable install target is one we own and can put on PYTHONPATH.
 */
const BRIDGE_PACKAGES = path.join(ROOT, '.python-packages');

function bridgeEnv() {
  const existing = process.env.PYTHONPATH;
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONPATH: [BRIDGE_PACKAGES, existing].filter(Boolean).join(path.delimiter),
  };
}

/**
 * Every interpreter that might already carry curl_cffi. The workspace venv is
 * rebuildable and disappears on restore, so the system interpreters and the
 * user site-packages must be real fallbacks, not decoration.
 */
function pythonCandidates() {
  const candidates = [];
  if (process.env.STATSHUB_PYTHON) candidates.push(process.env.STATSHUB_PYTHON);
  candidates.push(path.join(ROOT, '.venv', 'bin', 'python'));
  candidates.push(path.join(ROOT, '.venv', 'bin', 'python3'));
  candidates.push('python3');
  candidates.push('python');
  candidates.push('/usr/bin/python3');
  candidates.push('/usr/local/bin/python3');
  candidates.push('python3.12');
  candidates.push('python3.11');
  candidates.push('python3.10');
  return [...new Set(candidates)];
}

/** Best-effort bootstrap: install curl_cffi for the current user, once. */
async function installCurlCffi(candidate) {
  if (bootstrapAttempted || process.env.STATSHUB_NO_BOOTSTRAP === '1') return false;
  bootstrapAttempted = true;
  const attempts = [
    ['-m', 'pip', 'install', '--target', BRIDGE_PACKAGES, '--upgrade', '--quiet', 'curl_cffi'],
    ['-m', 'pip', 'install', '--target', BRIDGE_PACKAGES, '--upgrade', '--break-system-packages', '--quiet', 'curl_cffi'],
  ];
  for (const args of attempts) {
    const ok = await new Promise((resolve) => {
      execFile(candidate, args, { timeout: 180000, windowsHide: true }, (error) => resolve(!error));
    });
    if (ok) {
      console.log(`[statshub] installed curl_cffi for ${candidate}`);
      return true;
    }
  }
  return false;
}

function canImport(candidate) {
  return new Promise((resolve) => {
    if (candidate.includes('/') && !fs.existsSync(candidate)) {
      resolve(false);
      return;
    }
    execFile(
      candidate,
      ['-c', 'import curl_cffi'],
      { timeout: 20000, windowsHide: true, env: bridgeEnv() },
      (error) => resolve(!error),
    );
  });
}

async function resolvePython() {
  if (pythonPromise) return pythonPromise;
  pythonPromise = (async () => {
    const candidates = pythonCandidates();
    for (const candidate of candidates) {
      if (await canImport(candidate)) return candidate;
    }
    // Nothing has curl_cffi. Try to install it, then re-check.
    for (const candidate of candidates) {
      if (candidate.includes('/') && !fs.existsSync(candidate)) continue;
      if (await installCurlCffi(candidate)) {
        for (const retry of candidates) {
          if (await canImport(retry)) return retry;
        }
        break;
      }
    }
    return null;
  })();
  return pythonPromise;
}

export async function statsHubStatus() {
  const python = await resolvePython();
  return {
    ready: Boolean(python),
    python,
    reason: python ? null : 'StatsHub sync needs python3 with the curl_cffi package.',
    proxies: proxyList().length,
  };
}

/**
 * StatsHub answers 429 when several batches land at once. Bridges are spaced
 * out and rate-limited URLs are retried with backoff.
 */
const MIN_BRIDGE_GAP = 700;
const BRIDGE_JITTER = 500;
const RETRY_WAITS = [2500, 6000, 12000];

/**
 * Detail views are user-triggered and few, so they may spawn close together;
 * batch sync must keep the wide spacing that avoids rate limiting.
 */
const INTERACTIVE_GAP = 120;
const INTERACTIVE_JITTER = 80;

/**
 * URLs that answered 403 are persistently refused, not rate limited. Retrying
 * them on every detail view costs a bridge spawn and seconds of waiting, so a
 * short negative cache short-circuits them until it expires.
 */
const DENIED_TTL = 10 * 60 * 1000;
const denied = new Map();

export function statshubDenied(url) {
  const entry = denied.get(url);
  if (!entry) return false;
  if (Date.now() - entry > DENIED_TTL) {
    denied.delete(url);
    return false;
  }
  return true;
}

function noteDenied(url) {
  denied.set(url, Date.now());
}

let bridgeGate = Promise.resolve();
let lastBridgeAt = 0;

/** Optional proxy rotation for the bridge (comma separated URLs). */
function proxyList() {
  return String(process.env.PROXY_URLS || process.env.PROXIES || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => /^https?:\/\//.test(entry));
}

function gateBridge(interactive = false) {
  const gap = interactive ? INTERACTIVE_GAP : MIN_BRIDGE_GAP;
  const jitter = interactive ? INTERACTIVE_JITTER : BRIDGE_JITTER;
  const wait = Math.max(0, gap - (Date.now() - lastBridgeAt)) + Math.random() * jitter;
  bridgeGate = bridgeGate
    .then(() => new Promise((resolve) => setTimeout(resolve, wait)))
    .then(() => { lastBridgeAt = Date.now(); });
  return bridgeGate;
}

function runBridge(urls, timeoutSeconds, options = {}) {
  return new Promise((resolve) => {
    resolvePython().then((resolved) => {
      if (!resolved) {
        resolve({ error: 'python-curl_cffi-unavailable' });
        return;
      }
      const child = execFile(
        resolved,
        [SCRIPT],
        {
          timeout: SPAWN_TIMEOUT,
          maxBuffer: MAX_BUFFER,
          windowsHide: true,
          env: bridgeEnv(),
        },
        (error, stdout, stderr) => {
          if (error) {
            console.error(`[statshub] bridge failed: ${error.message} ${stderr || ''}`.trim());
            resolve({ error: error.message });
            return;
          }
          try {
            resolve(JSON.parse(stdout));
          } catch (parseError) {
            console.error(`[statshub] bridge returned invalid JSON: ${parseError.message}`);
            resolve({ error: 'invalid-bridge-output' });
          }
        },
      );
      child.stdin.on('error', () => {});
      child.stdin.end(
        JSON.stringify({
          urls,
          timeout: timeoutSeconds,
          binary: Boolean(options.binary),
          attempts: options.attempts || 3,
          headers: options.headers || {},
          proxies: proxyList(),
        }),
      );
    });
  });
}

function pruneCache() {
  while (cache.size > MAX_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

/**
 * Fetch several StatsHub URLs, returning a Map of url -> parsed JSON (or null).
 * Results are cached in memory; a failed refresh falls back to the cached copy.
 */
async function fetchJsonOnce(urls, options) {
  const { ttl = 5 * 60 * 1000, timeoutSeconds = 30 } = options;
  const results = new Map();
  const retry = [];
  const missing = [];

  for (const url of urls) {
    if (statshubDenied(url)) {
      results.set(url, null);
      continue;
    }
    const cached = cache.get(url);
    if (cached && Date.now() - cached.timestamp < ttl) {
      results.set(url, cached.data);
    } else {
      missing.push(url);
    }
  }

  if (!missing.length) return { results, retry };

  await gateBridge(options.interactive);
  const payload = await runBridge(missing, timeoutSeconds, {
    attempts: options.attempts || (options.interactive ? 1 : 3),
  });
  if (payload?.error) {
    for (const url of missing) {
      const cached = cache.get(url);
      results.set(url, cached ? cached.data : null);
    }
    return { results, retry };
  }

  for (const entry of payload.results || []) {
    if (entry.error || entry.status !== 200) {
      const cached = cache.get(entry.url);
      if (!entry.error) {
        console.error(`[statshub] ${entry.status} ${entry.url}`);
      }
      // A 403 is a standing refusal, not congestion: remember it and move on.
      if (entry.status === 403) noteDenied(entry.url);
      // Rate limiting is transient: ask the caller to try again later.
      if (!entry.error && (entry.status === 429 || entry.status === 503)) {
        retry.push(entry.url);
        continue;
      }
      results.set(entry.url, cached ? cached.data : null);
      continue;
    }

    let data = null;
    try {
      data = JSON.parse(entry.body);
    } catch {
      console.error(`[statshub] non-JSON response from ${entry.url}`);
    }

    if (data === null) {
      const cached = cache.get(entry.url);
      results.set(entry.url, cached ? cached.data : null);
      continue;
    }

    cache.set(entry.url, { data, timestamp: Date.now() });
    results.set(entry.url, data);
  }

  pruneCache();
  return { results, retry };
}

export async function fetchJsonBatch(urls, options = {}) {
  const results = new Map();
  // Interactive callers cannot sit through multi-second backoff; their caller
  // decides what to show when a source is rate limited.
  const waits = options.interactive ? [] : RETRY_WAITS;
  let pending = urls;

  for (let attempt = 0; pending.length && attempt <= waits.length; attempt += 1) {
    const { results: batch, retry } = await fetchJsonOnce(pending, options);
    for (const [url, data] of batch) results.set(url, data);
    pending = retry;
    if (!pending.length) break;
    if (attempt < waits.length) {
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }

  for (const url of pending) {
    if (results.has(url)) continue;
    const cached = cache.get(url);
    results.set(url, cached ? cached.data : null);
  }

  for (const url of urls) {
    if (!results.has(url)) results.set(url, null);
  }

  return results;
}

export async function fetchJson(url, options) {
  const results = await fetchJsonBatch([url], options);
  return results.get(url) ?? null;
}

/* ---------- plain-text feeds (Flashscore/Soccerway) ---------- */

const textCache = new Map();
const MAX_TEXT_ENTRIES = 120;

/**
 * Fetch several plain-text feed URLs (Soccerway's feeds are `÷`/`¬` encoded,
 * not JSON). Cache keeps the parsed text so repeat detail views stay cheap.
 */
export async function fetchTextBatch(urls, options = {}) {
  const { ttl = 5 * 60 * 1000, headers = {} } = options;
  const timeoutSeconds = options.timeoutSeconds || (options.interactive ? 12 : 25);
  const results = new Map();
  const missing = [];

  for (const url of urls) {
    const cached = textCache.get(url);
    if (cached && Date.now() - cached.timestamp < ttl) {
      results.set(url, cached.data);
    } else {
      missing.push(url);
    }
  }

  if (!missing.length) return results;

  const waits = options.interactive ? [] : RETRY_WAITS;
  let pending = missing;
  for (let attempt = 0; pending.length && attempt <= waits.length; attempt += 1) {
    await gateBridge(options.interactive);
    const payload = await runBridge(pending, timeoutSeconds, {
      headers,
      attempts: options.attempts || (options.interactive ? 1 : 3),
    });
    if (payload?.error) {
      for (const url of pending) {
        const cached = textCache.get(url);
        results.set(url, cached ? cached.data : null);
      }
      break;
    }

    const retry = [];
    for (const entry of payload.results || []) {
      if (entry.error || entry.status !== 200) {
        const cached = textCache.get(entry.url);
        if (!entry.error && (entry.status === 429 || entry.status === 503)) {
          retry.push(entry.url);
          continue;
        }
        results.set(entry.url, cached ? cached.data : null);
        continue;
      }
      const text = typeof entry.body === 'string' ? entry.body : null;
      if (text === null) {
        const cached = textCache.get(entry.url);
        results.set(entry.url, cached ? cached.data : null);
        continue;
      }
      textCache.set(entry.url, { data: text, timestamp: Date.now() });
      results.set(entry.url, text);
    }

    pending = retry;
    if (pending.length && attempt < waits.length) {
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }

  for (const url of missing) {
    if (results.has(url)) continue;
    const cached = textCache.get(url);
    results.set(url, cached ? cached.data : null);
  }

  while (textCache.size > MAX_TEXT_ENTRIES) {
    textCache.delete(textCache.keys().next().value);
  }

  return results;
}

export async function fetchText(url, options) {
  const results = await fetchTextBatch([url], options);
  return results.get(url) ?? null;
}

/* ---------- images (Cloudflare-protected hosts) ---------- */

const imageCache = new Map();
const MAX_IMAGE_ENTRIES = 400;
const IMAGE_TTL = 24 * 60 * 60 * 1000;
let imageQueue = new Map();
let imageTimer = null;

async function flushImageQueue() {
  const batch = imageQueue;
  imageQueue = new Map();
  imageTimer = null;
  const urls = [...batch.keys()];

  const payload = await runBridge(urls, 30, { binary: true });
  if (payload?.error) {
    for (const resolve of batch.values()) resolve(null);
    return;
  }

  const seen = new Set();
  for (const entry of payload.results || []) {
    const resolve = batch.get(entry.url);
    if (!resolve) continue;
    seen.add(entry.url);
    const contentType = String(entry.contentType || '')
      .split(';')[0]
      .trim();
    if (entry.error || entry.status !== 200 || !entry.base64 || !contentType.startsWith('image/')) {
      resolve(null);
      continue;
    }
    const buffer = Buffer.from(entry.base64, 'base64');
    if (!buffer.length || buffer.length > 2 * 1024 * 1024) {
      resolve(null);
      continue;
    }
    const record = { buffer, contentType, timestamp: Date.now() };
    imageCache.set(entry.url, record);
    resolve(record);
  }

  for (const [url, resolve] of batch) {
    if (!seen.has(url)) resolve(null);
  }

  while (imageCache.size > MAX_IMAGE_ENTRIES) {
    imageCache.delete(imageCache.keys().next().value);
  }
}

/**
 * Fetch one image through the Chrome-impersonating bridge.
 * Concurrent callers are coalesced so a grid of player photos is one spawn.
 */
export async function fetchImage(url) {
  const cached = imageCache.get(url);
  if (cached && Date.now() - cached.timestamp < IMAGE_TTL) return cached;

  return new Promise((resolve) => {
    imageQueue.set(url, resolve);
    if (!imageTimer) imageTimer = setTimeout(flushImageQueue, 25);
  });
}
