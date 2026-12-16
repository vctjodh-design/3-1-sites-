#!/usr/bin/env node
/**
 * Re-score stored matches that went to extra time on their 90-minute result.
 *
 *   node scripts/fix-extra-time.mjs           # report only
 *   node scripts/fix-extra-time.mjs --apply   # rewrite the rows
 *
 * A knockout tie that finished 0-0 and was won in extra time is a draw for every
 * market here, but the sources publish the score after extra time, so rows
 * stored before lib/regulation.js existed carry the wrong score and label. This
 * script rebuilds the 90-minute score from the stored half scores (or, failing
 * that, by removing the goals logged after 90), writes it to `matches`, keeps
 * the score after extra time in `match_facts` and the record body as the
 * reference, re-derives the explanation, and reports the derived stores that
 * still reflect the old result.
 *
 * Re-runnable: a row that already carries `extraTime` is left alone.
 */
import D from 'better-sqlite3';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRegulation } from '../lib/regulation.js';
import { buildExplanation } from '../lib/reason.js';
import { PAYLOAD_KEYS } from '../lib/storage.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB_FILE = process.env.HISTORY_SQLITE_FILE || path.join(HERE, '..', 'data', 'history.sqlite');
const APPLY = process.argv.includes('--apply');

const db = new D(DB_FILE);

function outcomeOf(score) {
  const home = Number(score?.home);
  const away = Number(score?.away);
  if (!Number.isFinite(home) || !Number.isFinite(away)) return null;
  return home > away ? '1' : home === away ? 'X' : '2';
}

