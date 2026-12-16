'use strict';

/**
 * One read-only assessment per request, whichever half of HTTP carries it.
 *
 * A phone-side HTTP tool has to pick a method before it knows what the read
 * needs: GET puts the shape in the URL, POST puts it in the body, and a client
 * that can only send one of them loses the other half. This module merges all
 * of it — query string, JSON body and an encoded `payload` — into a single
 * normalised request with `payload < body < query` precedence, and reports the
 * transport each field came from so the caller can see the splice.
 *
 * Nothing here writes. The only calls are the prediction readers, so an
 * assessment cannot store a fixture, delete a date or start a process job; that
 * is what makes the endpoint safe to hand to a browser extension.
 */

import { parseDateKey } from './betexplorer.js';
import { predictUpcoming, predictUpcomingDate } from './upcoming.js';

export const ASSESS_METHODS = 'GET, POST, OPTIONS, TRACE';

export const MARKETS = [
  {
    key: '1x2',
    label: '1X2',
    aliases: ['1x2', '1-x-2', 'result', 'outcome', 'match', 'h2h'],
  },
  {
    key: 'ou25',
    label: 'O/U 2.5',
    aliases: ['ou25', 'ou', 'o/u', 'over', 'under', 'goals', 'totals'],
  },
  {
    key: 'btts',
    label: 'BTTS',
    aliases: ['btts', 'both', 'both-teams-to-score', 'gg', 'btts-yes'],
  },
  {
    key: 'first_goal',
    label: 'First goal',
    aliases: ['first_goal', 'first-goal', 'firstgoal', 'timing', 'goal-timing', 'first'],
  },
];

/** A refusal the route can turn into a 400 with a fix in it. */
export class AssessError extends Error {
  constructor(message, hint = null) {
    super(message);
    this.name = 'AssessError';
    this.status = 400;
    this.hint = hint;
  }
}

