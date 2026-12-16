'use strict';

/**
 * The call sheet.
 *
 * The script simulator already answers four separate questions per fixture:
 * who wins, how many goals, whether both sides score, and when the first goal
 * arrives. This module turns those into one committed call per market, each
 * carrying the probability it was read at, a conservative confidence grade and
 * the internal number that produced it. It is a conductor, not a second model:
 * every probability is taken from the served read or derived from its λ.
 *
 * Timing is the one thing the simulator does not simulate. It is read from the
 * stored first-goal minutes of the corpus as a survival curve, time-scaled by
 * the fixture's own expected goals: a 2.0-goal match shifts the curve later,
 * a 3.6-goal match shifts it earlier. That is why 1–20′ comes out near 37%,
 * not the 50% a flat Poisson would claim.
 */

const WINDOWS = [
  { key: 'early', label: '1–20′', from: 0, to: 20 },
  { key: 'middle', label: '21–28′', from: 20, to: 28 },
  { key: 'late', label: '29–90′', from: 28, to: 90 },
];

const RANK = { high: 2, medium: 1, low: 0 };

const num = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const round = (value, digits = 4) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  const factor = 10 ** digits;
  return Math.round(parsed * factor) / factor;
};

const pct = (value) => `${(value * 100).toFixed(0)}%`;

function survivalAt(points, minute) {
  if (!Array.isArray(points) || !points.length) return null;
  if (minute <= points[0][0]) return points[0][1];
  for (let index = 1; index < points.length; index += 1) {
    const [rightMinute, rightValue] = points[index];
    const [leftMinute, leftValue] = points[index - 1];
    if (minute <= rightMinute) {
      if (rightMinute === leftMinute) return rightValue;
      const weight = (minute - leftMinute) / (rightMinute - leftMinute);
      return leftValue + (rightValue - leftValue) * weight;
    }
  }
  return points[points.length - 1][1];
}

/**
 * First-goal windows from the served λ.
 * `timing` is { points, corpusLambda, matches } produced by firstGoalCurve().
 */
export function goalTimingWindows({ lambdaHome, lambdaAway, timing }) {
  const home = num(lambdaHome);
  const away = num(lambdaAway);
  if (home === null || away === null || !timing?.points?.length) return null;
  const total = home + away;
  if (!(total > 0)) return null;
  const corpus = num(timing.corpusLambda) || total;
  // A fixture with more expected goals than the corpus burns its clock faster:
  // its minute 20 is the corpus's minute 20 * scale.
  const scale = total / corpus;
  const anyGoal = 1 - Math.exp(-(num(timing.dispersion) || 1) * total);
  const windows = WINDOWS.map((window) => {
    const opened = survivalAt(timing.points, window.from * scale);
    // The match still ends at 90 whatever the scaling, so the last window closes
    // on the whistle rather than on a scaled minute short of it.
    const closed = window.to >= 90 ? 0 : survivalAt(timing.points, window.to * scale);
    return {
      key: window.key,
      label: window.label,
      from: window.from,
      to: window.to,
      probability: round(anyGoal * Math.max(0, opened - closed)),
    };
  });
  return {
    any_goal: round(anyGoal),
    goalless: round(1 - anyGoal),
    scale: round(scale, 3),
    windows,
    basis: `${timing.matches ?? 'stored'} first-goal minutes, time-scaled by λ ${total.toFixed(2)} against the corpus ${corpus.toFixed(2)}`,
    dispersion: round(num(timing.dispersion) || 1, 3),
  };
}

function grade(probability, margin, bars) {
  if (probability >= bars.highP && margin >= bars.highMargin) return 'high';
  if (probability >= bars.mediumP && margin >= bars.mediumMargin) return 'medium';
  return 'low';
}

const TERNARY = { highP: 0.65, highMargin: 0.25, mediumP: 0.5, mediumMargin: 0.1 };
const BINARY = { highP: 0.66, highMargin: 0, mediumP: 0.56, mediumMargin: 0 };

function outcomeRow(read) {
  const p1 = num(read.p1);
  const pX = num(read.pX);
  const p2 = num(read.p2);
  if (p1 === null || pX === null || p2 === null) return null;
  const options = [
    { call: '1', label: 'Home win', probability: p1 },
    { call: 'X', label: 'Draw', probability: pX },
    { call: '2', label: 'Away win', probability: p2 },
  ].sort((a, b) => b.probability - a.probability);
  const [top, next] = options;
  const margin = top.probability - next.probability;
  const phases = Array.isArray(read.phases) ? read.phases : [];
  const first = phases[0];
  const λh = num(read.lambda_home);
  const λa = num(read.lambda_away);
  const reason = λh !== null && λa !== null
    ? `λ ${λh.toFixed(2)}–${λa.toFixed(2)}${first ? ` · first 15′ ${num(first.lambda_home)?.toFixed(2) ?? '—'}–${num(first.lambda_away)?.toFixed(2) ?? '—'}` : ''}`
    : null;
  return {
    market: '1x2',
    market_label: '1X2',
    call: top.call,
    label: top.label,
    probability: round(top.probability),
    margin: round(margin),
    runner_up: next.label,
    confidence: grade(top.probability, margin, TERNARY),
    reason,
  };
}

