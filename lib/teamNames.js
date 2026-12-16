/** Team-name matching shared by odds, StatsHub and corpus joins. */
export function normalizeName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(fc|cf|sc|ac|afc|club|de|the)\b/g, ' ')
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

function trigrams(value) {
  const text = `  ${normalizeName(value)} `;
  const out = new Set();
  for (let i = 0; i < text.length - 2; i += 1) out.add(text.slice(i, i + 3));
  return out;
}

// One resolver for every path that has a team name from a fixture and needs the
// stored team: canonical name, then the alias table (betexplorer spellings), then
// a substring match, then trigram similarity. A name that cannot be matched
// returns null so the caller can say so instead of guessing.
export function resolveTeamId(db, name, country = null) {
  const raw = String(name || '').trim();
  if (!raw) return null;
  const norm = raw.toLowerCase();

  const exact = db.prepare('select team_id from teams where canonical_name = ? limit 1').get(raw);
  if (exact) return exact.team_id;

  const alias = db
    .prepare('select team_id from team_aliases where alias_norm = ? or alias_norm like ? order by confidence desc limit 1')
    .get(norm, `${norm}|%`);
  if (alias) return alias.team_id;

  if (country) {
    const scoped = db
      .prepare('select team_id from team_aliases where alias_norm = ? limit 1')
      .get(`${norm}|${String(country).toLowerCase()}`);
    if (scoped) return scoped.team_id;
  }

  const loose = db
    .prepare('select team_id from teams where canonical_name like ? order by length(canonical_name) asc limit 1')
    .get(`%${raw}%`);
  if (loose) return loose.team_id;

  let best = null;
  for (const row of db.prepare('select team_id, canonical_name from teams').all()) {
    const score = similarity(raw, row.canonical_name);
    if (!best || score > best.score) best = { team_id: row.team_id, score };
  }
  return best && best.score >= 0.62 ? best.team_id : null;
}

// Betexplorer slugs carry both clubs' full names ("bradford-city-milton-keynes-dons"),
// which is more reliable than the abbreviated label the fixture row stores. Used
// only when a name cannot be matched on its own.
export function resolveFromKey(db, key) {
  // Keys look like "2026-12-01|https://…/bradford-city-milton-keynes-dons/hWuoNmkB/":
  // the slug sits before the short match id, so the trailing id is skipped.
  const parts = String(key || '').split('?')[0].split('/').filter(Boolean);
  const last = parts[parts.length - 1] || '';
  const slug = last.length <= 12 && !last.includes('-') ? parts[parts.length - 2] || '' : last;
  const flat = slug.replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (!flat) return null;

  const byNorm = new Map();
  for (const row of db.prepare('select team_id, canonical_name from teams').all()) {
    const n = normalizeName(row.canonical_name).replace(/[^a-z0-9]/g, '');
    if (n && !byNorm.has(n)) byNorm.set(n, row.team_id);
  }
  for (const n of [...byNorm.keys()].sort((a, b) => a.length - b.length)) {
    if (!flat.startsWith(n)) continue;
    const rest = flat.slice(n.length);
    if (rest && byNorm.has(rest)) return { home: byNorm.get(n), away: byNorm.get(rest) };
  }
  return null;
}

export function resolveFixtureTeams(db, key, homeName, awayName, country = null) {
  const home = resolveTeamId(db, homeName, country);
  const away = resolveTeamId(db, awayName, country);
  if (home && away) return { home, away };
  return resolveFromKey(db, key) || { home: home || null, away: away || null };
}

export function similarity(a, b) {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ta = trigrams(a);
  const tb = trigrams(b);
  let shared = 0;
  for (const gram of ta) if (tb.has(gram)) shared += 1;
  return (2 * shared) / (ta.size + tb.size);
}