function parseJson(text, where) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new AssessError(`${where} is not valid JSON: ${error.message}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AssessError(`${where} must be a JSON object, not ${Array.isArray(value) ? 'an array' : typeof value}.`);
  }
  return value;
}

/**
 * Read an encoded request out of one string.
 *
 * Three encodings are accepted because three tools send three things: a literal
 * JSON object (some request builders pass it straight through), base64url (the
 * one that survives a URL untouched) and percent-encoded JSON (what a GET that
 * was assembled by hand looks like). Express has already decoded the query once,
 * so percent-encoded JSON arrives here as plain JSON.
 */
export function decodeEnvelope(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new AssessError('`payload` is empty.');

  if (text.startsWith('{')) {
    return { fields: parseJson(text, 'payload'), encoding: 'json' };
  }

  const standard = text.replace(/-/g, '+').replace(/_/g, '/');
  const decoded = Buffer.from(standard, 'base64').toString('utf8').trim();
  if (decoded.startsWith('{')) {
    const urlSafe = text.includes('-') || text.includes('_');
    return { fields: parseJson(decoded, 'payload'), encoding: urlSafe ? 'base64url' : 'base64' };
  }

  throw new AssessError(
    '`payload` is neither a JSON object, base64url JSON, nor a percent-encoded JSON object.',
    `Try ?payload=${Buffer.from(JSON.stringify({ date: '2026-11-29', markets: ['1x2'] })).toString('base64url')}`,
  );
}

function asList(value) {
  if (Array.isArray(value)) return value.flatMap(asList);
  if (value === undefined || value === null || value === '') return [];
  return String(value)
    .split(/[\s,\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Market names, aliases and repeated parameters all collapse to keys. */
export function normalizeMarkets(value) {
  const wanted = asList(value);
  if (!wanted.length) return MARKETS.map((market) => market.key);
  const keys = [];
  for (const name of wanted) {
    const needle = name.toLowerCase();
    const match = MARKETS.find((market) => market.key === needle || market.aliases.includes(needle));
    if (!match) {
      throw new AssessError(
        `Unknown market "${name}".`,
        `Use one or more of: ${MARKETS.map((market) => market.key).join(', ')}.`,
      );
    }
    if (!keys.includes(match.key)) keys.push(match.key);
  }
  return keys;
}

function asRuns(value) {
  const runs = Number(value);
  return Number.isFinite(runs) && runs >= 200 ? Math.min(Math.round(runs), 5000) : null;
}

/**
 * Merge the three transports into one request.
 *
 * Precedence is payload, then body, then query: the URL is the last thing a
 * caller writes, so it is the most deliberate override. Every field keeps its
 * origin, which is what makes a combined request auditable rather than opaque.
 */
export function mergeRequest({ method = 'GET', query = {}, body = {} } = {}) {
  const sources = [];
  const layers = [];

  const queryFields = query && typeof query === 'object' ? query : {};
  const bodyFields = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  const envelope = queryFields.payload ?? bodyFields.payload ?? queryFields.envelope ?? bodyFields.envelope;
  if (envelope !== undefined && envelope !== null && String(envelope).trim()) {
    const decoded = decodeEnvelope(envelope);
    layers.push({ transport: 'payload', fields: decoded.fields });
    sources.push({ transport: 'payload', encoding: decoded.encoding, fields: Object.keys(decoded.fields) });
  }

  const bodyKeys = Object.keys(bodyFields).filter((name) => name !== 'payload' && name !== 'envelope');
  if (bodyKeys.length) {
    layers.push({ transport: 'body', fields: bodyFields });
    sources.push({ transport: 'body', fields: bodyKeys });
  }

  const queryKeys = Object.keys(queryFields).filter((name) => name !== 'payload' && name !== 'envelope');
  if (queryKeys.length) {
    layers.push({ transport: 'query', fields: queryFields });
    sources.push({ transport: 'query', fields: queryKeys });
  }

  const pick = (names) => {
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      for (const name of names) {
        const value = layers[index].fields[name];
        if (value !== undefined && value !== null && value !== '') {
          return { value, from: layers[index].transport, name };
        }
      }
    }
    return { value: undefined, from: null, name: null };
  };

  const date = pick(['date', 'day']);
  const keys = pick(['keys', 'key', 'fixtures']);
  const runs = pick(['runs', 'simulations']);
  const market = pick(['markets', 'market']);
  const format = pick(['format', 'shape']);

  const dateValue = date.value === undefined ? '' : String(date.value).trim();
  if (dateValue && !parseDateKey(dateValue)) {
    throw new AssessError(`"${dateValue}" is not a date.`, 'Use YYYY-MM-DD, for example 2026-11-29.');
  }

  const keyList = asList(keys.value);
  if (!dateValue && !keyList.length) {
    throw new AssessError(
      'Nothing to assess: no date and no fixture keys.',
      'Send ?date=YYYY-MM-DD, ?keys=<key>, a JSON body, or a base64url `payload` holding either. They can all be in the same request.',
    );
  }

  const shape = String(format.value ?? 'sheet').trim().toLowerCase();
  const normalisedFormat = shape === 'sheet' || shape === 'call'
    ? 'sheet'
    : shape === 'full'
      ? 'full'
      : null;
  if (!normalisedFormat) {
    throw new AssessError(`Unknown format "${shape}".`, 'Use format=sheet (the call sheet, the default) or format=full (the whole prediction).');
  }

  const request = {
    date: dateValue || null,
    keys: keyList,
    runs: asRuns(runs.value),
    markets: normalizeMarkets(market.value),
    format: normalisedFormat,
  };

  const origins = {};
  for (const [field, picked] of Object.entries({ date, keys, runs, markets: market, format })) {
    if (picked.from) origins[field] = picked.from;
  }

  return { method: String(method).toUpperCase(), request, origins, sources };
}

function readOf(served) {
  if (!served) return null;
  return {
    engine: served.source,
    model: served.model,
    p1: served.p1,
    pX: served.pX,
    p2: served.p2,
    over25: served.over25,
    btts: served.btts,
    expected_goals: served.expected_goals,
    lambda_home: served.lambda_home,
    lambda_away: served.lambda_away,
  };
}

function callOf(verdict, markets) {
  if (!verdict) return null;
  return {
    call: verdict.call,
    label: verdict.label,
    probability: verdict.probability,
    margin: verdict.margin,
    runner_up: verdict.runner_up,
    confidence: verdict.confidence,
    headline_market: verdict.headline_market,
    sentence: verdict.sentence,
    ticket: verdict.ticket,
    script: verdict.script,
    reliability: verdict.reliability,
    caveat: verdict.caveat,
    markets: (verdict.markets || []).filter((row) => markets.includes(row.market)),
  };
}

/**
 * The lean shape the read-only endpoint returns: the probabilities, the call on
 * each requested market, and nothing that needs a second request to interpret.
 */
export function shapeAssessment(prediction, request) {
  if (request.format === 'full') return prediction;
  return {
    key: prediction.key,
    date: prediction.date,
    time: prediction.time,
    league: prediction.league,
    country: prediction.country,
    home: prediction.home,
    away: prediction.away,
    read: readOf(prediction.served),
    call: callOf(prediction.verdict, request.markets),
  };
}

/** Run one merged request through the read-only readers and shape the answer. */
export function assessRequest(artifact, { method = 'GET', query = {}, body = {} } = {}) {
  const started = Date.now();
  const merged = mergeRequest({ method, query, body });
  const { request } = merged;

  const predictions = [];
  const missing = [];
  if (request.keys.length) {
    for (const key of request.keys) {
      const prediction = predictUpcoming(artifact, key, { runs: request.runs });
      if (prediction) predictions.push(prediction);
      else missing.push(key);
    }
  } else {
    const result = predictUpcomingDate(artifact, request.date, { runs: request.runs });
    predictions.push(...result.predictions);
    missing.push(...result.missing);
  }

  return {
    readOnly: true,
    endpoint: '/api/upcoming/assess',
    request_id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    method: merged.method,
    request,
    origins: merged.origins,
    sources: merged.sources,
    engine: predictions[0]?.served?.source ?? null,
    count: predictions.length,
    assessments: predictions.map((prediction) => shapeAssessment(prediction, request)),
    missing,
    elapsed_ms: Date.now() - started,
  };
}

/** What the endpoint can do, for OPTIONS /api/upcoming/assess and GET /api/methods. */
export function capability() {
  return {
    readOnly: true,
    endpoint: '/api/upcoming/assess',
    accepts: ['GET', 'POST'],
    combined:
      'Send the query string and a JSON body in the same request. The fields merge with query > body > payload precedence, and `origins` reports which transport supplied each one, so one read can be assembled from both halves of HTTP.',
    transports: {
      query: '?date=YYYY-MM-DD&keys=<key>,<key>&runs=1500&markets=1x2,ou25,btts,first_goal&format=sheet',
      body: '{"date":"YYYY-MM-DD","markets":["1x2","ou25"]} — parsed as JSON whatever the method',
      payload: '?payload=<base64url JSON> — lets a GET carry the whole body inside the URL',
    },
    fields: {
      date: 'YYYY-MM-DD; scores every stored fixture on the date',
      keys: 'one or more fixture keys, comma or repeated parameter',
      markets: `any of ${MARKETS.map((market) => market.key).join(', ')} (default: all four)`,
      runs: 'simulation runs, 200–5000; below 200 falls back to the engine default',
      format: 'sheet (call sheet, default) or full (the whole prediction)',
    },
    methods: {
      GET: 'read; the shape may come from the query string or `payload`',
      POST: 'read; the shape may come from the body, the query string, or both',
      OPTIONS: 'returns this document with the Allow header',
      TRACE: 'echoes the request without running it',
      CONNECT: 'refused — this is an application API, not a proxy tunnel',
    },
    siblings: {
      predict: 'POST /api/upcoming/predict — the same read with a body only',
      fixtures: 'GET /api/upcoming?date=YYYY-MM-DD — the stored card for a date',
    },
    writes: 'None. These routes cannot store, delete or start a process job.',
  };
}
