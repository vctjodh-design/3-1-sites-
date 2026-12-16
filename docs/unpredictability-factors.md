# Decoding unpredictability: the measured factor ledger

This page tests the 216-factor framework in *The factors that make football
unpredictable* against the stored record. It does not build a new model. It
answers one question for each factor: does the record show an effect, and how
large is it?

Rebuild every number here with:

```
node scripts/factor-ledger.mjs > data/factor-ledger.json
```

## The sample and the method

- 34,881 finished matches with a half-time score, 2024-01-01 to 2026-12-06.
  Extra time is excluded.
- Train on 18,609 matches before 2025-07-01. Test on the other 16,272 matches,
  from 2025-07-01 to 2026-12-06.
- Each factor group is a small model on its own. The score is AUC: 0.50 is a
  coin flip, 1.00 is a perfect order. A group is only reported if the test
  half has at least 40 cases of the incident.
- Only data known before kick-off is used for a pre-match factor. The
  half-time row uses the score, the first goal and the minute of that goal.

AUC is a ranking score. 0.60 means the model puts the matches that have the
incident above the others 60 times out of 100.

## 1. What can be decoded, incident by incident

Base rate is the share of the test matches that had the incident. The two model
columns are the held-out AUC before kick-off, and at half-time.

| Incident | Base rate | Before kick-off | At half-time |
| --- | --- | --- | --- |
| 4 or more goals | 27.5% | 0.655 | 0.830 |
| 3 or more goals | 49.3% | 0.629 | 0.834 |
| A goal in both halves | 53.7% | 0.611 | 0.844 |
| 3 or more goals in the second half | 18.4% | 0.610 | 0.566 |
| VAR incident | 9.0% | 0.609 | 0.515 |
| 2 or more goals in the second half | 43.5% | 0.597 | 0.586 |
| Comeback win after trailing at half-time | 4.7% | 0.568 | 0.674 |
| Red card in the match | 12.9% | 0.562 | 0.501 |
| Own goal in the match | 6.8% | 0.555 | 0.630 |
| A goal after the 85th minute | 28.4% | 0.555 | 0.534 |

Read it in three parts.

**Goal flow is decodable.** Before kick-off, the best groups order a 4+ goal
match at 0.655. At half-time the same question reaches 0.830. Part of that is
simple: goals already on the board count. But the gain is real, and it is the
biggest move anywhere in the ledger.

**Single events are close to a coin flip.** A red card, an own goal and a late
goal stay between 0.55 and 0.56 before kick-off. A red card stays at 0.50 at
half-time, because a red card that has not happened yet is not linked to the
score. No factor group in the record predicts them.

**The second half is already priced.** 3+ second-half goals score 0.566 at
half-time against 0.610 before kick-off. The half-time score does not improve
the call. The match profile known before kick-off already carries the signal.
This matches the finding in `docs/goal-evidence.md`: a 0-0 first half moves the
chance of 3+ second-half goals by only a few points.

Some of the half-time score comes from the definition. A side that is level at
half-time cannot win after trailing, so the comeback number is flattered. The
gain is real, but smaller than 0.674 suggests.

## 2. Which factor groups carry the signal

Held-out AUC for each group on its own.

| Group | 3+ goals | 4+ goals | 2H 3+ | Red | Own | Late | Comeback |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Market prices | 0.625 | 0.650 | 0.617 | 0.546 | 0.543 | 0.549 | 0.557 |
| League scoring rate | 0.587 | 0.611 | 0.586 | 0.544 | 0.545 | 0.538 | 0.557 |
| Form and quality | 0.584 | 0.605 | 0.570 | 0.529 | 0.549 | 0.534 | 0.569 |
| Rest and congestion | 0.500 | 0.498 | 0.498 | 0.506 | 0.502 | 0.507 | 0.501 |
| Player availability | 0.539 | 0.541 | 0.538 | 0.497 | 0.530 | 0.514 | 0.534 |
| All pre-match groups | 0.629 | 0.655 | 0.610 | 0.562 | 0.555 | 0.555 | 0.568 |

