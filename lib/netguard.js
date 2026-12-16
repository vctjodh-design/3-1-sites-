import { setTimeout as delay } from 'node:timers/promises';

/**
 * Shared outbound guard for every source we scrape.
 *
 * BetExplorer and its neighbours block clients that look like bots: bursts of
 * requests, one fixed user-agent, missing browser headers or retry storms. This
 * module makes the app behave like a careful browser instead:
 *
 *  - realistic Chrome/Firefox/Safari header sets, sticky per host and rotated
 *    as soon as a host starts pushing back;
 *  - per-host pacing (minimum gap + random jitter) and a hard concurrency cap,
 *    so a 30-date run never bursts a single site;
 *  - jittered exponential backoff on 403/429/5xx, honouring Retry-After;
 *  - a per-host cooldown (circuit breaker) after repeated blocks, so the app
 *    pauses a site instead of hammering it into a longer ban;
 *  - optional proxy rotation through PROXY_URLS (comma separated). StatsHub and
 *    Soccerway get the same list through the curl_cffi bridge.
 *
 * All scraping code should use requestText/requestJson/requestBuffer rather
 * than calling fetch directly.
 */

const ACCEPT = {
  html: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  json: 'application/json, text/javascript, */*; q=0.01',
  image: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
};

const PROFILES = [
  {
    label: 'chrome-win',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    ch: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    chUaFull: '"Chromium";v="131", "Google Chrome";v="131", "Not_A Brand";v="24"',
    platform: '"Windows"',
    lang: 'en-GB,en;q=0.9',
  },
  {
    label: 'chrome-mac',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    ch: '"Chromium";v="130", "Google Chrome";v="130", "Not_A Brand";v="24"',
    chUaFull: '"Chromium";v="130", "Google Chrome";v="130", "Not_A Brand";v="24"',
    platform: '"macOS"',
    lang: 'en-GB,en;q=0.8',
  },
  {
    label: 'firefox-win',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
    ch: null,
    chUaFull: null,
    platform: '"Windows"',
    lang: 'en-GB,en;q=0.5',
  },
  {
    label: 'safari-mac',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
    ch: null,
    chUaFull: null,
    platform: '"macOS"',
    lang: 'en-GB,en;q=0.9',
  },
];

const HOST_BUDGETS = {
  'www.betexplorer.com': { gap: 550, jitter: 350, concurrency: 3 },
  'cci.betexplorer.com': { gap: 250, jitter: 200, concurrency: 4 },
  '2034.flashscore.ninja': { gap: 800, jitter: 400, concurrency: 2 },
  'www.statshub.com': { gap: 700, jitter: 400, concurrency: 2 },
  default: { gap: 700, jitter: 350, concurrency: 2 },
};

const BLOCK_STATUS = new Set([403, 405, 418, 429, 503, 520, 521, 522, 523, 524, 1015, 1020]);
const MAX_COOLDOWN_MS = 120 * 1000;
const PROFILE_TTL = 10 * 60 * 1000;

const hosts = new Map();

function hostState(host) {
  let state = hosts.get(host);
  if (!state) {
    state = {
      active: 0,
      waiters: [],
      lastAt: 0,
      blocks: 0,
      cooldownUntil: 0,
      profileIndex: Math.floor(Math.random() * PROFILES.length),
      profileSince: Date.now(),
      lastStatus: null,
    };
    hosts.set(host, state);
  }
  return state;
}

function budgetFor(host) {
  return HOST_BUDGETS[host] || HOST_BUDGETS.default;
}

