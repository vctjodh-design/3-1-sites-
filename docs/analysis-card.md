# The pre-match analysis card

The Analysis tab predicts every stored fixture on a date and ranks the day by
the confidence of the result call.

Rebuild the model with `npm run model:train:analysis`. Grade the card against
the stored record with `npm run check:analysis -- 2026-10-01 2026-12-06`.

## What each fixture gets

- Home win, draw and away win chances (one three-way softmax head).
- Expected goals for each side and for the match (three linear heads).
- Over 1.5, over 2.5, over 3.5 and both-teams-to-score chances (four logistic
  heads).
- The three most likely scores, from the expected goals (Poisson).
- A result call: the outcome with the highest chance. The card is ranked by
  that chance.

## Inputs

Eighteen features in five groups, the pre-match groups that scored in the
factor ledger:

- **Market prices**: home, draw and away implied chance (1 / price), over 2.5,
  over 3.5 and both teams to score implied chance.
- **League scoring rate**: goals a match in that league, pulled toward the
  whole record with 30 matches.
- **Form and quality**: points gap, goals scored gap, goals conceded gap, form
  gap and average opponent strength.
- **Rest**: shortest rest, rest gap, and the most matches in 14 days.
- **Availability**: players out on each side and the gap between them.

A missing input counts as the training average (zero after standardising).
It is not filled with a guess.

## The model

Trained on 18,640 matches before 2025-07-01 and scored on the 16,302 matches
after it. The features are built by `lib/analysisModel.js`, the same builder
the card uses at run time.

| Output | Base | Mean predicted | Score |
| --- | --- | --- | --- |
| Result call accuracy | 43.4% home | 52.3% mean top chance | 51.8% |
| Result log loss | 1.0706 | 0.9818 | skill 0.083 |
| Total goals | 2.65 | 2.62 | MAE 1.272 |
| Home goals | 1.49 | 1.46 | MAE 0.914 |
| Away goals | 1.16 | 1.16 | MAE 0.829 |
| Over 1.5 | 73.5% | 72.0% | AUC 0.622, Brier skill 0.033 |
| Over 2.5 | 49.7% | 48.8% | AUC 0.626, Brier skill 0.048 |
| Over 3.5 | 27.6% | 27.4% | AUC 0.651, Brier skill 0.059 |
| Both teams score | 51.6% | 49.9% | AUC 0.585, Brier skill 0.021 |

Mean chance tracks the base rate within about two points on every line, so the
chances are calibrated, not just ordered.

## Grading the card at run time

`npm run check:analysis -- 2026-10-01 2026-12-06` grades the card as the page
builds it, on 1,956 finished matches over 59 dates:

| Output | Base | Mean chance | Score |
| --- | --- | --- | --- |
| Result pick | home 44.3%, draw 24.4%, away 31.3% | 54.1% mean top chance | accuracy 53.7%, log loss skill 0.104 |
| Total goals | 2.86 | 2.83 | MAE 1.338 |
| Home goals | 1.56 | 1.55 | MAE 0.940 |
| Away goals | 1.30 | 1.27 | MAE 0.875 |
| Over 1.5 | 76.5% | 75.7% | AUC 0.626, Brier skill 0.033 |
| Over 2.5 | 53.4% | 53.6% | AUC 0.630, Brier skill 0.049 |
| Over 3.5 | 31.9% | 32.1% | AUC 0.651, Brier skill 0.061 |
| Both teams score | 54.3% | 52.8% | AUC 0.583, Brier skill 0.016 |

The ranking holds: the top 16 of each day called the result right 68.0% of the
time (750 matches) against 44.9% for the rest of the day (1,206 matches).

## How the card is built

- Fixtures come from the stored upcoming list and the finished match table for
  the date.
- Prices come from the upcoming record when present, otherwise from the close
  odds snapshot.
- Form, rest and availability come from the team windows and availability
  snapshots for that fixture. When a past fixture has no window row, those
  features stay missing and the prediction leans on prices and the league rate.
- A finished match shows its score and marks the result call and each goal line
  with ✓ or ✗.
- A fixture with no price recorded says so on the card.
