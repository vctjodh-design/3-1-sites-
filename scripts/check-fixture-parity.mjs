#!/usr/bin/env node
/**
 * Assert that a live /api/prediction payload and scripts/score-fixture.mjs
 * produce the same M1, M2 and M4 numbers to four decimals.
 */
import fs from 'node:fs';
import path from 'node:path';

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : null;
}

const livePath = arg('live');
const offlinePath = arg('offline');
if (!livePath || !offlinePath) {
  console.error('usage: node scripts/check-fixture-parity.mjs --live live.json --offline offline.json');
  process.exit(2);
}

const livePayload = JSON.parse(fs.readFileSync(path.resolve(livePath), 'utf8'));
const live = livePayload.pipeline;
const offline = JSON.parse(fs.readFileSync(path.resolve(offlinePath), 'utf8'));
if (!live) throw new Error('live payload has no pipeline block');

const failures = [];
const near = (label, a, b) => {
  if ((a == null) !== (b == null)) {
    failures.push(`${label}: ${a} vs ${b}`);
    return;
  }
  if (a == null) return;
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number(a.toFixed(4)) !== Number(b.toFixed(4))) failures.push(`${label}: ${a} vs ${b}`);
  } else if (String(a) !== String(b)) {
    failures.push(`${label}: ${a} vs ${b}`);
  }
};
const nearArray = (label, a, b) => {
  if (a == null && b == null) return;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    failures.push(`${label}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    return;
  }
  a.forEach((value, index) => near(`${label}[${index}]`, value, b[index]));
};

if (live.version !== offline.version) failures.push(`version: ${live.version} vs ${offline.version}`);
near('m1.p1', live.m1.p1, offline.m1.p1);
near('m1.pX', live.m1.pX, offline.m1.pX);
near('m1.p2', live.m1.p2, offline.m1.p2);
near('m1.lambda_home', live.m1.lambda_home, offline.m1.lambda_home);
near('m1.lambda_away', live.m1.lambda_away, offline.m1.lambda_away);
near('m1.p_over25', live.m1.p_over25, offline.m1.p_over25);
near('m1.p_btts', live.m1.p_btts, offline.m1.p_btts);
nearArray('m2.probs', live.m2.probs, offline.m2.probs);
near('m3.red_per_min', live.m3.red_per_min, offline.m3.red_per_min);
near('m3.penalty_share', live.m3.penalty_share, offline.m3.penalty_share);
near('m3.penalties', live.m3.penalties, offline.m3.penalties);
near('m4.p1', live.m4.p1, offline.m4.p1);
near('m4.pX', live.m4.pX, offline.m4.pX);
near('m4.p2', live.m4.p2, offline.m4.p2);
near('m4.over25', live.m4.over25, offline.m4.over25);
near('m4.btts', live.m4.btts, offline.m4.btts);
for (const key of ['red_any', 'red_home', 'red_away', 'penalty', 'early_goal', 'first_goal_home', 'first_goal_away', 'no_goal']) {
  near(`m4.incidents.${key}`, live.m4.incidents?.[key], offline.m4.incidents?.[key]);
}
near('m4.confidence.half_width', live.m4.confidence?.half_width, offline.m4.confidence?.half_width);
nearArray('m4.top', (live.m4.top || []).flat(), (offline.m4.top || []).flat());

if (failures.length) {
  console.error(`PARITY FAIL (${failures.length})`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log(`PARITY PASS · ${livePayload.key || live.seed_key} · artifact ${live.version} · four decimals`);
