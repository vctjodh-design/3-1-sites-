/**
 * The feature layer behind the Unexpected outcomes tab.
 *
 * Every value the outcome models read is a number. That includes the board:
 * the 1X2, over/under-2.5 and BTTS prices are converted to probabilities with
 * the bookmaker margin removed (proportional de-vig), so a `1.85` never reaches
 * a model as a price — only as the chance it implies. Where a two-sided board is
 * stored (the upcoming fixture table keeps both sides) the pair is normalised
 * against itself; where only one side was captured the margin measured on the
 * 1X2 board is removed from it.
 *
 * Everything textual is encoded too: the competition and country are hashed
 * into fixed buckets (each bucket a 0/1 column, so the models can learn that a
 * league's matches behave differently), cups are flagged, and kick-off time is
 * written as sin/cos so 23:00 sits next to 00:00 instead of at the far end of a
 * line.
 *
 * Building on lib/labFeatures.js keeps the leak rule in one place: the team,
 * league and head-to-head state only ever contains matches dated strictly
 * earlier than the fixture.
 */
import { featuresFor } from './labFeatures.js';

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** FNV-1a, so a competition always lands in the same bucket. */
export function bucketOf(text, n) {
  const s = String(text || '').toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % n;
}

const clampUnit = (v) => Math.min(0.99, Math.max(0.01, v));

/**
 * Odds -> the probability they actually imply.
 *
 * `under` and `bttsNo` are optional: the historical odds table stores only the
 * over/BTTS-yes side, in which case the board's own margin is taken out.
 */
export function marketProbs(row) {
  const oh = num(row.oh);
  const od = num(row.od);
  const oa = num(row.oa);
  let p1 = null;
  let pX = null;
  let p2 = null;
  let margin = num(row.marg);
  if (oh > 1 && od > 1 && oa > 1) {
    const s = 1 / oh + 1 / od + 1 / oa;
    p1 = 1 / oh / s;
    pX = 1 / od / s;
    p2 = 1 / oa / s;
    if (margin === null) margin = s - 1;
  }

  const pair = (a, b) => {
    if (a > 1 && b > 1) {
      const s = 1 / a + 1 / b;
      return [clampUnit(1 / a / s), clampUnit(1 / b / s)];
    }
    return [null, null];
  };
  const one = (price) => {
    if (!(price > 1)) return null;
    return clampUnit(1 / price / (1 + Math.max(0, margin ?? 0.05)));
  };

  const o25 = num(row.o25);
  const u25 = num(row.under25 ?? row.u25);
  let [over, under] = pair(o25, u25);
  if (over === null && one(o25) !== null) {
    over = one(o25);
    under = clampUnit(1 - over);
  }

  const bttsYesPrice = num(row.btts);
  const bttsNoPrice = num(row.bttsNo ?? row.no_btts);
  let [bttsYes, bttsNo] = pair(bttsYesPrice, bttsNoPrice);
  if (bttsYes === null && one(bttsYesPrice) !== null) {
    bttsYes = one(bttsYesPrice);
    bttsNo = clampUnit(1 - bttsYes);
  }

  return {
    p1,
    pX,
    p2,
    over,
    under,
    bttsYes,
    bttsNo,
    margin,
    has1x2: p1 !== null,
    hasOu: over !== null,
    hasBtts: bttsYes !== null,
  };
}

const CUP = /cup|copa|coupe|trophy|supercup|super copa|pokal|beker|taca|taça|kupa|kupa|play-?off/i;

// lib/labFeatures.js also lists the one-sided boards as raw implied (1 / price),
// which still contains the bookmaker margin. The outcome models never read a
// price that has not had the margin taken out, so those three are dropped and
// replaced by the fair columns below.
const RAW_PRICE = new Set(['o25_price', 'btts_price', 'o15_price']);

/** Pre-match features for one fixture, with the text and the board encoded. */
export function outcomeFeaturesFor(S, row) {
  const out = featuresFor(S, row).filter((f) => !(f.kind === 'market' && RAW_PRICE.has(f.name)));
  const add = (name, label, kind, value) => {
    out.push({ name, label, kind, value: num(value) });
  };
  const m = marketProbs(row);

  add('p_over25_fair', 'Closing price: over-2.5 probability (margin removed)', 'market', m.over);
  add('p_under25_fair', 'Closing price: under-2.5 probability (margin removed)', 'market', m.under);
  add('p_btts_yes_fair', 'Closing price: BTTS-yes probability (margin removed)', 'market', m.bttsYes);
  add('p_btts_no_fair', 'Closing price: BTTS-no probability (margin removed)', 'market', m.bttsNo);
  add('p_lambda_market', 'Closing price: goals per match implied by the over-2.5 board', 'market',
    m.over === null ? null : (() => {
      // Invert the Poisson total-goals line: find the rate whose P(3+) equals the price.
      let lo = 0.2;
      let hi = 6;
      for (let i = 0; i < 30; i += 1) {
        const mid = (lo + hi) / 2;
        const p = 1 - Math.exp(-mid) * (1 + mid + (mid * mid) / 2);
        if (p < m.over) lo = mid; else hi = mid;
      }
      return (lo + hi) / 2;
    })());
  add('price_1x2', 'Closing 1X2 board present', 'market', m.has1x2 ? 1 : 0);
  add('price_ou', 'Closing over-2.5 board present', 'market', m.hasOu ? 1 : 0);
  add('price_btts', 'Closing BTTS board present', 'market', m.hasBtts ? 1 : 0);

  // Calendar: kick-off is pre-match information like any other.
  const time = String(row.time || '');
  const hour = /^\d{1,2}:\d{2}/.test(time) ? Number(time.slice(0, 2)) + Number(time.slice(3, 5)) / 60 : null;
  add('kickoff_sin', 'Kick-off hour (sine)', 'calendar', hour === null ? null : Math.sin((2 * Math.PI * hour) / 24));
  add('kickoff_cos', 'Kick-off hour (cosine)', 'calendar', hour === null ? null : Math.cos((2 * Math.PI * hour) / 24));
  const day = row.date ? new Date(`${row.date}T00:00:00Z`).getUTCDay() : null;
  add('weekday', 'Day of the week (0 = Sunday)', 'calendar', day === null ? null : day / 6);

  // Competition and country as fixed 0/1 columns: the model can learn that a
  // division's matches behave differently without ever seeing a name.
  const lb = row.league ? bucketOf(row.league, 12) : -1;
  for (let i = 0; i < 12; i += 1) add(`league_bucket_${i}`, `Competition bucket ${i + 1}`, 'text', lb === i ? 1 : 0);
  const cb = row.country ? bucketOf(row.country, 8) : -1;
  for (let i = 0; i < 8; i += 1) add(`country_bucket_${i}`, `Country bucket ${i + 1}`, 'text', cb === i ? 1 : 0);
  add('is_cup', 'Cup or play-off competition', 'text', CUP.test(String(row.league || '')) ? 1 : 0);
  add('league_name_length', 'Competition-name length (encoded text)', 'text',
    row.league ? String(row.league).length / 30 : null);

  return out;
}
