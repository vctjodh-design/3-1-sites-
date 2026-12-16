/**
 * Player-name matching shared by the squad profile (FIFA's abbreviated "L.
 * Messi") and the stored StatsHub/Soccerway names ("Lionel Messi").
 *
 * The rule is deliberately strict: the surnames must match, and when both names
 * carry a first name the initials must agree. Matching only on the surname is
 * allowed when one side has nothing but a surname, because that is all the
 * profile export gives for some players. A near miss leaves a player available
 * rather than ruling out the wrong man.
 */

export function normalizeName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[.'’`]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when a profile row and a stored team-news row are the same person. */
export function samePlayer(a, b) {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;

  const ta = na.split(' ');
  const tb = nb.split(' ');
  // Compare the family name last, so "van Dijk" style names still line up.
  const surnameA = ta[ta.length - 1];
  const surnameB = tb[tb.length - 1];
  if (!surnameA || surnameA !== surnameB) return false;

  const firstA = ta.length > 1 ? ta[0] : '';
  const firstB = tb.length > 1 ? tb[0] : '';
  if (!firstA || !firstB) return true;
  return firstA[0] === firstB[0];
}
