#!/usr/bin/env node
/**
 * Fill match_facts for archive rows that were stored without them.
 *
 * The bulk archive lane writes `matches` (score, teams, league) but the deep
 * pipeline is what normally writes `match_facts`. When a date is fetched only
 * through the archive, the evidence pass therefore cannot see its teams at all.
 *
 * Only what the archive actually knows is written: final score, status, teams.
 * Half-time, referee and first-goal minute stay NULL rather than being guessed.
 */
import Database from 'better-sqlite3';
import { resolveFixtureTeams } from '../lib/teamNames.js';

const db = new Database('data/history.sqlite');
const missing = db
  .prepare(`select m.key, m.date, m.league, m.home, m.away, m.home_score, m.away_score
            from matches m left join match_facts f on f.match_key = m.key
            where f.match_key is null and m.home_score is not null and m.away_score is not null
            order by m.date`)
  .all();

if (!missing.length) {
  console.log('every stored match already has facts');
  process.exit(0);
}

const insert = db.prepare(`
  INSERT INTO match_facts (match_key, competition_id, season_id, home_team_id, away_team_id, kickoff_utc,
    kickoff_estimated, venue, venue_city, attendance, referee, status, ht_home, ht_away, ft_home, ft_away,
    et_home, et_away, pens_home, pens_away, extra_time, shootout, first_goal_minute, first_goal_side,
    source_result, fetched_at, written_at)
  VALUES (@match_key, NULL, NULL, @home_team_id, @away_team_id, NULL,
    1, NULL, NULL, NULL, NULL, 'finished', NULL, NULL, @ft_home, @ft_away,
    NULL, NULL, NULL, NULL, 0, 0, NULL, NULL,
    'archive-backfill', @now, @now)
`);

let written = 0;
let unresolved = 0;
const tx = db.transaction(() => {
  for (const m of missing) {
    const resolved = resolveFixtureTeams(db, m.key, m.home, m.away) || {};
    if (!resolved.home || !resolved.away) {
      unresolved += 1;
      continue;
    }
    insert.run({
      match_key: m.key,
      home_team_id: resolved.home,
      away_team_id: resolved.away,
      ft_home: Number(m.home_score),
      ft_away: Number(m.away_score),
      now: new Date().toISOString(),
    });
    written += 1;
  }
});
tx();

console.log(`matches without facts: ${missing.length} · facts written: ${written} · teams unresolved: ${unresolved}`);
const after = db
  .prepare(`select m.date, count(*) n, sum(f.match_key is not null) facts
            from matches m left join match_facts f on f.match_key = m.key
            where m.date >= date('now', '-7 day') group by m.date order by m.date`)
  .all();
console.log(JSON.stringify(after));
