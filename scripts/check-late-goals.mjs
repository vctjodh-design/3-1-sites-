/**
 * Score the Late goals tab against the stored record.
 *
 * For each past date the script takes the card the tab lists (default 16) and
 * reads the real full-time and half-time scores of those fixtures:
 *
 *   no 0-0     the match did not finish 0-0
 *   late 2+    the second half had two goals or more
 *   both       both of the above, which is the card's target
 *
 * Each measure is compared with the whole date, so a card that lists the same
 * share as every other match on the day has added nothing.
 *
 * The card's own expected rates are also averaged and printed beside the real
 * rates, so a card can be seen to be too bold or too shy.
 *
 * Usage: node scripts/check-late-goals.mjs [days] [dates]
 */
import { getDb } from '../lib/storage.js';
import { evidenceCard, PICKS } from '../lib/goalEvidence.js';

const days = Math.max(1, Number(process.argv[2]) || 21);
const dateCount = Math.max(1, Number(process.argv[3]) || 14);
const today = new Date().toISOString().slice(0, 10);
const from = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const pct = (n, d) => (d ? `${Math.round((n / d) * 1000) / 10}%` : '-');

const db = getDb();

/**
 * Real scores for one picked fixture, or null.
 *
 * A match with a full-time score but no half-time score can still be graded on
 * 0-0; it is left out of the 2+ second-half count only.
 */
function actual(pick) {
  const rows = db
    .prepare(
      `SELECT m.home_score AS hs, m.away_score AS as_,
              coalesce(json_extract(m.body, '$.halfTime.home'), f.ht_home) AS th,
              coalesce(json_extract(m.body, '$.halfTime.away'), f.ht_away) AS ta
         FROM matches m
         LEFT JOIN match_facts f ON f.match_key = m.key
        WHERE m.date = ?
          AND m.home = ? AND m.away = ?
        LIMIT 1`,
    )
    .all(pick.date, pick.home, pick.away);
  if (!rows.length) return null;
  const row = rows[0];
  if (row.hs === null || row.as_ === null) return null;
  const ft = Number(row.hs) + Number(row.as_);
  if (!Number.isFinite(ft)) return null;
  const hasHt = row.th !== null && row.ta !== null;
  const ht = hasHt ? Number(row.th) + Number(row.ta) : null;
  return {
    ft,
    ht,
    second: hasHt ? ft - ht : null,
    noZero: ft > 0,
    late2: hasHt ? ft - ht >= 2 : null,
  };
}

// Dates with enough finished fixtures to grade. Half-time is not required:
// a date can be graded on 0-0 alone.
const dateRows = db
  .prepare(
    `SELECT m.date, COUNT(*) AS n
       FROM matches m
      WHERE m.date < ? AND m.date >= ?
        AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL
      GROUP BY m.date
     HAVING n >= 15
      ORDER BY m.date DESC
      LIMIT ?`,
  )
  .all(today, from, dateCount);

const table = [];
const all = { ft: 0, noZero: 0, ht: 0, late2: 0, both: 0, expZero: 0, expLate: 0, expBoth: 0, picks: 0 };

