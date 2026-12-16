/**
 * Tracked-competition allowlist.
 *
 * The corpus only learns from the competitions we actually model, so both the
 * Fixtures tab and the Process job are limited to the leagues below. Anything
 * else on the source's board (cups, continental ties, youth, women, reserves,
 * lower regional tiers) is dropped before it reaches the UI or the scraper.
 *
 * Names are matched against the source's own competition title after removing
 * the season token, so "LaLiga 2025/2026", "Jupiler Pro League 2025/2026" and
 * "Serie A Betano 2025" all resolve to their canonical competition. An entry
 * with `prefix: true` also accepts sub-divisions written as "Name - Group X"
 * (Serie C groups, Primera RFEF groups, Regionalliga splits).
 */

const TABLE = {
  England: [
    { label: 'Premier League', names: ['premier league'] },
    { label: 'Championship', names: ['championship'] },
    { label: 'League One', names: ['league one'] },
  ],
  Spain: [
    { label: 'La Liga', names: ['laliga'] },
    { label: 'Segunda División', names: ['laliga2'] },
    { label: 'Primera Federación', names: ['primera rfef'], prefix: true },
  ],
  Germany: [
    { label: 'Bundesliga', names: ['bundesliga'] },
    { label: '2. Bundesliga', names: ['2. bundesliga'] },
    { label: '3. Liga', names: ['3. liga'] },
  ],
  Italy: [
    { label: 'Serie A', names: ['serie a'] },
    { label: 'Serie B', names: ['serie b'] },
    { label: 'Serie C', names: ['serie c'], prefix: true },
  ],
  France: [
    { label: 'Ligue 1', names: ['ligue 1'] },
    { label: 'Ligue 2', names: ['ligue 2'] },
    { label: 'Championnat National', names: ['national'] },
  ],
  Netherlands: [
    { label: 'Eredivisie', names: ['eredivisie'] },
    { label: 'Eerste Divisie', names: ['eerste divisie'] },
    { label: 'Tweede Divisie', names: ['tweede divisie'] },
  ],
  Portugal: [
    { label: 'Primeira Liga', names: ['primeira liga', 'liga portugal', 'liga portugal betano'] },
    { label: 'Liga Portugal 2', names: ['liga portugal 2', 'ligapro'] },
    { label: 'Liga 3', names: ['liga 3'] },
  ],
  Belgium: [
    { label: 'Pro League', names: ['jupiler pro league', 'jupiler league'] },
    { label: 'Challenger Pro League', names: ['challenger pro league', '1b pro league', 'proximus league'] },
    { label: 'National Division 1', names: ['national division 1', 'first amateur division'], prefix: true },
  ],
  Turkey: [
    { label: 'Süper Lig', names: ['super lig'] },
    { label: '1. Lig', names: ['1. lig'] },
    { label: '2. Lig', names: ['2. lig', '2. lig red group', '2. lig white group', '2. lig play offs'] },
  ],
  Austria: [
    { label: 'Bundesliga', names: ['bundesliga', 'tipico bundesliga'] },
    { label: '2. Liga', names: ['2. liga', 'erste liga'] },
    { label: 'Regionalliga', names: ['regionalliga east', 'regionalliga central', 'regionalliga west'], prefix: true },
  ],
  Scotland: [
    { label: 'Premiership', names: ['premiership'] },
    { label: 'Championship', names: ['championship'] },
    { label: 'League One', names: ['league one'] },
  ],
  Switzerland: [
    { label: 'Super League', names: ['super league'] },
    { label: 'Challenge League', names: ['challenge league'] },
    { label: 'Promotion League', names: ['promotion league'] },
  ],
  Denmark: [
    { label: 'Superliga', names: ['superliga'] },
    { label: '1st Division', names: ['1st division'] },
    { label: '2nd Division', names: ['2nd division'], prefix: true },
  ],
  Norway: [
    { label: 'Eliteserien', names: ['eliteserien'] },
    { label: '1. Division', names: ['obos-ligaen'] },
    { label: '2. Division', names: ['division 2'], prefix: true },
  ],
  Greece: [
    { label: 'Super League', names: ['super league'] },
    { label: 'Super League 2', names: ['super league 2'] },
    { label: 'Gamma Ethniki', names: ['gamma ethniki'], prefix: true },
  ],
  Brazil: [
    { label: 'Série A', names: ['serie a', 'serie a betano'] },
    { label: 'Série B', names: ['serie b', 'serie b superbet'] },
    { label: 'Série C', names: ['serie c'] },
  ],
  Argentina: [
    { label: 'Primera División', names: ['liga profesional', 'superliga', 'torneo betano'] },
    { label: 'Primera Nacional', names: ['primera nacional', 'primera b nacional'] },
    { label: 'Primera B Metropolitana', names: ['primera b metropolitana'] },
  ],
  Colombia: [
    { label: 'Primera A', names: ['primera a', 'liga aguila', 'torneo aguila'] },
    { label: 'Primera B', names: ['primera b'] },
    { label: 'Copa Colombia', names: ['copa colombia', 'copa aguila'] },
  ],
  Uruguay: [
    { label: 'Primera División', names: ['primera division', 'liga auf uruguaya'] },
    { label: 'Segunda División', names: ['segunda division'] },
    { label: 'Copa AUF Uruguay', names: ['copa uruguay'] },
  ],
  Chile: [
    { label: 'Primera División', names: ['primera division', 'liga de primera'] },
    { label: 'Primera B', names: ['primera b', 'liga de ascenso'] },
    { label: 'Segunda División', names: ['segunda division'] },
  ],
  Ecuador: [
    { label: 'Serie A', names: ['serie a', 'liga pro'] },
    { label: 'Serie B', names: ['serie b'] },
    { label: 'Copa Ecuador', names: ['copa ecuador'] },
  ],
  USA: [
    { label: 'MLS', names: ['mls'] },
    { label: 'USL Championship', names: ['usl championship'] },
    { label: 'USL League One', names: ['usl league one'] },
  ],
  Mexico: [
    { label: 'Liga MX', names: ['liga mx'] },
    { label: 'Liga de Expansión MX', names: ['liga de expansion mx', 'liga de ascenso', 'ascenso mx'] },
    { label: 'Liga Premier', names: ['liga premier serie a', 'liga premier serie b', 'primera premier'] },
  ],
  Canada: [
    { label: 'Canadian Premier League', names: ['canadian premier league'] },
    { label: 'League1 Ontario', names: ['league1 ontario'] },
    { label: 'Première Ligue du Québec', names: ['premiere ligue du quebec'] },
  ],
  Japan: [
    { label: 'J1 League', names: ['j1 league'] },
    { label: 'J2 League', names: ['j2 league'] },
    { label: 'J3 League', names: ['j3 league'] },
  ],
  'South Korea': [
    { label: 'K League 1', names: ['k league 1', 'k-league classic'] },
    { label: 'K League 2', names: ['k league 2', 'k league challenge'] },
    { label: 'K3 League', names: ['k3 league', 'national league'] },
  ],
  'Saudi Arabia': [
    { label: 'Saudi Pro League', names: ['saudi professional league'] },
    { label: 'First Division League', names: ['division 1'] },
    { label: 'Second Division League', names: ['division 2'] },
  ],
  China: [
    { label: 'Chinese Super League', names: ['super league'] },
    { label: 'China League One', names: ['jia league', 'league one'] },
    { label: 'China League Two', names: ['yi league', 'league two'] },
  ],
  India: [
    { label: 'Indian Super League', names: ['isl'] },
    { label: 'I-League', names: ['i-league'] },
    { label: 'I-League 2', names: ['i-league 2'] },
  ],
  'South Africa': [
    { label: 'Premiership', names: ['premier league', 'betway premiership'] },
    { label: 'Motsepe Foundation Championship', names: ['first division', 'gladafrica championship', 'motsepe foundation championship'] },
    { label: 'ABC Motsepe League', names: ['abc motsepe league', 'second division'] },
  ],
  Egypt: [
    { label: 'Premier League', names: ['premier league'] },
    { label: 'Second Division A', names: ['division 2 a'] },
    { label: 'Second Division B', names: ['division 2 b', 'division 2 - group a', 'division 2 - group b'] },
  ],
  Morocco: [
    { label: 'Botola Pro', names: ['botola pro'] },
    { label: 'Botola 2', names: ['botola 2'] },
    { label: 'National Amateur League', names: ['national amateur league'] },
  ],
  Algeria: [
    { label: 'Ligue 1', names: ['ligue 1'] },
    { label: 'Ligue 2', names: ['ligue 2'] },
    { label: 'Inter-Regions Championship', names: ['inter-regions championship', 'inter regions'] },
  ],
  Tunisia: [
    { label: 'Ligue 1', names: ['ligue professionnelle 1'] },
    { label: 'Ligue 2', names: ['ligue 2'] },
    { label: 'Ligue 3', names: ['ligue 3'] },
  ],

  // Continental club competitions. The source groups these under a region
  // rather than a nation, so they are keyed by that region name.
  Europe: [
    { label: 'UEFA Champions League', names: ['champions league', 'uefa champions league'], prefix: true },
    { label: 'UEFA Europa League', names: ['europa league', 'uefa europa league'], prefix: true },
    { label: 'UEFA Conference League', names: ['conference league', 'europa conference league', 'uefa conference league'], prefix: true },
  ],
  'South America': [
    { label: 'Copa Libertadores', names: ['copa libertadores'], prefix: true },
    { label: 'Copa Sudamericana', names: ['copa sudamericana'], prefix: true },
  ],
  'North & Central America': [
    { label: 'CONCACAF Champions Cup', names: ['concacaf champions cup', 'concacaf champions league'], prefix: true },
  ],
  Asia: [
    { label: 'AFC Champions League Elite', names: ['afc champions league'], prefix: true },
    { label: 'AFC Champions League Two', names: ['afc champions league 2', 'afc cup'], prefix: true },
  ],
  Africa: [
    { label: 'CAF Champions League', names: ['caf champions league'], prefix: true },
    { label: 'CAF Confederation Cup', names: ['caf confederation cup'], prefix: true },
  ],
};