function parse(text) {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

const rows = db
  .prepare(
    `SELECT m.key, m.date, m.home, m.away, m.league, m.outcome, m.home_score, m.away_score, m.body,
            m.has_explanation, p.body AS payload
       FROM matches m
       LEFT JOIN match_payloads p ON p.key = m.key
      WHERE p.body LIKE '%"Extra Time"%'
         OR m.body LIKE '%"Extra Time"%'
         OR EXISTS (
              SELECT 1 FROM match_events e
               WHERE e.match_key = m.key
                 AND (e.minute > 90 OR lower(coalesce(e.half, '')) LIKE '%extra%')
            )
      ORDER BY m.date, m.key`,
  )
  .all();

const changed = [];
const unknown = [];
const fixed = [];

for (const row of rows) {
  const spine = parse(row.body);
  const payload = parse(row.payload);
  if (spine.extraTime) {
    fixed.push(row);
    continue;
  }
  const events = { ...(payload.matchEvents || {}), ...(spine.matchEvents || {}) };
  const resolved = resolveRegulation({
    finalScore: { home: row.home_score, away: row.away_score },
    halves: events.halves || [],
    goals: events.goals || [],
    statusLabel: spine.status,
  });
  if (!resolved.extraTime) continue;
  if (!resolved.regulationKnown || !resolved.score) {
    unknown.push({ row, resolved });
    continue;
  }
  const regulation = resolved.score;
  const outcome = outcomeOf(regulation);
  const alreadyRight =
    Number(row.home_score) === regulation.home &&
    Number(row.away_score) === regulation.away &&
    row.outcome === outcome;
  changed.push({ row, payload, spine, resolved, regulation, outcome, alreadyRight });
}

console.log(
  `${rows.length} extra-time candidate(s) · ${changed.length} to re-score · ${unknown.length} without a 90-minute score · ${fixed.length} already fixed`,
);

for (const entry of changed.slice(0, 40)) {
  const { row, resolved, regulation, outcome, alreadyRight } = entry;
  console.log(
    `  ${row.date} ${row.home} vs ${row.away}: 90' ${regulation.home}-${regulation.away} (${outcome})`
      + ` · ${resolved.label} ${resolved.final?.home ?? '?'}-${resolved.final?.away ?? '?'}`
      + ` · stored ${row.home_score}-${row.away_score} (${row.outcome || '—'})${alreadyRight ? ' · score already right' : ''}`,
  );
}

for (const entry of unknown) {
  const { row, resolved } = entry;
  console.log(
    `  unrecoverable ${row.date} ${row.home} vs ${row.away}: ${resolved.label}`
      + ` final ${resolved.final?.home ?? '?'}-${resolved.final?.away ?? '?'} but no half scores or post-90 goals`,
  );
}

if (!APPLY) {
  console.log('\nReport only. Re-run with --apply to rewrite these rows.');
  db.close();
  process.exit(0);
}

const writeMatch = db.prepare(
  `UPDATE matches SET home_score = ?, away_score = ?, outcome = ?, body = ?, has_explanation = ? WHERE key = ?`,
);
const writeFacts = db.prepare(
  `UPDATE match_facts SET ft_home = ?, ft_away = ?, et_home = ?, et_away = ?, extra_time = 1, shootout = ?, status = ? WHERE match_key = ?`,
);
const writeScoring = db.prepare(
  `UPDATE match_scoring SET outcome = ?, goals_home = ?, goals_away = ? WHERE match_key = ?`,
);
const writeTeam = db.prepare(
  `UPDATE team_match_stats SET goals_for = ?, goals_against = ?, result = ? WHERE match_key = ? AND is_home = ?`,
);

const apply = db.transaction(() => {
  for (const entry of changed) {
    const { row, payload, spine, resolved, regulation, outcome } = entry;
    const updated = {
      ...spine,
      homeScore: regulation.home,
      awayScore: regulation.away,
      outcome,
      status: resolved.label,
      extraTime: {
        label: resolved.label,
        score: resolved.final,
        shootout: resolved.shootout,
        regulationKnown: true,
      },
    };
    // Rebuild the explanation from the corrected record so its headline and
    // market read cannot keep claiming the old winner.
    const merged = { ...updated, ...payload };
    merged.explanation = buildExplanation(merged);
    const body = { ...merged, explanation: merged.explanation };
    for (const key of PAYLOAD_KEYS) delete body[key];
    writeMatch.run(
      regulation.home,
      regulation.away,
      outcome,
      JSON.stringify(body),
      body.explanation ? 1 : 0,
      row.key,
    );
    writeFacts.run(
      regulation.home,
      regulation.away,
      resolved.final?.home ?? null,
      resolved.final?.away ?? null,
      resolved.shootout ? 1 : 0,
      resolved.label.toLowerCase(),
      row.key,
    );
    writeScoring.run(outcome, regulation.home, regulation.away, row.key);
    const homeResult = regulation.home > regulation.away ? 'w' : regulation.home === regulation.away ? 'd' : 'l';
    const awayResult = regulation.home > regulation.away ? 'l' : regulation.home === regulation.away ? 'd' : 'w';
    writeTeam.run(regulation.home, regulation.away, homeResult, row.key, 1);
    writeTeam.run(regulation.away, regulation.home, awayResult, row.key, 0);
  }
});
apply();

const keys = changed.map((entry) => entry.row.key);
const stale = {};
if (keys.length) {
  const marks = keys.map(() => '?').join(',');
  for (const table of ['match_features', 'match_ratings', 'match_predictions', 'match_state', 'team_windows', 'player_windows', 'match_lineup_features']) {
    const column = table === 'match_state' || table === 'team_windows' || table === 'player_windows' || table === 'match_lineup_features' ? 'match_key' : 'key';
    try {
      stale[table] = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${marks})`).get(...keys).n;
    } catch {
      stale[table] = null;
    }
  }
}
console.log(`\nrewrote ${changed.length} match(es).`);
console.log(`derived rows still built on the old result: ${Object.entries(stale).map(([table, n]) => `${table}=${n ?? '?'}`).join(' ')}`);
console.log('Re-run the derive step for the affected dates to rebuild features, ratings, windows and predictions.');
db.close();