for (const row of dateRows) {
  const card = evidenceCard(row.date, { limit: PICKS });
  const picks = card.picks || [];
  let ft = 0;
  let noZero = 0;
  let ht = 0;
  let late2 = 0;
  let both = 0;
  let expZero = 0;
  let expLate = 0;
  let expBoth = 0;
  const misses = [];

  for (const pick of picks) {
    expZero += Number(pick.avoidZero) || 0;
    expLate += Number(pick.loudSecond) || 0;
    expBoth += (Number(pick.avoidZero) || 0) * (Number(pick.loudSecond) || 0);
    const real = actual(pick);
    if (!real) continue;
    ft += 1;
    if (real.noZero) noZero += 1;
    if (real.late2 !== null) {
      ht += 1;
      if (real.late2) late2 += 1;
      if (real.noZero && real.late2) both += 1;
    }
    if (!real.noZero || real.late2 === false) {
      misses.push(
        `${pick.home} v ${pick.away} ` +
          `(${real.ft === 0 ? '0-0' : `FT ${real.ft}`}, 2nd ${real.second === null ? '?' : real.second})`,
      );
    }
  }

  // The whole date, for comparison. The same rule as the card: every stored
  // fixture with a full-time score.
  const whole = db
    .prepare(
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN ft > 0 THEN 1 ELSE 0 END) AS noZero,
              SUM(CASE WHEN ht IS NOT NULL THEN 1 ELSE 0 END) AS withHt,
              SUM(CASE WHEN ht IS NOT NULL AND ft - ht >= 2 THEN 1 ELSE 0 END) AS late2,
              SUM(CASE WHEN ht IS NOT NULL AND ft > 0 AND ft - ht >= 2 THEN 1 ELSE 0 END) AS both
         FROM (
           SELECT m.home_score + m.away_score AS ft,
                  coalesce(json_extract(m.body, '$.halfTime.home'), f.ht_home)
                  + coalesce(json_extract(m.body, '$.halfTime.away'), f.ht_away) AS ht
             FROM matches m
             LEFT JOIN match_facts f ON f.match_key = m.key
            WHERE m.date = ?
              AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL
         )`,
    )
    .get(row.date);

  const wholeN = Number(whole.n) || 0;
  const wholeHt = Number(whole.withHt) || 0;
  table.push({
    date: row.date,
    fixtures: row.n,
    listed: picks.length,
    ft,
    noZero,
    ht,
    late2,
    both,
    noZeroPct: pct(noZero, ft),
    late2Pct: pct(late2, ht),
    bothPct: pct(both, ht),
    dateNoZero: pct(Number(whole.noZero) || 0, wholeN),
    dateLate2: pct(Number(whole.late2) || 0, wholeHt),
    dateBoth: pct(Number(whole.both) || 0, wholeHt),
    expNoZero: pct(expZero, picks.length),
    expLate2: pct(expLate, picks.length),
    expBoth: pct(expBoth, picks.length),
    misses,
  });

  all.picks += picks.length;
  all.ft += ft;
  all.noZero += noZero;
  all.ht += ht;
  all.late2 += late2;
  all.both += both;
  all.expZero += expZero;
  all.expLate += expLate;
  all.expBoth += expBoth;
}

for (const e of table) {
  console.log(
    `${e.date}  listed ${String(e.listed).padStart(2)}  graded ${String(e.ft).padStart(2)}  ` +
      `no 0-0 ${String(e.noZero).padStart(2)} (${e.noZeroPct} vs date ${e.dateNoZero})  ` +
      `2H 2+ ${String(e.late2).padStart(2)} (${e.late2Pct} vs date ${e.dateLate2})  ` +
      `both ${String(e.both).padStart(2)} (${e.bothPct} vs date ${e.dateBoth})` +
      `   [card said no 0-0 ${e.expNoZero}, 2H 2+ ${e.expLate2}]`,
  );
  if (e.misses.length) {
    console.log(`  missed: ${e.misses.join('; ')}`);
  }
}

console.log('');
console.log(
  `all dates  listed ${all.picks}  graded ${all.ft}  ` +
    `no 0-0 ${all.noZero} (${pct(all.noZero, all.ft)})  ` +
    `2H 2+ ${all.late2} (${pct(all.late2, all.ht)})  ` +
    `both ${all.both} (${pct(all.both, all.ht)})`,
);
console.log(
  `card said  no 0-0 ${pct(all.expZero, all.picks)}  2H 2+ ${pct(all.expLate, all.picks)}  ` +
    `both ${pct(all.expBoth, all.picks)}`,
);
// A 0-0 finish cannot score after the break, so "both" always equals "2H 2+"
// once the half-time score is known. It is printed to show that the card's two
// targets are one target in practice.
console.log('note: both always equals 2H 2+, because a 0-0 finish has no goals after the break');
