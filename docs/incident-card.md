# The pre-match incident card

The Incidents tab gives every stored fixture on a date four goal-flow chances
and ranks the day by their average. No team-history model is used.

Rebuild the model with `npm run model:train:incidents`. Grade the card against
the stored record with `npm run check:incidents -- 2026-10-01 2026-12-06`.

## The four incidents

These are the incidents the factor ledger (`docs/unpredictability-factors.md`)
scored above 0.55 before kick-off:

| Incident | Base rate | Before kick-off (ledger) |
| --- | --- | --- |
| 3+ goals | 49.7% | 0.629 |
| 4+ goals | 27.6% | 0.655 |
| A goal in both halves | 54.0% | 0.611 |
| 3+ second-half goals | 18.4% | 0.610 |

A red card, an own goal, a comeback and a late goal all scored at or below
0.568, so the card does not list them.

## Inputs

Sixteen features in five groups, the ones that scored in the ledger:

- **Market prices**: over 2.5, over 3.5, both teams to score, draw, and the
  gap between the two 1X2 prices.
- **League scoring rate**: goals a match in that league, pulled toward the
  whole record with 30 matches.
- **Form and quality**: points gap, goals scored, goals conceded, form gap and
  opponent strength.
- **Rest**: shortest rest, rest gap, and the most matches in 14 days.
- **Availability**: players out on both sides and the gap between them.

A missing input counts as the training average (zero after standardising). It
is not filled with a guess.

## The model

Four logistic heads, one per incident, trained on 18,609 matches before
2025-07-01 and scored on the 16,272 matches after it. The features are built by
`lib/incidentModel.js`, the same builder the card uses at run time.

| Incident | Base (test) | Mean chance | AUC | Brier skill |
| --- | --- | --- | --- | --- |
| 3+ goals | 49.7% | 48.9% | 0.626 | 0.048 |
| 4+ goals | 27.6% | 27.5% | 0.651 | 0.059 |
| Both halves | 54.0% | 53.6% | 0.603 | 0.033 |
| 3+ second-half goals | 18.4% | 18.5% | 0.620 | 0.028 |

Mean chance tracks the base rate within one point on all four, so the chances
are calibrated, not just ordered.

## Grading the card at run time

`npm run check:incidents -- 2026-10-01 2026-12-06` grades the card as the page
builds it, on 1,955 finished matches over 59 dates:

| Incident | Base | Mean chance | AUC | Brier skill |
| --- | --- | --- | --- | --- |
| 3+ goals | 53.4% | 53.4% | 0.631 | 0.050 |
| 4+ goals | 31.9% | 32.3% | 0.649 | 0.059 |
| Both halves | 56.0% | 57.4% | 0.619 | 0.041 |
| 3+ second-half goals | 22.2% | 21.2% | 0.631 | 0.035 |

The chance groups rise in order for all four incidents. For 4+ goals, the
lowest fifth of matches scored 18% and the highest fifth scored 50%.

The ranking holds too. The top 16 of each day against the rest:

| Incident | Top 16 | Rest | Lift |
| --- | --- | --- | --- |
| 3+ goals | 61.9% | 48.1% | 1.29x |
| 4+ goals | 40.4% | 26.7% | 1.51x |
| Both halves | 62.2% | 52.2% | 1.19x |
| 3+ second-half goals | 28.3% | 18.4% | 1.54x |

## How the card is built

- Fixtures come from the stored upcoming list and the finished match table for
  the date.
- Prices come from the upcoming record when present, otherwise from the close
  odds snapshot.
- Form, rest and availability come from the team windows and availability
  snapshots for that fixture. When a past fixture has no window row, those
  features stay missing and the chance leans on prices and the league rate.
- The card score is the average of the four chances. The card is sorted by it.
- A finished match shows its score and marks each incident that hit.