function binaryRow({ read, key, marketLabel, positive, negative, value }) {
  const probability = num(value);
  if (probability === null) return null;
  const over = probability >= 0.5;
  const margin = Math.abs(2 * probability - 1);
  return {
    market: key,
    market_label: marketLabel,
    call: over ? positive.key : negative.key,
    label: over ? positive.label : negative.label,
    probability: round(over ? probability : 1 - probability),
    margin: round(margin),
    runner_up: over ? negative.label : positive.label,
    confidence: grade(over ? probability : 1 - probability, margin, BINARY),
    reason: null,
  };
}

export function composeVerdict(read, { timing = null } = {}) {
  if (!read) return null;
  const outcome = outcomeRow(read);
  if (!outcome) return null;

  const λh = num(read.lambda_home);
  const λa = num(read.lambda_away);
  const total = λh !== null && λa !== null ? λh + λa : null;
  const corpus = num(timing?.corpusLambda);

  if (total) {
    outcome.reason = `${outcome.reason ?? ''}${outcome.reason ? ' · ' : ''}total ${total.toFixed(2)}${corpus ? ` vs corpus ${corpus.toFixed(2)}` : ''}`;
  }

  const over = binaryRow({
    read,
    key: 'ou25',
    marketLabel: 'O/U 2.5',
    positive: { key: 'over', label: 'Over 2.5' },
    negative: { key: 'under', label: 'Under 2.5' },
    value: read.over25,
  });
  if (over && total) {
    over.reason = `simulated goals: ${pct(num(read.over25) ?? 0)} of phase scripts clear 2.5${corpus ? `, corpus mean ${corpus.toFixed(2)}` : ''}`;
  }

  const btts = binaryRow({
    read,
    key: 'btts',
    marketLabel: 'BTTS',
    positive: { key: 'yes', label: 'Both teams score' },
    negative: { key: 'no', label: 'At least one blank' },
    value: read.btts,
  });
  if (btts && λh !== null && λa !== null) {
    btts.reason = `blank chances ${pct(Math.exp(-λh))} home · ${pct(Math.exp(-λa))} away`;
  }

  const markets = [outcome, over, btts].filter(Boolean);

  const timingRead = goalTimingWindows({ lambdaHome: λh, lambdaAway: λa, timing });
  if (timingRead) {
    const ranked = [...timingRead.windows].sort((a, b) => b.probability - a.probability);
    const [top, next] = ranked;
    markets.push({
      market: 'first_goal',
      market_label: 'First goal',
      call: top.key,
      label: top.label,
      probability: round(top.probability),
      margin: round(top.probability - next.probability),
      runner_up: next.label,
      confidence: grade(top.probability, top.probability - next.probability, {
        highP: 0.5, highMargin: 0.15, mediumP: 0.4, mediumMargin: 0.05,
      }),
      reason: `${timingRead.basis}; ${pct(timingRead.any_goal)} chance of any goal`,
    });
  }

  // The venue-split product can compound two sub-1 ratios into a λ the corpus
  // never produces (Brighton–Newcastle read 0.81 for a Premier League match).
  // A base rate that far out is not a strong call, whatever the simulation says,
  // so every market it drives drops to low confidence and says why.
  const ratio = total && corpus ? total / corpus : null;
  const skewed = ratio !== null && (ratio < 0.7 || ratio > 1.5);
  if (skewed) {
    const note = `λ ${total.toFixed(2)} is ${ratio.toFixed(2)}× the corpus ${corpus.toFixed(2)}: base rate outside the believable range`;
    for (const row of markets) {
      row.confidence = 'low';
      row.reason = note;
      row.unreliable = true;
    }
  }

  const headline = [...markets].sort((a, b) => (RANK[b.confidence] - RANK[a.confidence]) || (b.margin - a.margin) || (b.probability - a.probability))[0];
  const firm = markets.filter((row) => row.confidence !== 'low');
  const ticket = firm.length ? firm.map((row) => row.label).join(' · ') : headline.label;

  const open = over?.call === 'over' && btts?.call === 'yes';
  const tight = over?.call === 'under' && btts?.call === 'no';
  const tone = open ? 'open, both-score game' : tight ? 'tight, low-event game' : 'split read: the goal line and the both-score line disagree';
  const timingCall = markets.find((row) => row.market === 'first_goal');

  return {
    call: headline.call,
    label: headline.label,
    probability: headline.probability,
    margin: headline.margin,
    runner_up: headline.runner_up,
    confidence: headline.confidence,
    headline_market: headline.market_label,
    sentence: `${headline.label} — ${pct(headline.probability)} on ${headline.market_label}, ${pct(headline.margin)} clear of ${String(headline.runner_up ?? '').toLowerCase()}; ${headline.confidence} confidence.`,
    markets,
    reliability: {
      lambda_total: total === null ? null : round(total, 3),
      corpus: corpus === null ? null : round(corpus, 3),
      ratio: ratio === null ? null : round(ratio, 3),
      skewed,
    },
    ticket,
    timing: timingRead,
    script: `${tone}; ${outcome.label.toLowerCase()} on the result; first goal ${timingCall ? timingCall.label : '—'}.`,
    note: `Four calls from one distribution, each at the probability shown: at ${pct(headline.probability)} the headline pick is wrong about ${pct(1 - headline.probability)} of the time.`,
    caveat: 'A call sheet, not a guarantee. Confidence grades are set conservatively because the engine\'s own backtest shows its 60–70% bins realising nearer 53%.',
  };
}
