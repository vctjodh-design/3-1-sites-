#!/usr/bin/env node
/**
 * Export the modelling dataset: one row per priced, finished match with
 *   · the de-vigged closing line,
 *   · the static pre-match table (positions, form, rest, venue, H2H),
 *   · the engineered ratings (Elo, rolling windows, congestion).
 * Everything pre-match is already leakage-tested by its own builder.
 *
 * The Process job passes EXPORT_FROM/EXPORT_TO for the dates it just derived:
 * that writes only those rows and merges them into the existing matrix instead
 * of regenerating all 534k lines. A merge replaces any row with the same key, so
 * re-processing a date leaves one row per match.
 */
import D from 'better-sqlite3';
import fs from 'node:fs';
import readline from 'node:readline';

const DB_FILE = process.env.HISTORY_SQLITE_FILE || new URL('../data/history.sqlite', import.meta.url).pathname;
const OUT = process.env.TRAINING_CSV || new URL('../data/training.csv', import.meta.url).pathname;
// Exporting the full feature corpus (not just priced matches) lets the
// price-free model score matches the corpus never priced, while the default
// export stays the priced training set the benchmarks use.
const DATE_FROM = /^\d{4}-\d{2}-\d{2}$/.test(process.env.DATE_FROM || '') ? process.env.DATE_FROM : '2019-11-01';
const ALL_ROWS = process.env.ALL_ROWS === '1';
const RANGE_FROM = /^\d{4}-\d{2}-\d{2}$/.test(process.env.EXPORT_FROM || '') ? process.env.EXPORT_FROM : null;
const RANGE_TO = /^\d{4}-\d{2}-\d{2}$/.test(process.env.EXPORT_TO || '') ? process.env.EXPORT_TO : null;
const INCREMENTAL = Boolean(RANGE_FROM && RANGE_TO);
if (INCREMENTAL && RANGE_FROM > RANGE_TO) {
  console.error('EXPORT_FROM must be on or before EXPORT_TO');
  process.exit(1);
}

const db = new D(DB_FILE, { readonly: true });
const rows = db.prepare(`
  SELECT m.key, m.date, m.league, m.outcome, m.body, f.body AS fbody, r.*,
         s.ps_open_home, s.ps_open_draw, s.ps_open_away,
         s.ps_close_home, s.ps_close_draw, s.ps_close_away, s.source AS sharp_source,
         s.books_json, rf.ref_matches, rf.ref_home_rate, rf.ref_goals
  FROM matches m
  JOIN match_features f ON f.key = m.key
  JOIN match_ratings r ON r.key = m.key
  LEFT JOIN sharp_odds s ON s.key = m.key
  LEFT JOIN match_referee rf ON rf.key = m.key
  WHERE m.date >= '${DATE_FROM}'
    ${INCREMENTAL ? `AND m.date BETWEEN '${RANGE_FROM}' AND '${RANGE_TO}'` : ''}
    ${ALL_ROWS ? '' : 'AND (m.has_odds = 1 OR s.key IS NOT NULL)'}
    AND m.outcome IN ('1','X','2')
  ORDER BY m.date, m.key
`).all();

const header = [
  'key', 'date', 'league', 'outcome',
  'p1', 'pX', 'p2', 'overround',
  'pos_gap', 'has_table', 'home_pos', 'away_pos',
  'home_form_pts', 'away_form_pts', 'form_gap',
  'home_rest', 'away_rest', 'rest_gap',
  'home_ppg', 'away_ppg', 'ppg_gap', 'home_gd', 'away_gd',
  'home_venue_ppg', 'away_venue_ppg',
  'h2h_mp', 'h2h_diff', 'home_mp', 'away_mp',
  'elo_diff', 'elo_exp_home',
  'home_pts5', 'away_pts5', 'home_pts10', 'away_pts10',
  'home_gf5', 'home_ga5', 'away_gf5', 'away_ga5',
  'home_gf10', 'home_ga10', 'away_gf10', 'away_ga10',
  'home_venue_pts5', 'away_venue_pts5',
  'home_m7', 'home_m14', 'home_m28', 'away_m7', 'away_m14', 'away_m28',
  'ps_open_home', 'ps_open_draw', 'ps_open_away',
  'ps_close_home', 'ps_close_draw', 'ps_close_away',
  'book_n', 'book_sd_home', 'book_sd_draw', 'book_sd_away',
  'book_dev_pinnacle', 'ref_matches', 'ref_home_rate', 'ref_goals',
];
const HEADER = header.join(',');

