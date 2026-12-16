/**
 * Results settle on 90 minutes.
 *
 * 1X2, both-teams-to-score, over/under and the per-match goal totals all settle
 * on regulation time, so a knockout tie that finished 0-0 in 90 minutes and was
 * won in extra time is a draw — not a home or away win. The sources publish the
 * score after extra time (`AET`) plus the running half scores, so the counting
 * score has to be reconstructed rather than copied:
 *
 *   · the sum of the halves that are not extra time, or
 *   · the final score minus every goal logged after 90 minutes,
 *
 * and the score after extra time is kept beside it as a reference. Nothing here
 * guesses: when extra time is known but the 90-minute score cannot be rebuilt,
 * `regulationKnown` is false and the caller stores the match without a 1X2 label.
 */

const EXTRA = /extra|penalt|shoot/i;

function number(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Halves whose goals count towards the 90-minute result. */
export function regulationHalves(halves) {
  return (Array.isArray(halves) ? halves : []).filter((half) => !EXTRA.test(String(half?.name || '')));
}

/** Halves played after 90 minutes. */
export function extraHalves(halves) {
  return (Array.isArray(halves) ? halves : []).filter((half) => EXTRA.test(String(half?.name || '')));
}

function sumOf(halves) {
  if (!Array.isArray(halves) || !halves.length) return null;
  let home = 0;
  let away = 0;
  for (const half of halves) {
    const h = number(half?.home);
    const a = number(half?.away);
    if (h === null || a === null) return null;
    home += h;
    away += a;
  }
  return { home, away };
}

export function regulationFromHalves(halves) {
  return sumOf(regulationHalves(halves));
}

export function extraFromHalves(halves) {
  return sumOf(extraHalves(halves));
}

/**
 * A goal counts after 90 when it is logged in an extra-time half, when it is
 * past 90' in a feed that does not label the half, and never when the feed says
 * it was scored in the first or second half (that is stoppage time).
 */
export function goalInExtraTime(goal) {
  const half = String(goal?.half || '');
  if (EXTRA.test(half)) return true;
  if (/1st|first|2nd|second|half/i.test(half)) return false;
  const minute = number(String(goal?.minute ?? '').replace(/[^0-9]/g, ''));
  return minute !== null && minute > 90;
}

function sideOf(goal) {
  const side = String(goal?.side ?? '').toLowerCase();
  if (side === '1' || side === 'home') return 'home';
  if (side === '2' || side === 'away') return 'away';
  return null;
}

/**
 * The counting score plus what happened after 90.
 *
 * @param {object} input
 * @param {{home:number,away:number}|null} input.finalScore  score after extra time
 * @param {Array} input.halves                               running half scores
 * @param {Array} input.goals                                match events with minute/side
 * @param {string} input.statusLabel                         the board's AET/AP/PEN marker
 * @returns {{extraTime:boolean,label:string,final:object|null,score:object|null,
 *   regulationKnown:boolean,shootout:boolean}}
 */
export function resolveRegulation({ finalScore = null, halves = [], goals = [], statusLabel = '' } = {}) {
  const label = String(statusLabel || '').trim().toUpperCase();
  const marked = /^(AET|AP|PEN|PENS|PENALTIES)$/.test(label);
  const extra = extraFromHalves(halves);
  const after = (Array.isArray(goals) ? goals : []).filter(goalInExtraTime);
  const final = finalScore
    ? { home: number(finalScore.home), away: number(finalScore.away) }
    : null;

  let regulation = regulationFromHalves(halves);
  let fromGoals = false;
  if (!regulation && final && final.home !== null && final.away !== null && after.length) {
    let home = final.home;
    let away = final.away;
    for (const goal of after) {
      const side = sideOf(goal);
      if (side === 'home') home -= 1;
      else if (side === 'away') away -= 1;
    }
    if (home >= 0 && away >= 0) {
      regulation = { home, away };
      fromGoals = true;
    }
  }

  const extraTime = marked || Boolean(extra) || fromGoals;
  return {
    extraTime,
    label: /^(AP|PEN|PENS|PENALTIES)$/.test(label) ? 'PEN' : 'AET',
    final,
    score: regulation || final,
    regulationKnown: Boolean(regulation),
    shootout: /^(AP|PEN|PENS|PENALTIES)$/.test(label),
  };
}