The 0.628 that availability scores on a VAR incident is odd. Availability is
probably standing in for which competitions have VAR at all. Do not read it as
injuries causing VAR.

The market is the best single group, and it is only modestly better than the
league rate. Adding form, rest and availability to the market adds almost
nothing: 0.655 against 0.650 for 4+ goals. The market already holds most of
what these groups know.

Rest and congestion are flat. They look like factors, but they do not order the
matches at all.

## 3. Measured conditions

Rate of each incident under a named condition, over all 34,881 matches.

| Condition | Matches | 3+ goals | 2H 3+ | Late goal | Red | Own | Both halves |
| --- | --- | --- | --- | --- | --- | --- | --- |
| All matches | 34,881 | 49.3% | 18.4% | 28.4% | 12.9% | 6.8% | 53.7% |
| Open league (2.70+ goals a match) | 16,066 | 56.6% | 22.9% | 31.0% | 11.8% | 7.7% | 59.7% |
| Closed league (under 2.70) | 18,461 | 42.9% | 14.5% | 26.2% | 14.0% | 6.0% | 48.4% |
| Market says goals (over 2.5 above 60%) | 7,683 | 65.1% | 28.0% | 33.2% | 10.4% | 8.3% | 66.4% |
| Both sides rested 3 days or less | 4,719 | 52.8% | 20.7% | 29.6% | 13.0% | 7.6% | 56.8% |
| A side played 3+ matches in 14 days | 5,304 | 53.2% | 20.9% | 29.2% | 12.4% | 7.6% | 57.2% |
| Form gap of 0.6 points a match or more | 10,510 | 50.1% | 19.3% | 28.5% | 12.4% | 6.3% | 54.6% |
| 6 or more players out | 5,063 | 54.7% | 21.7% | 30.3% | 13.1% | 7.9% | 58.2% |
| 0-0 at half-time | 10,925 | 16.3% | 16.3% | 26.7% | 12.4% | 3.7% | 0% |
| A goal inside 25 minutes | 14,571 | 70.6% | 19.8% | 29.1% | 12.8% | 9.1% | 78.8% |

The table shows the size of each effect:

- The league is the strongest condition known before kick-off: 56.6% against
  42.9% for 3+ goals.
- The market price is stronger than the league: 65.1% for 3+ goals, 28.0% for
  3+ second-half goals against a base of 18.4%.
- Six or more players out adds about 3 points to 3+ goals. That is a real
  effect, but a small one.
- A form gap of 10 places or more adds nothing.
- An early goal is the strongest single sign in the whole record: 70.6% for
  3+ goals. But the sign comes after kick-off.

## 4. Referees: the one official factor that holds

72% of the stored matches name a referee. For 11,350 matches, that referee had
at least 15 matches earlier in the record.

| Measure | Value |
| --- | --- |
| Cards a match (average) | 4.45 |
| Cards from the quietest 10% of referees | 3.47 |
| Cards from the busiest 10% of referees | 5.72 |
| Decoding power for a match above the card median | 0.616 |
| Decoding power for a 3+ goal match | 0.568 |

A referee keeps his card tendency. This is one of the few official factors you
can decode before kick-off. His goal tendency is weak (0.568) and does not
deserve weight.

`match_referee` is empty, so this test reads `match_facts.referee` and counts
cards from `match_events`.

## 5. Finishing: the strongest proof of real randomness

The record holds xG for 9,031 matches. For 7,685 back-to-back pairs of matches
by the same team, I compared goals minus xG in the first match with goals minus
xG in the next.

| Measure | Value |
| --- | --- |
| Goals per xG | 0.97 |
| Repeat of overperformance, next match | 0.002 |

The repeat is 0.002. There is no carry-over at all. A side that scored three
goals from one xG is not more likely to overperform again. Finishing is noise
in the short run, exactly as factor group 14 says. Any model that uses "clinical
finishing" as a team trait is fitting noise.

## 6. Goal pathways: how the goals actually arrive

`match_mechanisms` holds 201,282 tags. Each tag links a goal or a half to the
pathway that produced it, with the numbers behind it. Share of all 34,881
matches:

| Pathway | Matches | Share |
| --- | --- | --- |
| A goal from the bench | 10,488 | 30.1% |
| The keeper underperformed on a shot | 6,052 | 17.4% |
| A defensive error led to a goal | 3,796 | 10.9% |
| A goal from a cross | 2,990 | 8.6% |
| A goal from a rebound | 2,909 | 8.3% |
| A side came from behind to win | 3,082 | 8.8% |
| A keeper was unavailable | 3,657 | 10.5% |

This is the part of the framework that is already decoded. The record says how
a goal arrives. It does not say when, and it cannot say it before kick-off.

## 7. The 15 factor groups: the verdict

| Group in the framework | Status | Evidence |
| --- | --- | --- |
| 1. Tactical | Not measurable | No formation, pressing or style column before kick-off. Style appears only after the match, as goal pathways. |
| 2. Player performance | Not measurable | No pre-match player rating. `player_windows` exists but no model was tested on it. |
| 3. Psychological | Not measurable | No morale, pressure or rivalry column. |
| 4. Physical and fitness | Measured, weak | Rest and congestion order nothing (AUC 0.50). Short rest adds about 2 points to 3+ goals. |
| 5. Injuries and availability | Measured, small | 6+ out lifts 3+ goals by 5 points and 2H 3+ by 3 points. |
| 6. Match execution | Measured | Finishing overperformance does not repeat (r = 0.002). |
| 7. In-game events | Measured | Red, own goal and VAR are stored with the minute. They cannot be called before they happen (AUC 0.56). |
| 8. Refereeing | Measured | Card tendency holds (AUC 0.616). Goal tendency is weak (0.568). |
| 9. Environmental | Not measurable | No weather, pitch, altitude or temperature column. |
| 10. Game state | Measured, strongest | Half-time score and first goal lift 3+ goals to 0.834 and both halves to 0.844. |
| 11. Opponent adaptation | Not measurable | No in-match tactical change record. |
| 12. Managerial | Not measurable | No manager or substitution-plan column. |
| 13. Competition context | Not measurable | `tier` is empty for all 357 competitions and `format` says `league` for every sampled row. No cup or derby flag. |
| 14. Statistical and probability | Measured | League rate, market price and finishing noise all behave as the framework says. |
| 15. External | Not measurable | No travel, crowd or logistics column. Attendance is stored for 0% of matches. |

Four groups carry real weight: game state, the market, the league, and the
referee's card tendency. Two carry a small weight: availability and rest.
Eight cannot be tested with the stored data.

## 8. The ceiling

The honest answer to "can we decode football unpredictability" is this:

1. **Goal flow: yes, partly.** 0.65 before kick-off, 0.83 at half-time. That is
   a real edge, and it is the same edge the market holds.
2. **Single incidents: no.** A red card, an own goal, a deflected shot or a
   comeback stays near a coin flip before kick-off. The record says they are
   random at that point, and it also says they are not rare. A red card happens
   in one match in eight.
3. **The second half is already priced.** The half-time score does not improve
   the call on second-half goals (0.566 against 0.610). A model that claims to
   know which match will explode after the break is claiming something the
   record does not support.

The finding is not that the framework is wrong. It is that most of its 216
factors are not in the data. Eight of the 15 groups have no stored column at
all. The factor list says what to measure. The database is missing that part.

## 9. What would unlock the rest

In order of value for the next measurement:

1. **Weather and pitch** (group 9). Free from a match-day weather feed, joined
   by venue and kick-off time. This is the cheapest missing group.
2. **Lineups and formation** (groups 1, 2 and 12). `match_lineup_features` has
   zero rows. One lineup feed would open three groups at once.
3. **Manager and substitutions** (group 12). The substitution events are already
   stored, with minutes. Only the manager link is missing.
4. **Cup, derby and importance** (group 13). The competition table needs `tier`
   and a cup flag. The data is already in the league name.
5. **Travel distance** (group 15). The venue city is stored for a small share of
   matches. A club-city table would close it.

Until one of these lands, more modelling on the current columns will not move
the 0.65 ceiling. The next gain is in new columns, not in a bigger model.