function bookFeatures(booksJson, psClose) {
  let books;
  try { books = JSON.parse(booksJson || '{}'); } catch { books = {}; }
  const probs = [];
  for (const odds of Object.values(books)) {
    if (!Array.isArray(odds) || odds.length !== 3) continue;
    const inv = odds.map((o) => 1 / Number(o));
    if (!inv.every((v) => Number.isFinite(v) && v > 0)) continue;
    const sum = inv[0] + inv[1] + inv[2];
    probs.push(inv.map((v) => v / sum));
  }
  const n = probs.length;
  const mean = [0, 0, 0];
  for (const p of probs) for (let k = 0; k < 3; k += 1) mean[k] += p[k];
  if (n) for (let k = 0; k < 3; k += 1) mean[k] /= n;
  const sd = [0, 0, 0];
  if (n > 1) {
    for (const p of probs) for (let k = 0; k < 3; k += 1) sd[k] += (p[k] - mean[k]) ** 2;
    for (let k = 0; k < 3; k += 1) sd[k] = Math.sqrt(sd[k] / (n - 1));
  }
  let dev = 0;
  if (n) {
    const pinv = psClose.map((o) => 1 / Number(o));
    const psum = pinv[0] + pinv[1] + pinv[2];
    const pp = pinv.map((v) => v / psum);
    for (const p of probs) for (let k = 0; k < 3; k += 1) dev += Math.abs(p[k] - pp[k]);
    dev /= n * 3;
  }
  return { n, sd, dev };
}

function price(body) {
  try {
    const parsed = JSON.parse(body);
    const raw = parsed.best1x2 || parsed.odds1x2;
    if (!raw) return null;
    const p = (v) => Number(v && typeof v === 'object' ? v.value : v);
    const o1 = p(raw['1']), oX = p(raw.X), o2 = p(raw['2']);
    if (!(o1 > 1 && oX > 1 && o2 > 1)) return null;
    const inv = 1 / o1 + 1 / oX + 1 / o2;
    return [(1 / o1) / inv, (1 / oX) / inv, (1 / o2) / inv, inv - 1];
  } catch { return null; }
}

const records = [];
let skipped = 0;
for (const row of rows) {
  const market = price(row.body);
  if (!market && !ALL_ROWS) { skipped += 1; continue; }
  let f;
  try { f = JSON.parse(row.fbody); } catch { skipped += 1; continue; }
  const home = f.home || {}, away = f.away || {}, h2h = f.h2h || {};
  const venuePpg = (t) => (t.venueMp ? (t.venuePts || 0) / t.venueMp : 0);
  const values = [
    `"${row.key}"`,
    row.date, `"${String(row.league || '').replace(/"/g, "'")}"`, row.outcome === '1' ? 0 : row.outcome === 'X' ? 1 : 2,
    market ? `${market[0].toFixed(6)},${market[1].toFixed(6)},${market[2].toFixed(6)},${market[3].toFixed(6)}` : ',,,',
    home.pos && away.pos ? away.pos - home.pos : 0,
    home.pos && away.pos ? 1 : 0,
    home.pos || 0, away.pos || 0,
    home.formPts ?? 0, away.formPts ?? 0, (home.formPts ?? 0) - (away.formPts ?? 0),
    home.restDays ?? 7, away.restDays ?? 7, (home.restDays ?? 0) - (away.restDays ?? 0),
    (home.ppg ?? 0).toFixed(3), (away.ppg ?? 0).toFixed(3), ((home.ppg ?? 0) - (away.ppg ?? 0)).toFixed(3),
    home.gd ?? 0, away.gd ?? 0,
    venuePpg(home).toFixed(3), venuePpg(away).toFixed(3),
    h2h.mp ?? 0, (h2h.homeWins ?? 0) - (h2h.awayWins ?? 0), home.mp ?? 0, away.mp ?? 0,
    row.elo_diff.toFixed(2), row.elo_exp_home.toFixed(6),
    row.home_pts5, row.away_pts5, row.home_pts10, row.away_pts10,
    row.home_gf5, row.home_ga5, row.away_gf5, row.away_ga5,
    row.home_gf10, row.home_ga10, row.away_gf10, row.away_ga10,
    row.home_venue_pts5, row.away_venue_pts5,
    row.home_matches7, row.home_matches14, row.home_matches28,
    row.away_matches7, row.away_matches14, row.away_matches28,
    row.ps_open_home ?? '', row.ps_open_draw ?? '', row.ps_open_away ?? '',
    row.ps_close_home ?? '', row.ps_close_draw ?? '', row.ps_close_away ?? '',
    (() => {
      const hasClose = row.ps_close_home && row.ps_close_draw && row.ps_close_away;
      const bf = bookFeatures(row.books_json, hasClose
        ? [row.ps_close_home, row.ps_close_draw, row.ps_close_away]
        : [1, 1, 1]);
      return [bf.n, bf.sd[0].toFixed(6), bf.sd[1].toFixed(6), bf.sd[2].toFixed(6), bf.dev.toFixed(6)].join(',');
    })(),
    row.ref_matches ?? '', row.ref_home_rate ?? '', row.ref_goals ?? '',
  ];
  records.push({ key: row.key, date: row.date, line: values.join(',') });
}

