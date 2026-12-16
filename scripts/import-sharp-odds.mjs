#!/usr/bin/env node
/**
 * Import sharp prices and the supporting columns from football-data.co.uk.
 *
 *   data/sharp/*.csv        one division-season per file (Date, HomeTeam, ...)
 *   data/sharp-extra/*.csv  calendar-year leagues (all seasons in one file)
 *
 * Stored per linked match: Pinnacle opening and closing, every other book's
 * 1X2 price (for cross-book dispersion), the referee, and the final score.
 *
 * Linking is by date + team-name similarity; the bar is 0.6 and ambiguous
 * candidates are rejected, exactly as in the first pass.
 */
import D from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const DB_FILE = process.env.HISTORY_SQLITE_FILE || new URL('../data/history.sqlite', import.meta.url).pathname;
const DIRS = [
  new URL('../data/sharp/', import.meta.url).pathname,
  new URL('../data/sharp-extra/', import.meta.url).pathname,
];

const db = new D(DB_FILE);
db.exec(`
  CREATE TABLE IF NOT EXISTS sharp_odds (
    key TEXT PRIMARY KEY REFERENCES matches(key) ON DELETE CASCADE,
    source TEXT NOT NULL,
    ps_open_home REAL, ps_open_draw REAL, ps_open_away REAL,
    ps_close_home REAL, ps_close_draw REAL, ps_close_away REAL,
    b365_close_home REAL, b365_close_draw REAL, b365_close_away REAL,
    books_json TEXT,
    referee TEXT,
    fthg INTEGER, ftag INTEGER,
    link_score REAL
  );
`);
// Tables created by the first pass lack the new columns.
const existing = new Set(db.prepare('PRAGMA table_info(sharp_odds)').all().map((c) => c.name));
for (const [name, type] of [['books_json', 'TEXT'], ['referee', 'TEXT'], ['fthg', 'INTEGER'], ['ftag', 'INTEGER']]) {
  if (!existing.has(name)) db.exec(`ALTER TABLE sharp_odds ADD COLUMN ${name} ${type}`);
}
db.exec('CREATE INDEX IF NOT EXISTS sharp_odds_referee_idx ON sharp_odds(referee)');

const ALIASES = {
  man: 'manchester', utd: 'united', weds: 'wednesday', ath: 'athletic',
  ein: 'eintracht', sg: 'saint', gladbach: 'monchengladbach', 'nottm': 'nottingham',
  spurs: 'tottenham', wolves: 'wolverhampton',
};

function norm(name) {
  return String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((t) => !['fc', 'afc', 'cf', 'sc', 'ac', 'club', 'cd', 'ud', 'sv', 'fk', 'if'].includes(t))
    .map((t) => ALIASES[t] || t);
}

