// Import the xgabora/Club-Football-Match-Data CSV into the history database.
//
// The CSV holds 238k+ finished matches from 2000 to 2026 across 39 divisions,
// with full-time and half-time scores, Elo, form and 1X2 odds. This script maps
// each row to the app's stored record shape and writes it with the same
// upsert the collector uses, so the Database tab, the feature build and the
// last-7 rule can read the rows without a special path.
//
// A row whose fixture (date + teams) is already stored is skipped: a scraped
// record carries an explanation, layers and events, and a thin import must not
// replace it.
//
//   node scripts/import-club-football.mjs                 (full file)
//   node scripts/import-club-football.mjs --limit 5000    (first rows only)
//   node scripts/import-club-football.mjs --dry           (count, write nothing)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb, upsertRecords, fixtureFingerprint } from '../lib/storage.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const FILE = path.join(ROOT, 'data', 'raw', 'club-football-match-data', 'data', 'Matches.csv');
const BATCH = 500;

const DIVISIONS = {
  E0: ['England', 'Premier League'],
  E1: ['England', 'Championship'],
  E2: ['England', 'League One'],
  E3: ['England', 'League Two'],
  EC: ['England', 'National League'],
  SC0: ['Scotland', 'Premiership'],
  SC1: ['Scotland', 'Championship'],
  SC2: ['Scotland', 'League One'],
  SC3: ['Scotland', 'League Two'],
  D1: ['Germany', 'Bundesliga'],
  D2: ['Germany', '2. Bundesliga'],
  SP1: ['Spain', 'La Liga'],
  SP2: ['Spain', 'Segunda División'],
  I1: ['Italy', 'Serie A'],
  I2: ['Italy', 'Serie B'],
  F1: ['France', 'Ligue 1'],
  F2: ['France', 'Ligue 2'],
  N1: ['Netherlands', 'Eredivisie'],
  B1: ['Belgium', 'First Division A'],
  P1: ['Portugal', 'Primeira Liga'],
  T1: ['Turkey', 'Süper Lig'],
  G1: ['Greece', 'Super League'],
  AUT: ['Austria', 'Bundesliga'],
  ARG: ['Argentina', 'Primera División'],
  BRA: ['Brazil', 'Série A'],
  CHN: ['China', 'Super League'],
  DEN: ['Denmark', 'Superliga'],
  FIN: ['Finland', 'Veikkausliiga'],
  IRL: ['Ireland', 'Premier Division'],
  JAP: ['Japan', 'J1 League'],
  MEX: ['Mexico', 'Liga MX'],
  NOR: ['Norway', 'Eliteserien'],
  POL: ['Poland', 'Ekstraklasa'],
  ROM: ['Romania', 'Liga I'],
  RUS: ['Russia', 'Premier League'],
  SUI: ['Switzerland', 'Super League'],
  SWE: ['Sweden', 'Allsvenskan'],
  USA: ['USA', 'MLS'],
};

/** Split one CSV line. Handles quoted fields and doubled quotes inside them. */
function splitCsv(line) {
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(field);
      field = '';
    } else field += ch;
  }
  out.push(field);
  return out;
}

