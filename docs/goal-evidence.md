# Goal evidence: what the record says causes the goals

The Late goals tab used to rank fixtures by each side's own scoring record. That
is gone. A team's recent goals are a weak guide to what happens after the break,
and the stored record says so. The tab now shows a cause ledger: conditions that
can be checked, and the measured rate of the four outcomes behind each one.

Rebuild the ledger with `npm run model:train:evidence`. It writes
`data/goal-evidence.json` from 34,985 stored matches with a half-time score
(2024-01-01 to 2026-12-06).

## The four outcomes

| Outcome | Base rate |
| --- | --- |
| The match finishes 0-0 | 8.1% |
| 2 or more goals after the break | 43.5% |
| 3 or more goals after the break | 18.4% |
| The second half is the highest-scoring half | 44.2% |

## Before kick-off: the league is the lever

| League second-half rate | Matches | 0-0 | 2H 2+ | 2H 3+ | 2H highest |
| --- | --- | --- | --- | --- | --- |
| Under 1.20 goals a match | 7,595 | 12.1% | 35.1% | 12.0% | 42.2% |
| 1.20 to 1.50 | 12,655 | 7.7% | 42.3% | 17.1% | 43.9% |
| 1.50 and over | 14,735 | 6.4% | 48.7% | 22.8% | 45.4% |

A closed league finishes 0-0 about twice as often as an open one. It scores 3+
after the break about half as often. No team-history feature is used.

Rest and the table gap add little on their own:

| Condition | Matches | 0-0 | 2H 2+ | 2H 3+ |
| --- | --- | --- | --- | --- |
| Both sides rested 3 days or less | 1,220 | 5.9% | 46.6% | 21.2% |
| Table gap 10 places or more | 7,657 | 8.0% | 44.2% | 18.1% |
| Open league and a gap of 10+ | 1,907 | 4.8% | 53.1% | 24.0% |
| Open league and short rest | 408 | 3.9% | 50.7% | 26.2% |

## At half-time: the first half is the evidence

| State | Matches | 0-0 | 2H 2+ | 2H 3+ | 2H highest |
| --- | --- | --- | --- | --- | --- |
| 0-0 at the break | 10,978 | 25.9% | 39.5% | 16.2% | 74.1% |
| One goal at the break | 12,603 | 0% | 44.4% | 18.3% | 44.4% |
| Two goals at the break | 7,418 | 0% | 45.2% | 19.8% | 19.8% |
| Three or more at the break | 4,014 | 0% | 47.9% | 21.9% | 6.4% |

A goal before the break removes 0-0 completely and lifts 2H 2+ from 39.5% to
about 45%. An early first goal (25 minutes or less) gives 45.9%. The highest-
scoring half behaves in the opposite way: after a 0-0 first half the second half
is the highest-scoring half 74.1% of the time, because it needs only one goal to
win the comparison. After two first-half goals it needs three, and the share
falls to 19.8%.

## The necessity test

A true necessary cause would be present in every 2H-3+ match. None is:

| Condition | Present in 3+ second-half matches |
| --- | --- |
| Open league (1.60+ a match) | 34.8% |
| Table gap 10+ | 21.6% |
| Short rest | 4.0% |
| A goal before the break | 72.4% |
| An early first goal | 44.9% |

The best pre-match condition covers about a third of the 3+ matches. A goal
before the break covers 72.4%, and it cannot be known before kick-off. So the
record has no condition that makes a 3+ second half certain, and the tab does
not print one. It prints the measured rate and the count behind it.

## What the tab shows

Each fixture is placed in its league's measured bucket. The card shows:

- the chance the match does not finish 0-0;
- the chance it scores 2+ after the break;
- the chance it scores 3+ after the break;
- the chance the second half is the highest-scoring half;
- every evidence line that holds, with the rate and the count behind it.

The card is ranked by the measured rate of 2+ second-half goals, with a 0-0
finish counted against it. A league rate is pulled toward the whole record with
100 practice matches, so a thin league cannot print a wild number.
