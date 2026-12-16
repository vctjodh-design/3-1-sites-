# Second half: what the research says, and the model it produced

The tab answers one question: **will this match score 3 or more goals after the
break?** The record says that happens in about **18%** of matches (34,264 stored
matches with a half-time score). It is a rare event, so the model must be honest
about a low number and must not pretend that every match is a candidate.

## What was read

Forty-odd sources were read before the model was written. They fall into five
groups.

### Goal timing and base rates

- Premier League, "When do teams score most goals" — second halves now carry 59% of goals.
  https://www.premierleague.com/en/news/4763290/fast-starts-or-big-finishes-when-every-club-scores-the-most-goals
- Opta Analyst, goal timings 2026/27 — 41% of goals before the break, the lowest on record.
  https://theanalyst.com/articles/premier-league-goal-timings-2026-27-stats
- StatPair, goal in both halves by league — 54.6% of matches score in both halves; the halves are close to independent.
  https://statpair.com/blog/goal-in-both-halves-stats-by-league
- StatPair, first half vs second half — 1.16 goals before the break, 1.52 after.
  https://statpair.com/blog/first-half-second-half-statistics-hidden-value
- StatPair, over 2.5 by league — 52.1% of matches pass 2.5; extreme teams drift back to average.
  https://statpair.com/blog/over-2-5-goals-stats-by-league
- 1x2stats, second-half goal counts — 3+ in the second half lands in 18–26% of matches by league.
  https://1x2stats.com/en-gb/statistics/bets/number-of-goals/second-half
- FootyMetrics, second-half stats — over 1.5 second-half goals by league and team.
  https://www.footymetrics.com/statistics/second-half
- Novanta Lab, second-half goals and comebacks by league.
  https://www.novantalab.com/second-half
- Footiqo, league second-half averages.
  https://footiqo.com/statistics/leagues/goals/second-half
- Statometrics, league goal tables.
  https://www.statometrics.com/stats
- FootyStats, Premier League half splits.
  https://footystats.org/england/premier-league
- PitchLab, first and second half goals by team.
  https://pitchlabstats.com/league/eng-premier-league/halves
- BettingOffers, first vs second half across four English divisions.
  https://www.bettingoffers.org.uk/football/are-more-goals-scored-in-the-first-or-second-half-in-football
- FreeBetOffers, first vs second half by club.
  https://www.freebetoffers.org.uk/average-first-half-vs-second-half-goals-in-major-football
- FootyMonitor, goal timing — 55.1% of goals after the break; 23% after minute 75.
  https://footymonitor.com/data/football-goal-timing
- Football-BBC, is the second-half pattern real — 44:56 split over 4,560 matches.
  https://football-bbc.com/goal-statistics/first-half-vs-second-half-goals-pattern
- Sportingpedia, half splits for all 96 teams in the big five.
  https://www.sportingpedia.com/2024/10/17/first-vs-second-half-goal-distribution-across-europes-top-5-leagues-scoring-patterns-of-all-96-teams
- Bettingstats, how to read late-game patterns.
  https://bettingstats.org/blog/second-half-goal-statistics

### Does a half-time score or a team habit carry forward?

- StatPair, what happens after half-time (19,568 matches) — 1.36 second-half goals after 0-0, 1.51 after 2-0; the trailing side takes more shots but does not outscore.
  https://statpair.com/blog/half-time-score-second-half-stats-data-study
- The Power of Goals, predicting second-half performance — first-half goals add little once the pre-match expectation is known.
  http://thepowerofgoals.blogspot.com/2011/10/predicting-second-half-performance.html
- James Grayson, are first-half goals predictive — a moderate rise only.
  https://jameswgrayson.wordpress.com/2013/12/31/are-goals-scored-in-the-first-half-predictive-of-goals-scored-in-the-second/
- Racing Post, the past tells us little about future goal times — segment-to-segment correlation near 0.2.
  https://www.racingpost.com/sport/football-tips/the-assist/the-past-tells-us-precious-little-about-future-premier-league-goal-times-anpSb4m6TJ9k
- On Course Profits, first-half score line — 0-0 is the least likely half-time score to produce a second-half goal.
  https://www.oncourseprofits.com/using-the-first-half-score-line-to-find-value-trades-in-the-second-half-of-football-matches
- Performance Odds, late goals and momentum — regression to the mean is brutal in late-goal stories.
  https://www.performanceodds.com/football-stats-trends/second-half-football-stats-late-goals-comebacks-momentum
- Cloudbet, teams that improve after the winter break.
  https://www.cloudbet.com/en/blog/sports/which-teams-perform-best-in-the-2nd-half-of-the-season

### Why goals arrive late

- BBC Sport, why late goals are more common — five substitutions and tired defenders.
  https://www.bbc.com/sport/football/articles/cly9q9nrgdxo