function slug(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

const num = (value) => {
  const n = Number(String(value ?? '').trim());
  return Number.isFinite(n) && String(value ?? '').trim() !== '' ? n : null;
};

function outcomeOf(home, away) {
  if (home > away) return '1';
  if (home < away) return '2';
  return 'X';
}

/** Turn one CSV row into the stored record shape, or null when it is unusable. */
function toRecord(row) {
  const date = String(row.MatchDate || '').trim();
  const home = String(row.HomeTeam || '').trim();
  const away = String(row.AwayTeam || '').trim();
  const homeScore = num(row.FTHome);
  const awayScore = num(row.FTAway);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !home || !away || homeScore === null || awayScore === null) return null;

  const division = String(row.Division || '').trim();
  const [country, leagueName] = DIVISIONS[division] || [null, division || 'Unknown'];
  const league = `${leagueName} ${date.slice(0, 4)}/${String(Number(date.slice(0, 4)) + 1)}`;
  const hth = num(row.HTHome);
  const hta = num(row.HTAway);
  const oddHome = num(row.OddHome);
  const oddDraw = num(row.OddDraw);
  const oddAway = num(row.OddAway);
  const url = `https://opendata.local/club-football/${slug(division)}/${date}-${slug(home)}-${slug(away)}/`;
  const time = String(row.MatchTime || '').trim() || null;

  // Every remaining column of the CSV, kept so the Datasets tab can show it.
  const pair = (h, a) => (h === null && a === null ? null : [h, a]);
  const stats = {
    division: division || null,
    result: String(row.FTResult || '').trim() || null,
    halfTimeResult: String(row.HTResult || '').trim() || null,
    elo: pair(num(row.HomeElo), num(row.AwayElo)),
    form3: pair(num(row.Form3Home), num(row.Form3Away)),
    form5: pair(num(row.Form5Home), num(row.Form5Away)),
    shots: pair(num(row.HomeShots), num(row.AwayShots)),
    onTarget: pair(num(row.HomeTarget), num(row.AwayTarget)),
    fouls: pair(num(row.HomeFouls), num(row.AwayFouls)),
    corners: pair(num(row.HomeCorners), num(row.AwayCorners)),
    yellow: pair(num(row.HomeYellow), num(row.AwayYellow)),
    red: pair(num(row.HomeRed), num(row.AwayRed)),
    odds: pair(oddHome, oddAway) ? [oddHome, oddDraw, oddAway] : null,
    oddsMax: pair(num(row.MaxHome), num(row.MaxAway))
      ? [num(row.MaxHome), num(row.MaxDraw), num(row.MaxAway)]
      : null,
    overUnder: pair(num(row.Over25), num(row.Under25)) ? [num(row.Over25), num(row.Under25)] : null,
    overUnderMax: pair(num(row.MaxOver25), num(row.MaxUnder25))
      ? [num(row.MaxOver25), num(row.MaxUnder25)]
      : null,
    handicap: pair(num(row.HandiHome), num(row.HandiAway))
      ? [num(row.HandiSize), num(row.HandiHome), num(row.HandiAway)]
      : null,
    model: {
      C_LTH: num(row.C_LTH), C_LTA: num(row.C_LTA), C_VHD: num(row.C_VHD), C_VAD: num(row.C_VAD),
      C_HTB: num(row.C_HTB), C_PHB: num(row.C_PHB),
    },
  };
  const hasStats = Boolean(
    stats.shots || stats.onTarget || stats.fouls || stats.corners || stats.yellow || stats.red,
  );

  return {
    key: `${date}|${url}`,
    date,
    time,
    league,
    country,
    home,
    away,
    homeScore,
    awayScore,
    outcome: outcomeOf(homeScore, awayScore),
    halfTime: hth !== null && hta !== null ? { home: hth, away: hta, outcome: outcomeOf(hth, hta) } : null,
    odds1x2: oddHome !== null && oddDraw !== null && oddAway !== null ? [oddHome, oddDraw, oddAway] : null,
    best1x2: oddHome !== null && oddDraw !== null && oddAway !== null
      ? {
        1: { value: oddHome, bookmaker: 'market average' },
        X: { value: oddDraw, bookmaker: 'market average' },
        2: { value: oddAway, bookmaker: 'market average' },
      }
      : null,
    homeElo: num(row.HomeElo),
    awayElo: num(row.AwayElo),
    stats,
    hasStats,
    hasStandings: false,
    status: 'FT',
    processedAt: new Date().toISOString(),
    importedFrom: 'xgabora/Club-Football-Match-Data',
  };
}

function main() {
  const dry = process.argv.includes('--dry');
  // --update re-writes the rows an earlier import stored, now with every column.
  // A scraped row is never replaced: it carries layers and an explanation.
  const update = process.argv.includes('--update');
  const limitArg = process.argv.indexOf('--limit');
  const limit = limitArg > -1 ? Math.max(0, Number(process.argv[limitArg + 1]) || 0) : 0;

  if (!fs.existsSync(FILE)) {
    console.error(`[import] file not found: ${FILE}`);
    process.exit(1);
  }

  const db = getDb();
  const knownFingerprint = db.prepare('SELECT key, source FROM matches WHERE fingerprint = ?');

  const lines = fs.readFileSync(FILE, 'utf8').split('\n');
  const header = splitCsv(lines[0].replace(/^\uFEFF/, ''));
  const index = Object.fromEntries(header.map((name, i) => [name.trim(), i]));
  console.log(`[import] ${lines.length - 1} CSV rows, ${header.length} columns`);

  let read = 0;
  let invalid = 0;
  let duplicateInFile = 0;
  let alreadyStored = 0;
  let refreshed = 0;
  let written = 0;
  const seen = new Set();
  let batch = [];

  const flush = () => {
    if (!batch.length) return;
    if (dry) { written += batch.length; batch = []; return; }
    let rows = batch;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        upsertRecords(rows);
        written += rows.length;
        rows = [];
        break;
      } catch (error) {
        if (attempt === 3) throw error;
        // The collector may hold the write lock for a moment.
        console.error(`[import] retry ${attempt} after: ${error.message}`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500 * attempt);
      }
    }
    batch = [];
  };

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    read += 1;
    const cells = splitCsv(line);
    const row = {};
    for (const [name, at] of Object.entries(index)) row[name] = cells[at];
    const record = toRecord(row);
    if (!record) { invalid += 1; continue; }

    const fingerprint = fixtureFingerprint(record);
    if (seen.has(fingerprint)) { duplicateInFile += 1; continue; }
    seen.add(fingerprint);
    if (knownFingerprint.get(fingerprint)) {
      const known = knownFingerprint.get(fingerprint);
      if (!update || known.source !== 'import') { alreadyStored += 1; continue; }
      refreshed += 1;
    }

    batch.push(record);
    if (limit && written + batch.length >= limit) {
      batch = batch.slice(0, limit - written);
      flush();
      break;
    }
    if (batch.length >= BATCH) flush();
    if (read % 25000 === 0) {
      console.log(`[import] read ${read} · written ${written} · stored already ${alreadyStored} · in-file duplicates ${duplicateInFile} · unusable ${invalid}`);
    }
  }
  flush();

  console.log(
    `[import] done — read ${read}, written ${written}, refreshed ${refreshed}, skipped as already stored ${alreadyStored}, `
      + `duplicates inside the file ${duplicateInFile}, unusable rows ${invalid}${dry ? ' (dry run)' : ''}`,
  );
}

main();