function proxyList() {
  return String(process.env.PROXY_URLS || process.env.PROXIES || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => /^https?:\/\//.test(entry));
}

const proxyState = { loaded: false, agents: [], index: 0, warned: false };

async function dispatcherFor() {
  const list = proxyList();
  if (!list.length) return null;
  if (!proxyState.loaded) {
    proxyState.loaded = true;
    try {
      const { ProxyAgent } = await import('undici');
      proxyState.agents = list.map((url) => new ProxyAgent(url));
    } catch {
      if (!proxyState.warned) {
        proxyState.warned = true;
        console.warn('[netguard] PROXY_URLS is set but the "undici" package is missing; using direct connections.');
      }
    }
  }
  if (!proxyState.agents.length) return null;
  proxyState.index = (proxyState.index + 1) % proxyState.agents.length;
  return proxyState.agents[proxyState.index];
}

function currentProfile(state) {
  if (Date.now() - state.profileSince > PROFILE_TTL) {
    state.profileIndex = (state.profileIndex + 1) % PROFILES.length;
    state.profileSince = Date.now();
  }
  return PROFILES[state.profileIndex % PROFILES.length];
}

function rotateProfile(state) {
  state.profileIndex = (state.profileIndex + 1) % PROFILES.length;
  state.profileSince = Date.now();
  return PROFILES[state.profileIndex];
}

function buildHeaders(host, accept, extra, referer, state) {
  const profile = currentProfile(state);
  const sameSite = referer ? new URL(referer).hostname === host : true;
  const headers = {
    'User-Agent': profile.ua,
    Accept: ACCEPT[accept] || ACCEPT.html,
    'Accept-Language': profile.lang,
    'Accept-Encoding': 'gzip, deflate, br',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'Sec-Fetch-Dest': accept === 'image' ? 'image' : 'empty',
    'Sec-Fetch-Mode': sameSite ? 'same-origin' : 'cors',
    'Sec-Fetch-Site': sameSite ? 'same-origin' : 'cross-site',
    'Upgrade-Insecure-Requests': '1',
  };
  if (profile.ch) {
    headers['Sec-Ch-Ua'] = profile.ch;
    headers['Sec-Ch-Ua-Mobile'] = '?0';
    headers['Sec-Ch-Ua-Platform'] = profile.platform;
  }
  if (referer) headers.Referer = referer;
  return { ...headers, ...extra };
}

async function acquire(host) {
  const state = hostState(host);
  const budget = budgetFor(host);
  if (state.active >= budget.concurrency) {
    await new Promise((resolve) => state.waiters.push(resolve));
  }
  state.active += 1;
  const earliest = Math.max(state.lastAt + budget.gap + Math.random() * budget.jitter, state.cooldownUntil);
  const wait = earliest - Date.now();
  if (wait > 0) await delay(wait);
  state.lastAt = Date.now();
  return state;
}

function release(host) {
  const state = hostState(host);
  state.active = Math.max(0, state.active - 1);
  const next = state.waiters.shift();
  if (next) next();
}

function backoffWait(attempt) {
  const base = Math.min(15000, 1200 * 2 ** attempt);
  return base + Math.random() * 800;
}

function noteBlocked(state) {
  state.blocks += 1;
  if (state.blocks >= 2) {
    const cooldown = Math.min(MAX_COOLDOWN_MS, 15000 * 2 ** (state.blocks - 2));
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + cooldown);
  }
  rotateProfile(state);
}

/**
 * One guarded request. Resolves with the response body already read, so the
 * host slot is released even if the caller stops reading.
 */
export async function requestRaw(url, options = {}) {
  const {
    accept = 'html',
    headers = {},
    referer = null,
    timeoutMs = 20000,
    retries = 2,
    method = 'GET',
    body = null,
  } = options;

  const host = new URL(url).hostname;
  let state = hostState(host);
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    state = await acquire(host);
    let response;
    let buffer;
    try {
      const dispatcher = await dispatcherFor();
      response = await fetch(url, {
        method,
        body,
        headers: buildHeaders(host, accept, headers, referer, state),
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        ...(dispatcher ? { dispatcher } : {}),
      });
      buffer = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt === retries) break;
      await delay(backoffWait(attempt));
      continue;
    } finally {
      release(host);
    }

    state.lastStatus = response.status;
    if (response.ok) {
      state.blocks = 0;
      return {
        ok: true,
        status: response.status,
        headers: response.headers,
        buffer,
        url: response.url,
      };
    }

    const blocked = BLOCK_STATUS.has(response.status);
    if (blocked) noteBlocked(state);
    lastError = new Error(`HTTP ${response.status} from ${host}`);
    lastError.statusCode = response.status;

    if (!blocked && response.status < 500) break;
    if (attempt === retries) break;

    const retryAfter = Number(response.headers.get('retry-after') || 0) * 1000;
    await delay(retryAfter > 0 ? retryAfter : backoffWait(attempt));
  }

  throw lastError || new Error(`Request to ${host} failed`);
}

export function requestText(url, options = {}) {
  return requestRaw(url, options).then((result) => ({ ...result, text: result.buffer.toString('utf8') }));
}

export async function requestJson(url, options = {}) {
  const result = await requestText(url, { accept: 'json', ...options });
  return { ...result, json: JSON.parse(result.text) };
}

export async function requestBuffer(url, options = {}) {
  return requestRaw(url, { accept: 'image', ...options });
}

/** Live view of pacing/cooldown state, for /api/net-status. */
export function netguardStatus() {
  return {
    proxies: proxyList().length,
    hosts: [...hosts.entries()].map(([host, state]) => ({
      host,
      inFlight: state.active,
      queued: state.waiters.length,
      consecutiveBlocks: state.blocks,
      cooldownSeconds: Math.max(0, Math.ceil((state.cooldownUntil - Date.now()) / 1000)),
      lastStatus: state.lastStatus,
      profile: currentProfile(state).label,
    })),
  };
}