- Premier League, why late goals are at a record high — squad depth, set pieces, closer games.
  https://www.premierleague.com/en/news/4437338/opta-analysis-of-why-more-late-goals-are-being-scored-in-2025-26-premier-league-season
- Premier League, new added time rules — 38% more time past 90 minutes, 77% more goals there.
  https://www.premierleague.com/en/news/3860720
- Premier League, record goals total — added time is 11.4% of the match and 12.8% of the goals.
  https://www.premierleague.com/en/news/3978045
- Observer, the late, late show.
  https://observer.co.uk/news/sport/article/why-the-premier-league-has-turned-into-the-late-late-show
- Reuters, stoppage-time goals at the World Cup.
  https://www.reuters.com/graphics/SOCCER-WORLDCUP/STOPPAGE/gkvlzdxjrvb
- Heliyon, goals, substitutions and fouls in the big five — substitutions move goals mainly in the second half.
  https://www.cell.com/heliyon/fulltext/S2405-8440(24)03045-7
- ScienceDirect, the right man in the right place — scoring chance rises after a side's first two substitutions and falls after the opponent's.
  https://www.sciencedirect.com/science/article/abs/pii/S1469029221000169
- PMC, substitution decisions at EURO 2024 — best effect between minutes 60 and 85.
  https://pmc.ncbi.nlm.nih.gov/articles/PMC12287015
- BBC, low block explained.
  https://www.bbc.co.uk/sport/football/articles/c785rxj5gp2o
- BBC, breaking down a low block — set pieces are the main key.
  https://www.bbc.com/sport/football/articles/cew8qnqqgqzo
- Stats Perform, how teams approach the closing period.
  https://www.statsperform.com/resource/how-do-teams-approach-the-opening-and-closing-periods-of-a-game
- StatsBomb, score effects — the leading side scores 52.9% of the remaining goals despite fewer shots.
  https://blogarchive.statsbomb.com/articles/soccer/score-effects
- PLOS One, throw-ins late in the match — more goal attempts in the last 15 minutes.
  https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0294317
- A Football Report, the 80th minute effect.
  https://afootballreport.com/blog/the-80th-minute-effect-why-late-goals-are-more-predictable-than-you-think
- HalfBetTips, late goal markets.
  https://halfbettips.com/articles/second-half-soccer

### Models and in-play signals

- UCL thesis, modelling the in-play market — a first-half indicator model with 18 inputs predicts second-half goal intensity.
  https://discovery.ucl.ac.uk/id/eprint/10115386/1/Divos__thesis.pdf
- arXiv, in-play goal model — the goal hazard is flat in the first half and rises sharply in the second (shape 0.98 against 1.40).
  https://arxiv.org/html/2605.16066
- Nature, in-play forecasting with event and positional data.
  https://www.nature.com/articles/s41598-021-03157-3
- PMC, the same study — first-half goals add little over the pre-game expectation.
  https://pmc.ncbi.nlm.nih.gov/articles/PMC8683419
- ScienceDirect, stochastic modelling with dynamic regressors.
  https://www.sciencedirect.com/science/article/abs/pii/S0169207025001025
- Springer, forecasting the opening goal of the second half — passes, corners and saves matter.
  https://link.springer.com/article/10.1007/s00180-024-01558-2
- Springer, modelling soccer outcomes — hierarchical Poisson against Bradley-Terry.
  https://link.springer.com/article/10.1007/s10994-018-5741-1
- PLOS One, expected goals — xG beats raw goals for future prediction.
  https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0282295
- Frontiers, EPV against xG in the Bundesliga.
  https://www.frontiersin.org/journals/sports-and-active-living/articles/10.3389/fspor.2025.1713852/full
- arXiv, adjusting offensive production for game context — production falls as the score gap grows.
  https://arxiv.org/html/2508.04008v1
- PLOS One, goals just before half time — a goal then lowers that side's second-half scoring.
  https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0194255
- PMC, the same study.
  https://pmc.ncbi.nlm.nih.gov/articles/PMC5843336
- PMC, scoring sequences in the Portuguese league — a second-half first goal triples the chance of a second.
  https://pmc.ncbi.nlm.nih.gov/articles/PMC6231341
- Predictology, first-half xG as a pressure gauge.
  https://www.predictology.co/blog/1st-half-expected-goals-vs-2nd-half-expected-goals-which-is-better-for-your-in-play-football-trading
- Hudl, next-goal signals — high turnovers produce goals at 2.5 times the normal rate.
  https://www.hudl.com/blog/football-analytics-patterns-to-predictions
- Data Edge, live pressure rating.
  https://dataedgefootball.com/en/in-play-football-stats
- GitHub, FootyPreds live predictor — live xG, shots, big chances, pace.
  https://github.com/danut99/FootyPreds-Live-Predictions

### Betting practice and honest testing

- AccuratePredict, second-half goal predictions explained.
  https://accuratepredict.com/news/second-half-goal-predictions-explained