function metaPath(file) {
  return `${file.replace(/\.csv$/i, '')}.meta.json`;
}

function readMeta(file) {
  try { return JSON.parse(fs.readFileSync(metaPath(file), 'utf8')); } catch { return null; }
}

function writeMeta(file, meta) {
  fs.writeFileSync(metaPath(file), JSON.stringify(meta, null, 2));
}

function latestDate(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a > b ? a : b;
}

/**
 * Merge the freshly built rows into the matrix. When every new row is newer
 * than the newest row already in the file, the rows are simply appended (the
 * file stays sorted by date, key). Otherwise the file is streamed once and any
 * row with a matching key is dropped before the new rows go in.
 */
async function mergeInto(file, items) {
  const started = Date.now();
  if (!items.length) return { mode: 'noop', removed: 0, ms: Date.now() - started };
  const newest = items.reduce((max, item) => latestDate(max, item.date), null);
  const oldest = items.reduce((min, item) => (!min || item.date < min ? item.date : min), null);

  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `${HEADER}\n${items.map((item) => item.line).join('\n')}\n`);
    writeMeta(file, { rows: items.length, maxDate: newest, updatedAt: new Date().toISOString() });
    return { mode: 'create', removed: 0, ms: Date.now() - started };
  }

  const meta = readMeta(file);
  if (meta?.maxDate && oldest > meta.maxDate) {
    fs.appendFileSync(file, `${items.map((item) => item.line).join('\n')}\n`);
    writeMeta(file, {
      rows: (meta.rows || 0) + items.length,
      maxDate: newest,
      updatedAt: new Date().toISOString(),
    });
    return { mode: 'append', removed: 0, ms: Date.now() - started };
  }

  const keys = new Set(items.map((item) => item.key));
  // Merge in key order (date then key), so a mid-corpus insert lands in its own
  // place instead of being appended: existing rows keep their order and the file
  // stays byte-identical to a full export.
  const pending = [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const tmp = `${file}.tmp`;
  const input = readline.createInterface({
    input: fs.createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  const output = fs.createWriteStream(tmp);
  output.write(`${HEADER}\n`);
  let first = true;
  let kept = 0;
  let removed = 0;
  let cursor = 0;
  for await (const line of input) {
    if (first) { first = false; continue; }
    if (!line) continue;
    const end = line.indexOf('",');
    const key = end > 1 ? line.slice(1, end) : null;
    if (key && keys.has(key)) { removed += 1; continue; }
    while (key && cursor < pending.length && pending[cursor].key < key) {
      output.write(`${pending[cursor].line}\n`);
      cursor += 1;
      kept += 1;
    }
    output.write(`${line}\n`);
    kept += 1;
  }
  for (; cursor < pending.length; cursor += 1) {
    output.write(`${pending[cursor].line}\n`);
    kept += 1;
  }
  await new Promise((resolve, reject) => {
    output.on('error', reject);
    output.end(resolve);
  });
  fs.renameSync(tmp, file);
  writeMeta(file, {
    rows: kept + items.length,
    maxDate: latestDate(meta?.maxDate, newest),
    updatedAt: new Date().toISOString(),
  });
  return { mode: 'rewrite', removed, ms: Date.now() - started };
}

if (!INCREMENTAL) {
  fs.writeFileSync(OUT, `${HEADER}\n${records.map((record) => record.line).join('\n')}${records.length ? '\n' : ''}`);
  writeMeta(OUT, {
    rows: records.length,
    maxDate: records.reduce((max, record) => latestDate(max, record.date), null),
    updatedAt: new Date().toISOString(),
  });
  console.log(`wrote ${records.length} rows → ${OUT} (skipped ${skipped} unpriced)`);
} else {
  const started = Date.now();
  const merged = await mergeInto(OUT, records);
  console.log(`merged ${records.length} rows into ${OUT} (${merged.mode}, ${merged.removed} replaced, skipped ${skipped} unpriced)`);
  console.log(`mode=${merged.mode} window=${RANGE_FROM}..${RANGE_TO} rows=${records.length} removed=${merged.removed} ms=${Date.now() - started} file=${OUT}`);
}
db.close();
