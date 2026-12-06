// Realistic fake data so the app works before you have API keys, and so you
// can try out bad days ("scenarios") on demand. Timetables are approximate.

import type { Board, LineStatus, RailService, RailSource, StationBusyness, StationDisruption, TflSource, TubeArrival } from './types.ts';
import { fmtHHMM } from './time.ts';

export const SCENARIOS = {
  normal: 'Normal day',
  delayed: 'Your London Bridge train is 14 min late',
  cancelled: 'The first planned train is cancelled',
  sparse: 'Gappy Jubilee service (few trains in your window)',
  severe: 'Jubilee line severe delays',
  dlr: 'Jubilee severe delays and DLR suspended',
  busy: 'London Bridge and Canary Wharf much busier than usual',
  closed: 'London Bridge Underground closed (overcrowding)',
  southern: 'Southern: severe delays across the network',
} as const;

export type Scenario = keyof typeof SCENARIOS;

export function isScenario(s: unknown): s is Scenario {
  return typeof s === 'string' && s in SCENARIOS;
}

interface Pattern {
  id: string;
  operator: string;
  stops: [crs: string, name: string, offsetMins: number][];
  departures: (hour: number) => number[]; // minutes past the hour from the first stop
  main?: boolean; // the London Bridge <-> Woldingham services
}

const every = (step: number, start = 0) => () => {
  const out: number[] = [];
  for (let m = start; m < 60; m += step) out.push(m);
  return out;
};

const PATTERNS: Pattern[] = [
  {
    id: 'WOH-LBG', operator: 'Southern', main: true,
    stops: [['WOH', 'Woldingham', 0], ['SNR', 'Sanderstead', 5], ['ECR', 'East Croydon', 12], ['NWD', 'Norwood Junction', 18], ['LBG', 'London Bridge', 33]],
    departures: () => [7, 37],
  },
  {
    id: 'WOH-VIC', operator: 'Southern',
    stops: [['WOH', 'Woldingham', 0], ['SNR', 'Sanderstead', 5], ['ECR', 'East Croydon', 12], ['CLJ', 'Clapham Junction', 29], ['VIC', 'London Victoria', 37]],
    departures: () => [22, 52],
  },
  {
    id: 'LBG-WOH', operator: 'Southern', main: true,
    stops: [['LBG', 'London Bridge', 0], ['NWD', 'Norwood Junction', 13], ['ECR', 'East Croydon', 18], ['SNR', 'Sanderstead', 25], ['WOH', 'Woldingham', 32], ['EGR', 'East Grinstead', 52]],
    departures: () => [10, 40],
  },
  {
    id: 'VIC-WOH', operator: 'Southern',
    stops: [['VIC', 'London Victoria', 0], ['CLJ', 'Clapham Junction', 7], ['ECR', 'East Croydon', 22], ['WOH', 'Woldingham', 36], ['EGR', 'East Grinstead', 55]],
    departures: () => [24, 54],
  },
  {
    id: 'CLJ-WAT', operator: 'South Western Railway',
    stops: [['CLJ', 'Clapham Junction', 0], ['VXH', 'Vauxhall', 4], ['WAT', 'London Waterloo', 9]],
    departures: every(4, 1),
  },
  {
    id: 'WAT-CLJ', operator: 'South Western Railway',
    stops: [['WAT', 'London Waterloo', 0], ['VXH', 'Vauxhall', 4], ['CLJ', 'Clapham Junction', 8], ['WOK', 'Woking', 30]],
    departures: every(4, 2),
  },
  {
    id: 'LBG-ZFD', operator: 'Thameslink',
    stops: [['LBG', 'London Bridge', 0], ['BFR', 'London Blackfriars', 4], ['CTK', 'City Thameslink', 6], ['ZFD', 'Farringdon', 8], ['BDM', 'Bedford', 70]],
    departures: every(5, 2),
  },
  {
    id: 'ZFD-LBG', operator: 'Thameslink',
    stops: [['ZFD', 'Farringdon', 0], ['CTK', 'City Thameslink', 2], ['BFR', 'London Blackfriars', 4], ['LBG', 'London Bridge', 8], ['BTN', 'Brighton', 70]],
    departures: every(5, 4),
  },
];