- Goal Profits, second-half trading.
  https://www.goalprofits.com/second-half-goals-trading-strategy/
- OddAlerts, in-play setups — 2H over 1.5 with 7+ shots on target and a live threat score.
  https://www.oddalerts.com/guides/in-play-football-betting-strategy-guide
- SportsBoom, the three drivers of second-half value.
  https://www.sportsboom.co.uk/betting/second-half-goals-betting-explained
- ANL, goal in the second half.
  https://anl.bet/football-betting-strategy-for-goal-in-the-second-half
- OnTheBallBets, first and second half markets.
  https://www.ontheballbets.com/betting-guides/football/betting-markets/goals/first-second-half
- Bettingstats, pricing a late goal with Poisson.
  https://bettingstats.org/blog/late-goal-betting-explained
- Sportmonks, time-series cross-validation.
  https://www.sportmonks.com/glossary/time-series-cross-validation
- FootballProofAI, walk-forward validation.
  https://footballproofai.com/research/walk-forward-football-model-validation
- GoalIQ, backtesting a football model.
  https://www.goaliqai.com/backtesting-a-football-betting-model-explained
- scikit-learn, probability calibration.
  https://scikit-learn.org/stable/modules/calibration.html
- SAGE, can simple models beat the odds — isotonic calibration of raw probabilities.
  https://journals.sagepub.com/doi/10.1177/22150218261416681
- GitHub, a Dixon-Coles plus xG model with a walk-forward backtest and no edge over the market.
  https://github.com/Jatzo/football-value-model
- GitHub, a calibrated engine with a chronological holdout.
  https://github.com/JanoTheDev/football-prediction-engine
- GitHub, a match model with walk-forward refits and log loss, Brier and calibration error.
  https://github.com/Reymes/football-match-prediction/blob/main/ARCHITECTURE.md

## What the ideas became

| Idea from the reading | Where it lives |
| --- | --- |
| Second halves score more, but the size differs by league | Layer 1: the league's own second-half rate, shrunk to the record |
| 3+ in the second half is rare (18–26%) | The base rate the tab prints, and the calibration prior |
| The halves are close to independent | The first half is a separate Poisson rate, not a slice of the total |
| A team's own scoring carries over, how open its games are carries over less | Layer 2: per-side second-half rates, shrunk by 8 practice matches |
| Late goals come from fatigue, substitutions and chasing | Ideas `congested`, `chase`, `mismatch` |
| A trailing side shoots more but converts worse | `chase` measures how often a side trails at the break, not just that it shoots |
| The goal hazard rises sharply in the second half | The second half is read on its own half-time rates |
| Extreme team rates drift back to average | Shrinkage on every side rate, and L2 on every weight |
| A model must be tested forward in time | The record is split at a date; the test slice is never fitted |
| Probabilities need calibration | A monotone map fitted on a held-back slice of the training window |
| Profit alone is a noisy test | The check reports log loss, Brier, calibration and hit rate |

## The layers

1. **Environment** — the league's second-half rate, first-half rate, goal rate and
   how often its matches pass 3 after the break. Shrunk to the whole record.
2. **Sides** — each team's first-half and second-half scored and conceded rates,
   its share of goals after the break, how often it trails at the break, and how
   often its matches already pass 3 after the break.
3. **Matchup** — the two sides read as two Poisson halves: an expected first-half
   total, an expected second-half total and an expected match total.
4. **Hypotheses** — seven named ideas, each measured: `open`, `late-share`,
   `leak-late`, `chase`, `loud-habit`, `congested`, `mismatch`.
5. **Learning** — one logistic fit over the layer outputs. Weights are shrunk, so
   a thin habit cannot dominate.
6. **Calibration** — a monotone map from the learned score to observed frequency,
   read between bin centres.
7. **Selection** — the date's fixtures ranked by the calibrated chance, with the
   ideas that hold and the halves each side has played.

## What the check says

Cutoff 2026-09-01. Train 26,366 matches, test 2,878 matches.

| Measure | Model | Base rate |
| --- | --- | --- |
| Log loss | 0.5121 | 0.5242 |
| Brier | 0.1665 | 0.1704 |

Top 16 fixtures on each of 66 test dates: **27.0%** scored 3+ after the break,
against **22.1%** for the whole date pool. The best 4 of each date: **32.6%**.

Simple rules on the same dates, same count: expected total 24.1%, expected
second-half goals 24.1%, loud habit 27.2%.

## The honest limits

- The model is only a little better than a one-line rule. Most of its edge comes
  from the league's goal rate and how often a side's matches already pass 3.
- The top of the card is the useful part. The 16th pick is close to the date
  average.
- The record has no shot or xG data for most stored matches, so the in-play
  signals from the reading (first-half xG, shots on target, pressure) cannot be
  used before a match. They would need a live feed.
- The model reads goals, not prices. It says how often the event happened in
  similar matches; it does not say the price is good.