function similarity(a, b) {
  const A = new Set(norm(a));
  const B = new Set(norm(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  return inter / Math.min(A.size, B.size);
}

const corpusRows = db.prepare("SELECT key, date, home, away FROM matches WHERE date >= '2011-07-01'").all();
const byDate = new Map();
for (const row of corpusRows) {
  if (!byDate.has(row.date)) byDate.set(row.date, []);
  byDate.get(row.date).push(row);
}
console.log(`corpus matches since 2011-07: ${corpusRows.length.toLocaleString()} on ${byDate.size} dates`);

function splitCsv(line) {
  const out = [];
  let cur = '', quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') { quoted = !quoted; continue; }
    if (ch === ',' && !quoted) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function isoDate(raw) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(String(raw || '').trim());
  if (!m) return null;
  let [, d, mo, y] = m;
  if (y.length === 2) y = Number(y) > 70 ? `19${y}` : `20${y}`;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const AGGREGATES = new Set(['Max', 'Avg', 'BFE']);
function bookColumns(header) {
  const index = new Map(header.map((h, i) => [h, i]));
  const books = new Map();
  for (const name of header) {
    if (!/H$/.test(name)) continue;
    const prefix = name.slice(0, -1);
    if (AGGREGATES.has(prefix)) continue;
    if (!index.has(`${prefix}D`) || !index.has(`${prefix}A`)) continue;
    books.set(prefix, [index.get(`${prefix}H`), index.get(`${prefix}D`), index.get(`${prefix}A`)]);
  }
  // Prefer closing columns: drop "PS" when "PSC" exists, etc.
  for (const prefix of [...books.keys()]) {
    if (!prefix.endsWith('C') && books.has(`${prefix}C`)) books.delete(prefix);
  }
  return books;
}

const insert = db.prepare(`
  INSERT INTO sharp_odds (key, source, ps_open_home, ps_open_draw, ps_open_away,
    ps_close_home, ps_close_draw, ps_close_away, b365_close_home, b365_close_draw, b365_close_away,
    books_json, referee, fthg, ftag, link_score)
  VALUES (@key, @source, @ps_open_home, @ps_open_draw, @ps_open_away,
    @ps_close_home, @ps_close_draw, @ps_close_away, @b365_close_home, @b365_close_draw, @b365_close_away,
    @books_json, @referee, @fthg, @ftag, @link_score)
  ON CONFLICT(key) DO UPDATE SET
    source=excluded.source,
    ps_open_home=excluded.ps_open_home, ps_open_draw=excluded.ps_open_draw, ps_open_away=excluded.ps_open_away,
    ps_close_home=excluded.ps_close_home, ps_close_draw=excluded.ps_close_draw, ps_close_away=excluded.ps_close_away,
    b365_close_home=excluded.b365_close_home, b365_close_draw=excluded.b365_close_draw, b365_close_away=excluded.b365_close_away,
    books_json=excluded.books_json, referee=excluded.referee, fthg=excluded.fthg, ftag=excluded.ftag,
    link_score=excluded.link_score
`);

let parsed = 0, linked = 0, weak = 0, missingClose = 0, ambiguous = 0, withBooks = 0;
const unmatched = [];

for (const dir of DIRS) {
  if (!fs.existsSync(dir)) continue;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.csv'))) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/).filter(Boolean);
    const header = splitCsv(lines[0]).map((h) => h.replace(/^\uFEFF/, '').trim());
    const index = new Map(header.map((h, i) => [h, i]));
    const get = (name) => index.get(name);
    const iDate = get('Date'), iHome = get('HomeTeam') ?? get('Home'), iAway = get('AwayTeam') ?? get('Away');
    const iPsch = get('PSCH'), iPscd = get('PSCD'), iPsca = get('PSCA');
    if (iDate === undefined || iHome === undefined || iAway === undefined) continue;
    const iPh = get('PSH'), iPd = get('PSD'), iPa = get('PSA');
    const iB365h = get('B365CH'), iB365d = get('B365CD'), iB365a = get('B365CA');
    const iRef = get('Referee');
    const iFthg = get('FTHG') ?? get('HG'), iFtag = get('FTAG') ?? get('AG');
    const books = bookColumns(header);

    for (let i = 1; i < lines.length; i += 1) {
      const cells = splitCsv(lines[i]);
      const date = isoDate(cells[iDate]);
      const home = (cells[iHome] || '').trim();
      const away = (cells[iAway] || '').trim();
      if (!date || !home || !away) continue;
      parsed += 1;

      const num = (idx) => { if (idx === undefined) return null; const v = Number(cells[idx]); return Number.isFinite(v) && v > 1 ? v : null; };
      const close = { h: num(iPsch), d: num(iPscd), a: num(iPsca) };
      const open = { h: num(iPh), d: num(iPd), a: num(iPa) };
      if (close.h === null || close.d === null || close.a === null) { missingClose += 1; continue; }

      const candidates = byDate.get(date) || [];
      let best = null, bestScore = 0, second = 0;
      for (const cand of candidates) {
        const score = (similarity(home, cand.home) + similarity(away, cand.away)) / 2;
        if (score > bestScore) { second = bestScore; bestScore = score; best = cand; }
        else if (score > second) second = score;
      }
      if (!best || bestScore < 0.6) {
        if (unmatched.length < 10) unmatched.push(`${date} ${home} v ${away} (best ${bestScore.toFixed(2)})`);
        continue;
      }
      if (second > 0.85 && bestScore - second < 0.05) { ambiguous += 1; continue; }
      if (bestScore < 0.8) weak += 1;

      const bookMap = {};
      for (const [name, [hi, di, ai]] of books) {
        const o = [num(hi), num(di), num(ai)];
        if (o[0] && o[1] && o[2]) bookMap[name] = o;
      }
      if (Object.keys(bookMap).length) withBooks += 1;

      insert.run({
        key: best.key, source: file,
        ps_open_home: open.h, ps_open_draw: open.d, ps_open_away: open.a,
        ps_close_home: close.h, ps_close_draw: close.d, ps_close_away: close.a,
        b365_close_home: num(iB365h), b365_close_draw: num(iB365d), b365_close_away: num(iB365a),
        books_json: JSON.stringify(bookMap),
        referee: iRef !== undefined ? (cells[iRef] || '').trim() || null : null,
        fthg: iFthg !== undefined ? Number(cells[iFthg]) : null,
        ftag: iFtag !== undefined ? Number(cells[iFtag]) : null,
        link_score: bestScore,
      });
      linked += 1;
    }
  }
}

console.log(`parsed ${parsed.toLocaleString()} rows · linked ${linked.toLocaleString()} · with per-book prices ${withBooks.toLocaleString()}`);
console.log(`no closing price ${missingClose} · weak links ${weak} · ambiguous ${ambiguous}`);
for (const u of unmatched) console.log('  unmatched:', u);
const stats = db.prepare("SELECT COUNT(*) n, ROUND(AVG(link_score),3) avg, MIN(link_score) lo, SUM(CASE WHEN referee IS NOT NULL AND referee <> '' THEN 1 ELSE 0 END) refs FROM sharp_odds").get();
console.log(`stored ${stats.n.toLocaleString()} · mean link similarity ${stats.avg} · min ${stats.lo} · with referee ${stats.refs}`);
db.close();
