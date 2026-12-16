// Run the reality ensemble over dates and print what it would have put on the
// card, graded against the stored record.
//
//   node scripts/ensemble-dates.mjs                 last ten stored dates with odds
//   node scripts/ensemble-dates.mjs 2026-11-22 ...  named dates
//   node scripts/ensemble-dates.mjs --live          stored fixtures still unplayed
//
// Prices are read here and only here: to decide whether a simulated selection is
// being offered above what the model thinks it is worth, and to score what the
// card returned.

import Database from 'better-sqlite3';
import { buildRows, simulate, pricedCandidates, composeCard, loadModel, liveRow } from '../lib/ensemble.js';
import { listUpcoming } from '../lib/upcoming.js';
import { resolveFixtureTeams } from '../lib/teamNames.js';

const pct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—');
const money = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—');

function loadOdds() {
  const db = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
  try {
    const out = new Map();
    for (const r of db
      .prepare(
        `select match_key, home, draw, away, over15, over25, over35, btts
         from odds_snapshots where phase = 'close'`
      )
      .all()) {
      out.set(r.match_key, r);
    }
    return out;
  } finally {
    db.close();
  }
}

function cardFor(rows, model, odds, { minEdge, minPrice }) {
  const candidates = [];
  for (const row of rows) {
    const sim = simulate(model, row);
    if (!sim) continue;
    for (const c of pricedCandidates(row, sim, odds.get(row.key))) {
      if (c.price >= minPrice && c.edge >= minEdge) candidates.push(c);
    }
  }
  return composeCard(candidates);
}

function grade(picks) {
  const settled = picks.filter((p) => p.hit !== null);
  const hits = settled.filter((p) => p.hit).length;
  const staked = settled.length;
  const returned = settled.reduce((s, p) => s + (p.hit ? p.price : 0), 0);
  return {
    picks: picks.length,
    settled: staked,
    hits,
    hitRate: staked ? hits / staked : null,
    roi: staked ? (returned - staked) / staked : null,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const live = args.includes('--live');
  const named = args.filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
  const model = loadModel();
  const minEdge = model.minEdge ?? 0.1;
  const minPrice = model.minPrice ?? 2.0;

  console.log(`model trained through ${model.trainedThrough}  minEdge ${pct(minEdge)}  minPrice ${minPrice.toFixed(2)}`);
  const { rows, teams, leagueMeans, globalMean } = buildRows();

  if (live) {
    const db = new Database('data/history.sqlite', { readonly: true, fileMustExist: true });
    const dates = named.length ? named : [...new Set(db.prepare('select distinct date from upcoming_fixtures order by date').all().map((r) => r.date))];
    let total = 0;
    for (const date of dates) {
      const fixtures = listUpcoming(date);
      if (!fixtures.length) {
        console.log(`\n${date}: no stored fixtures`);
        continue;
      }
      const picks = [];
      let noEvidence = 0;
      let noPrice = 0;
      for (const fixture of fixtures) {
        const resolved = resolveFixtureTeams(db, fixture.key, fixture.home, fixture.away);
        if (!resolved.home || !resolved.away) {
          noEvidence += 1;
          continue;
        }
        const row = liveRow(teams, fixture, resolved, leagueMeans, globalMean);
        if (!row) {
          noEvidence += 1;
          continue;
        }
        const sim = simulate(model, row);
        if (!sim) {
          noEvidence += 1;
          continue;
        }
        // Only 1X2 is stored for fixtures that have not kicked off, so the live
        // card can price a match result but not a goals line.
        const odds = fixture.price
          ? { home: fixture.price.home, draw: fixture.price.draw, away: fixture.price.away }
          : null;
        if (!odds) noPrice += 1;
        for (const c of pricedCandidates(row, sim, odds)) {
          if (c.price >= minPrice && c.edge >= minEdge) picks.push({ ...c, time: fixture.time });
        }
      }
      const card = composeCard(picks);
      total += card.picks.length;
      console.log(`\n${date}  (${fixtures.length} fixtures, ${noEvidence} without enough evidence, ${noPrice} without a price)`);
      if (!card.picks.length) {
        console.log('  no selection cleared the edge at a price of 2.00 or better');
        continue;
      }
      for (const p of card.picks) {
        console.log(
          `  ${String(p.time || '').padEnd(5)} ${p.home} v ${p.away}  ${p.label} @ ${p.price.toFixed(2)}  ` +
            `model ${pct(p.prob)}  edge ${pct(p.edge)}  exec ${pct(p.execution)}  top score ${p.score}`
        );
      }
      console.log(`  ${card.picks.length} picks${card.short ? ' (short of ten)' : ''}`);
    }
    db.close();
    console.log(`\ntotal priced picks across those dates: ${total}`);
    return;
  }

  const odds = loadOdds();
  let dates = named;
  if (!dates.length) {
    const withOdds = rows.filter((r) => odds.has(r.key));
    const byDate = [...new Set(withOdds.map((r) => r.date))];
    dates = byDate.slice(-10);
  }

  let allPicks = 0;
  let allHits = 0;
  let allStaked = 0;
  let allReturned = 0;
  const perDate = [];

  for (const date of dates) {
    const rowsForDate = rows.filter((r) => r.date === date);
    if (!rowsForDate.length) {
      console.log(`\n${date}: no settled matches on file`);
      continue;
    }
    const card = cardFor(rowsForDate, model, odds, { minEdge, minPrice });
    const g = grade(card.picks);
    perDate.push({ date, ...g });
    allPicks += g.picks;
    allHits += g.hits;
    allStaked += g.settled;
    allReturned += card.picks.filter((p) => p.hit).reduce((s, p) => s + p.price, 0);
    console.log(`\n${date}  ${rowsForDate.length} matches  ->  ${g.picks} picks  hit ${g.hits}/${g.settled} (${pct(g.hitRate)})  flat ROI ${money(g.roi)}`);
    for (const p of card.picks) {
      console.log(
        `  ${p.hit ? 'WIN ' : 'lost'}  ${p.home} v ${p.away}  ${p.label} @ ${p.price.toFixed(2)}  ` +
          `edge ${pct(p.edge)}  exec ${pct(p.execution)}  score ${p.score}`
      );
    }
  }

  console.log('\n=================================================');
  console.log(`dates ${perDate.length}   picks ${allPicks}   ${(allPicks / Math.max(perDate.length, 1)).toFixed(1)}/date`);
  console.log(`hit ${allHits}/${allStaked} = ${pct(allStaked ? allHits / allStaked : null)}   flat ROI ${money(allStaked ? (allReturned - allStaked) / allStaked : null)}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
