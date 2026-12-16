import { getFixtures } from './betexplorer.js';
import { calibrateFixtures, getStatshubEvents, statsHubStatus } from './statshub.js';

const processSyncCache = new Map();
const SYNC_TTL = 2 * 60 * 1000;

/**
 * The tracked fixtures BetExplorer lists for the date, with StatsHub attached.
 *
 * This is the board the Fixtures tab shows and the set the Process lanes store,
 * so the two can never disagree. The tracked-competition allowlist is applied
 * by `getFixtures` itself (`lib/competitions.js`), so every consumer — this
 * board, the Process lane and the pre-match lane — reads the same restricted
 * list and no competition outside the table can be shown or stored.
 *
 * Within the tracked list nothing is capped and there is no both-sources
 * requirement: StatsHub is attached wherever the kick-off/team calibration
 * pairs it, and a fixture that is not paired keeps its BetExplorer record with
 * the StatsHub block simply absent — the reader can see stats are unavailable.
 */
export async function getProcessFixtures(dateKey) {
  const fixtures = await getFixtures(dateKey);
  const total = fixtures.totals?.matches ?? 0;
  const status = await statsHubStatus();

  if (!status.ready) {
    return {
      ...fixtures,
      sync: {
        source: 'betexplorer',
        scope: 'tracked-competitions',
        available: false,
        degraded: true,
        reason: status.reason,
        betexplorerMatches: total,
        paired: 0,
      },
    };
  }

  const cached = processSyncCache.get(dateKey);
  if (cached && Date.now() - cached.timestamp < SYNC_TTL) {
    return { ...cached.data, fetchedAt: fixtures.fetchedAt };
  }

  try {
    const events = await getStatshubEvents(dateKey);
    const { pairs, offsetMinutes } = calibrateFixtures(fixtures, events);
    let paired = 0;
    const leagues = (fixtures.leagues || []).map((league) => ({
      ...league,
      matches: (league.matches || []).map((match) => {
        const pair = pairs.get(match.id);
        if (!pair) return match;
        paired += 1;
        return {
          ...match,
          statshub: {
            id: pair.event.id,
            url: pair.event.url,
            homeId: pair.event.homeTeam.id,
            awayId: pair.event.awayTeam.id,
            kickoff: pair.event.kickoff,
            confidence: Math.round(pair.names * 100) / 100,
          },
        };
      }),
    }));
    const data = {
      ...fixtures,
      leagues,
      sync: {
        source: 'betexplorer+statshub',
        scope: 'tracked-competitions',
        available: true,
        betexplorerMatches: total,
        paired,
        unpaired: total - paired,
        statshubEvents: events.length,
        offsetMinutes,
      },
    };
    processSyncCache.set(dateKey, { data, timestamp: Date.now() });
    while (processSyncCache.size > 12) processSyncCache.delete(processSyncCache.keys().next().value);
    return data;
  } catch (error) {
    console.error(`[fixtures:process] ${dateKey}: ${error.message}`);
    return {
      ...fixtures,
      sync: {
        source: 'betexplorer',
        scope: 'tracked-competitions',
        available: false,
        degraded: true,
        error: 'Could not reach StatsHub to pair fixtures.',
        betexplorerMatches: total,
        paired: 0,
      },
    };
  }
}