const SEASON_TOKEN = /\s+(?:\d{4}\/\d{4}|\d{4})$/;

/** Source title with the season removed: "Jupiler Pro League 2025/2026" -> "jupiler pro league". */
export function normalizeCompetition(raw) {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9./-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(SEASON_TOKEN, '')
    .trim();
}

/** "England: Premier League 2025/2026" -> { country: 'England', competition: 'Premier League 2025/2026' }. */
export function splitLeagueName(fullName) {
  const text = String(fullName || '').trim();
  const separator = text.indexOf(':');
  if (separator > 0) {
    return { country: text.slice(0, separator).trim(), competition: text.slice(separator + 1).trim() };
  }
  return { country: '', competition: text };
}

const ALLOWED = new Map();
let competitionCount = 0;

for (const [country, entries] of Object.entries(TABLE)) {
  const exact = new Set();
  const prefix = new Set();
  const labels = new Map();
  for (const entry of entries) {
    competitionCount += 1;
    for (const name of entry.names) {
      const normalized = normalizeCompetition(name);
      (entry.prefix ? prefix : exact).add(normalized);
      labels.set(normalized, entry.label);
    }
  }
  ALLOWED.set(normalizeCountry(country), { exact, prefix, labels, entries });
}

function normalizeCountry(raw) {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** True when this country/competition pair is one we model. */
export function isAllowedCompetition(country, competition) {
  const bucket = ALLOWED.get(normalizeCountry(country));
  if (!bucket) return false;
  const name = normalizeCompetition(competition);
  if (!name) return false;
  if (bucket.exact.has(name)) return true;
  for (const prefix of bucket.prefix) {
    if (name === prefix || name.startsWith(`${prefix} - `)) return true;
  }
  return false;
}

/** Convenience for a full source title ("Italy: Serie C - Group B"). */
export function isAllowedLeagueName(fullName) {
  const { country, competition } = splitLeagueName(fullName);
  return isAllowedCompetition(country, competition);
}

/** The canonical label for a tracked competition, or null when it is not tracked. */
export function competitionLabel(country, competition) {
  const bucket = ALLOWED.get(normalizeCountry(country));
  if (!bucket) return null;
  const name = normalizeCompetition(competition);
  if (bucket.labels.has(name)) return bucket.labels.get(name);
  for (const prefix of bucket.prefix) {
    if (name === prefix || name.startsWith(`${prefix} - `)) return bucket.labels.get(prefix) || null;
  }
  return null;
}

/**
 * Keep only the tracked competitions. Totals are recomputed from what survives,
 * and the dropped volume is reported so an unexpectedly empty day is never
 * mistaken for a broken source.
 */
export function filterFixtures(fixtures) {
  const leagues = (fixtures?.leagues || []).filter((league) => {
    const country = league?.country || splitLeagueName(league?.name).country;
    const competition = splitLeagueName(league?.name).competition;
    return isAllowedCompetition(country, competition);
  });

  const matches = leagues.reduce((total, league) => total + (league.matches?.length || 0), 0);
  const removedLeagues = Math.max(0, (fixtures?.leagues?.length || 0) - leagues.length);
  const removedMatches = Math.max(0, (fixtures?.totals?.matches || 0) - matches);

  return {
    ...fixtures,
    leagues,
    totals: { leagues: leagues.length, matches },
    filter: {
      competitions: true,
      trackedCountries: ALLOWED.size,
      trackedCompetitions: competitionCount,
      droppedLeagues: removedLeagues,
      droppedMatches: removedMatches,
    },
  };
}

export const __test = { TABLE, ALLOWED, normalizeCountry };