export class MockRailSource implements RailSource {
  name = 'Mock rail data';
  private now: number;
  private scenario: Scenario;
  constructor(now: number, scenario: Scenario) {
    this.now = now;
    this.scenario = scenario;
  }

  board(fromCrs: string, toCrs: string, timeOffset = 0): Promise<Board> {
    // Departure boards drop trains once they've left, and cap at 10 rows like Darwin.
    const base = this.now + timeOffset;
    return this.generate(fromCrs, toCrs, (dep) => dep >= base - 2 && dep <= base + 120, false, 10);
  }

  arrivals(toCrs: string, fromCrs: string): Promise<Board> {
    // Trains from fromCrs that haven't reached toCrs yet (or only just have).
    return this.generate(fromCrs, toCrs, (dep, arr) => arr >= this.now - 2 && dep <= this.now + 120, true, 10);
  }

  private async generate(
    fromCrs: string, toCrs: string, include: (dep: number, arr: number) => boolean, onlyTo = false, limit = 10,
  ): Promise<Board> {
    const services: RailService[] = [];
    for (const p of PATTERNS) {
      const iFrom = p.stops.findIndex((s) => s[0] === fromCrs);
      const iTo = p.stops.findIndex((s) => s[0] === toCrs);
      if (iFrom < 0 || iTo <= iFrom) continue;
      const fromOffset = p.stops[iFrom][2];
      const toOffset = p.stops[iTo][2];
      for (let h = Math.floor(this.now / 60) - 2; h <= Math.floor(this.now / 60) + 3; h++) {
        for (const m of p.departures(h)) {
          const originDep = h * 60 + m;
          if (!include(originDep + fromOffset, originDep + toOffset)) continue;
          const svc = this.makeService(p, iFrom, originDep);
          if (onlyTo) svc.callingPoints = svc.callingPoints.filter((c) => c.crs === toCrs);
          services.push(svc);
        }
      }
    }
    services.sort((a, b) => a.std.localeCompare(b.std));
    const messages =
      this.scenario === 'cancelled' || this.scenario === 'delayed'
        ? ['Disruption between East Croydon and London Bridge due to a signalling problem.']
        : [];
    return { crs: fromCrs, stationName: fromCrs, services: services.slice(0, limit), messages };
  }

  private makeService(p: Pattern, iFrom: number, originDep: number): RailService {
    const stdOrigin = fmtHHMM(originDep);
    let delay = 0;
    let cancelled = false;
    let reason: string | undefined;
    if (p.main && this.scenario === 'delayed') {
      delay = 14;
      reason = 'This train has been delayed by a signalling problem';
    }
    if (p.main && this.scenario === 'cancelled' && (stdOrigin === '07:07' || stdOrigin === '17:40')) {
      cancelled = true;
      reason = 'This train has been cancelled because of a shortage of train crew';
    }
    const fromOffset = p.stops[iFrom][2];
    const std = originDep + fromOffset;
    const et = (mins: number) => (cancelled ? 'Cancelled' : delay ? fmtHHMM(mins + delay) : 'On time');
    return {
      id: `${p.id}-${stdOrigin}`,
      std: fmtHHMM(std),
      etd: et(std),
      platform: String(1 + (originDep % 3)),
      operator: p.operator,
      destination: p.stops[p.stops.length - 1][1],
      cancelled,
      reason,
      callingPoints: p.stops.slice(iFrom + 1).map(([crs, name, off]) => ({
        crs,
        name,
        st: fmtHHMM(originDep + off),
        et: et(originDep + off),
        cancelled,
      })),
    };
  }
}

// Per-stop platforms and headways for the mock tube.
const STOP_LINES: Record<string, { line: string; platform: string; dest: string }[]> = {
  '940GZZLULNB': [
    { line: 'jubilee', platform: 'Eastbound - Platform 4', dest: 'Stratford' },
    { line: 'jubilee', platform: 'Westbound - Platform 3', dest: 'Stanmore' },
  ],
  '940GZZLUCYF': [
    { line: 'jubilee', platform: 'Eastbound - Platform 2', dest: 'Stratford' },
    { line: 'jubilee', platform: 'Westbound - Platform 1', dest: 'Stanmore' },
  ],
  '940GZZLUWSM': [{ line: 'jubilee', platform: 'Eastbound - Platform 3', dest: 'Stratford' }],
  '940GZZLUWLO': [{ line: 'jubilee', platform: 'Eastbound - Platform 6', dest: 'Stratford' }],
  '940GZZDLBNK': [{ line: 'dlr', platform: 'Platform 10', dest: 'Lewisham' }],
  '940GZZDLCAN': [{ line: 'dlr', platform: 'Platform 3', dest: 'Bank' }],
};

/** Gaps between trains, in minutes. Sparse = bunched trains with big gaps. */
export function mockGaps(line: string, scenario: Scenario): number[] {
  if (line === 'dlr') return [4];
  if (scenario === 'sparse') return [1.5, 7.5, 1, 8];
  if (scenario === 'severe' || scenario === 'dlr') return [6, 9, 5];
  return [2.5, 2, 3, 2.5];
}

export class MockTflSource implements TflSource {
  name = 'Mock TfL data';
  private now: number;
  private scenario: Scenario;
  constructor(now: number, scenario: Scenario) {
    this.now = now;
    this.scenario = scenario;
  }

  async arrivals(stopId: string): Promise<TubeArrival[]> {
    const out: TubeArrival[] = [];
    const jubileeBad = this.scenario === 'severe' || this.scenario === 'dlr';
    for (const { line, platform, dest } of STOP_LINES[stopId] ?? []) {
      if (line === 'dlr' && this.scenario === 'dlr') continue;
      const gaps = mockGaps(line, this.scenario);
      let t = this.now + 0.7;
      for (let i = 0; t < this.now + 28; i++) {
        out.push({ lineId: line, platformName: platform, destination: `${dest} Station`, expected: t });
        t += gaps[i % gaps.length];
      }
    }
    return out;
  }

  async lineStatus(lineIds: string[]): Promise<LineStatus[]> {
    return lineIds.map((id) => {
      const name = id === 'dlr' ? 'DLR' : id[0].toUpperCase() + id.slice(1);
      if (id === 'jubilee' && (this.scenario === 'severe' || this.scenario === 'dlr'))
        return { id, name, severity: 6, description: 'Severe Delays', reason: 'Jubilee line: severe delays due to an earlier faulty train.' };
      if (id === 'southern' && this.scenario === 'southern')
        return { id, name: 'Southern', severity: 6, description: 'Severe Delays', reason: 'Southern: severe delays between East Croydon and London Bridge due to a signalling fault.' };
      if (id === 'south-western-railway') return { id, name: 'South Western Railway', severity: 10, description: 'Good Service' };
      if (id === 'dlr' && this.scenario === 'dlr')
        return { id, name, severity: 2, description: 'Suspended', reason: 'DLR: no service between Bank and Canary Wharf.' };
      return { id, name, severity: 10, description: 'Good Service' };
    });
  }

  async crowding(stopId: string): Promise<StationBusyness> {
    const typical = 0.3;
    const busy = this.scenario === 'busy' && (stopId === '940GZZLULNB' || stopId === '940GZZLUCYF');
    return { live: busy ? typical * 1.7 : typical * 1.05, typical };
  }

  async disruptions(stopIds: string[]): Promise<StationDisruption[]> {
    if (this.scenario !== 'closed' || !stopIds.includes('940GZZLULNB')) return [];
    return [{
      stop: '940GZZLULNB', name: 'London Bridge Underground Station', type: 'Closure',
      description: 'London Bridge station is closed due to overcrowding. Use Borough or Monument.',
    }];
  }
}
