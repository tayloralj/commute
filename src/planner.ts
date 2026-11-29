// Walks each route leg by leg on a running clock using live data, applies the
// rules, and recommends main vs backup.

import type {
  AnchorTrain, Board, CommuteConfig, CommuteResult, Leg, LegResult, Level, LineStatus, PeriodConfig,
  RailLeg, RailService, RailSource, Recommendation, RouteConfig, RouteResult, TflSource, Thresholds,
  TubeArrival, TubeLeg, TubeWindow,
} from './types.ts';
import { fmtHHMM, parseHHMM } from './time.ts';
import { closureLevel, severityLevel } from './tfl.ts';
import { distanceM, resolvePosition } from './position.ts';
import type { PassHistory, PositionInput, PositionResult, StationBusyness, StationDisruption } from './types.ts';

const RANK: Record<Level, number> = { bad: 3, warn: 2, unknown: 1, ok: 0 };
const worst = (levels: Level[]): Level =>
  levels.reduce<Level>((w, l) => (RANK[l] > RANK[w] ? l : w), 'ok');

export interface PlanInput {
  config: CommuteConfig;
  period: 'morning' | 'evening';
  now: number;
  /** Force a particular planned train ("07:37" as minutes); otherwise chosen automatically. */
  train?: number | null;
  /** Where you are right now, if the phone shared its location. */
  position?: PositionInput;
  /** Trains actually seen (the logger), to count the part of the window that's already gone. */
  history?: PassHistory;
  rail: RailSource;
  tfl: TflSource;
}

interface Data {
  boards: Map<string, Board>;
  arrBoards: Map<string, Board>; // only fetched once the planned train has left
  arrivals: Map<string, TubeArrival[]>;
  lines: Map<string, LineStatus>;
  busy: Map<string, StationBusyness>;
  disruptions: StationDisruption[];
  errors: string[];
}

const boardKey = (from: string, to: string) => `${from}>${to}`;

// ---------- Rail helpers ----------

/** Expected departure in minutes, or null if "Delayed" with no estimate. */
function expectedDep(s: RailService): number | null {
  const t = parseHHMM(s.etd);
  if (t != null) return t;
  if (s.etd === 'On time') return parseHHMM(s.std);
  return null;
}

interface RailEstimate {
  dep: number | null;
  arr: number | null;
  delayMins: number | null;
  arrivalCancelled: boolean;
}

function estimate(s: RailService, toCrs: string): RailEstimate {
  const std = parseHHMM(s.std)!;
  const dep = expectedDep(s);
  const cp = s.callingPoints.find((c) => c.crs === toCrs);
  let arr: number | null = null;
  let arrDelay = 0;
  if (cp) {
    const st = parseHHMM(cp.st);
    const et = parseHHMM(cp.et);
    arr = et ?? (cp.et === 'On time' || cp.et === '' ? st : null);
    if (st != null && arr != null) arrDelay = arr - st;
  }
  const depDelay = dep == null ? null : dep - std;
  const delayMins = depDelay == null ? null : Math.max(depDelay, arrDelay);
  return { dep, arr, delayMins, arrivalCancelled: !!cp?.cancelled };
}

function railLevel(s: RailService, e: RailEstimate, t: Thresholds): { level: Level; note?: string } {
  const what = `${s.std} to ${s.destination}`;
  if (s.cancelled) return { level: 'bad', note: `${what} is cancelled${s.reason ? `: ${s.reason}` : ''}` };
  if (e.arrivalCancelled) return { level: 'bad', note: `${what} no longer calls where you need it` };
  if (e.delayMins == null) return { level: 'bad', note: `${what} is delayed (no estimate yet)${s.reason ? `: ${s.reason}` : ''}` };
  if (e.delayMins >= t.delayBadMins) return { level: 'bad', note: `${what} is ${e.delayMins} min late${s.reason ? `: ${s.reason}` : ''}` };
  if (e.delayMins >= t.delayWarnMins) return { level: 'warn', note: `${what} is ${e.delayMins} min late` };
  return { level: 'ok' };
}

// ---------- Tube helpers ----------

export function trainsAt(arrivals: TubeArrival[], leg: Pick<TubeLeg, 'line' | 'platform' | 'destination'>): number[] {
  return arrivals
    .filter(
      (a) =>
        a.lineId === leg.line &&
        a.platformName.startsWith(leg.platform) &&
        (!leg.destination || a.destination.toLowerCase().includes(leg.destination.toLowerCase())),
    )
    .map((a) => a.expected)
    .sort((a, b) => a - b);
}

/**
 * How many trains call at your platform in the `windowMins` before you get there.
 * More trains just before you = fewer people waiting = space on the train.
 */
export function tubeWindow(
  trains: number[], platformEta: number, now: number, t: Thresholds,
  observed: number[] | null = null, typical: number | null = null,
): TubeWindow {
  const base = {
    platformEta,
    windowMins: t.windowMins,
    minRequired: t.minTrainsInWindow,
    typical,
  };
  if (platformEta - now > t.predictionHorizonMins) {
    return { ...base, count: null, estimated: false, trainsInWindow: [], nextAfter: null, biggestGapMins: null, observed: [] };
  }
  let from = platformEta - t.windowMins;
  let to = platformEta;
  let estimated = false;
  let seen: number[] = [];
  let inWindow: number[];
  if (from < now && observed) {
    // Part of the window is already in the past: use the trains the logger saw go through.
    seen = observed.filter((x) => x >= from && x < now);
    inWindow = [...seen, ...trains.filter((x) => x >= now && x < to)];
  } else {
    if (from < now) {
      // No record of the past few minutes. TfL doesn't show trains that have gone,
      // so use the next windowMins of service as a proxy for frequency.
      from = now;
      to = now + t.windowMins;
      estimated = true;
    }
    inWindow = trains.filter((x) => x >= from && x < to);
  }
  const nextAfter = trains.find((x) => x >= platformEta) ?? null;
  const points = [from, ...inWindow, to];
  let biggestGap = 0;
  for (let i = 1; i < points.length; i++) biggestGap = Math.max(biggestGap, points[i] - points[i - 1]);
  return {
    ...base,
    count: inWindow.length,
    estimated,
    trainsInWindow: inWindow,
    observed: seen,
    nextAfter,
    biggestGapMins: Math.round(biggestGap * 10) / 10,
  };
}

function lineNote(ls: LineStatus): string {
  return ls.reason ?? `${ls.name}: ${ls.description}`;
}

// ---------- Route simulation ----------

interface SimOptions {
  enRoute?: boolean; // on the anchor train already
  fromIndex?: number; // start part-way through the route (you're already at that leg)
  pinned?: { legIndex: number; std: number }; // you're on this train for that leg
}

function simulate(
  route: RouteConfig, start: number, anchorTime: number | null, data: Data, input: PlanInput, opts: SimOptions = {},
): RouteResult {
  const t = input.config.thresholds;
  const stations = input.config.stations;
  let clock: number | null = start;
  const legs: LegResult[] = [];

  for (let i = opts.fromIndex ?? 0; i < route.legs.length; i++) {
    const leg = route.legs[i];
    const pinnedStd = opts.pinned?.legIndex === i ? opts.pinned.std : null;
    const res = simulateLeg(leg, clock, anchorTime, data, input, stations, t, pinnedStd);
    const onThisTrain = pinnedStd != null || (opts.enRoute && leg.type === 'rail' && leg.anchor);
    if (onThisTrain && res.result.level === 'bad' && res.clock != null) {
      // You're already on this train: a delay matters for what you do next, but isn't a reason to switch.
      res.result.level = 'warn';
      res.result.notes.push("You're on this train, so it's about what you do at the other end");
    }
    legs.push(res.result);
    clock = res.clock;
  }

  const known = legs.filter((l) => l.level !== 'unknown');
  const level = known.length === 0 ? 'unknown' : worst(legs.map((l) => l.level));
  const reasons = legs.filter((l) => l.level === 'bad' || l.level === 'warn').flatMap((l) => l.notes);
  return { id: route.id, name: route.name, decideAt: route.decideAt, level, reasons, arriveAt: clock, legs };
}

function simulateLeg(
  leg: Leg, clock: number | null, anchorTime: number | null, data: Data, input: PlanInput,
  stations: Record<string, string>, t: Thresholds, pinnedStd: number | null = null,
): { result: LegResult; clock: number | null } {
  switch (leg.type) {
    case 'walk':
      return {
        result: { type: 'walk', label: leg.label, level: 'ok', notes: [], depart: clock ?? undefined, arrive: clock == null ? undefined : clock + leg.mins },
        clock: clock == null ? null : clock + leg.mins,
      };
    case 'line':
      return simulateLineLeg(leg, clock, data);
    case 'tube':
      return simulateTubeLeg(leg, clock, data, input, t);
    case 'rail': {
      const r = simulateRailLeg(leg, clock, anchorTime, data, input, stations, t, pinnedStd);
      applyOperatorStatus(leg, r.result, data);
      return r;
    }
  }
}

/** Network-wide status for the train company (from TfL), e.g. "Southern: Severe Delays". */
function applyOperatorStatus(leg: RailLeg, result: LegResult, data: Data) {
  for (const id of leg.lines ?? []) {
    const ls = data.lines.get(id);
    if (!ls) continue;
    const l = severityLevel(ls.severity);
    if (l === 'ok') continue;
    result.level = result.level === 'unknown' ? l : worst([result.level, l]);
    result.notes.push(`${ls.name}: ${ls.description}${ls.reason ? `. ${ls.reason.trim()}` : ''}`);
  }
}

function simulateLineLeg(leg: Extract<Leg, { type: 'line' }>, clock: number | null, data: Data) {
  const statuses = leg.lines.map((id) => data.lines.get(id)).filter((s): s is LineStatus => !!s);
  // Any one of the lines working is good enough (e.g. District OR Circle).
  const levels = statuses.map((s) => severityLevel(s.severity));
  const level: Level = levels.length === 0 ? 'unknown' : levels.reduce<Level>((b, l) => (RANK[l] < RANK[b] ? l : b), 'bad');
  const notes = level === 'ok' ? [] : statuses.filter((s) => severityLevel(s.severity) !== 'ok').map(lineNote);
  const next = clock == null ? null : clock + (leg.waitMins ?? 2) + leg.rideMins;
  return {
    result: { type: 'line' as const, label: leg.label, level, notes, depart: clock ?? undefined, arrive: next ?? undefined },
    clock: next,
  };
}

function simulateTubeLeg(leg: TubeLeg, clock: number | null, data: Data, input: PlanInput, t: Thresholds) {
  const now = input.now;
  const stationName = (leg.at && input.config.places[leg.at]?.name) || 'The station';
  let busy: LegResult['busy'];
  const label = leg.label ?? `${leg.line} from ${leg.stop}`;
  const notes: string[] = [];
  const levels: Level[] = [];

  const ls = data.lines.get(leg.line);
  if (ls) {
    const l = severityLevel(ls.severity);
    levels.push(l);
    if (l !== 'ok') notes.push(lineNote(ls));
  } else {
    levels.push('unknown');
  }

  // Station closed or partly closed?
  for (const d of data.disruptions.filter((x) => x.stop === leg.stop)) {
    const l = closureLevel(d);
    if (!l) continue;
    levels.push(l);
    notes.push(`${d.name || stationName}: ${d.description.trim()}`);
  }

  const arrivals = data.arrivals.get(leg.stop);
  const trains = arrivals ? trainsAt(arrivals, leg) : [];
  let window: TubeWindow | undefined;
  let wait = leg.assumedWaitMins ?? 2;

  if (clock != null && clock < now - 1) {
    notes.push('Already behind you');
  } else if (clock != null) {
    const inRange = clock - now <= t.predictionHorizonMins;
    if (leg.countTrains) {
      const observed = input.history?.passes(leg.stop, leg.line, leg.platform, clock - t.windowMins, now) ?? null;
      const typical = input.history?.typical(leg.stop, leg.line, leg.platform, clock, t.windowMins) ?? null;
      window = tubeWindow(trains, clock, now, t, observed, typical);

      // Live station busyness only says something about the platform if you're nearly there.
      const b = data.busy.get(leg.stop);
      if (b?.live != null && b.typical != null && b.typical >= 0.05 && clock - now <= 20) {
        const ratio = b.live / b.typical;
        busy = { name: stationName, ratio: Math.round(ratio * 100) / 100, live: b.live, typical: b.typical };
        const pct = Math.round((ratio - 1) * 100);
        if (ratio >= t.busyBadRatio) {
          levels.push('bad');
          notes.push(`${stationName} is ${pct}% busier than usual for this time`);
        } else if (ratio >= t.busyWarnRatio) {
          levels.push('warn');
          notes.push(`${stationName} is ${pct}% busier than usual for this time`);
        }
      }
      if (window.count == null) {
        notes.push(`Train count available from about ${fmtHHMM(clock - t.predictionHorizonMins)} (TfL only predicts ~${t.predictionHorizonMins} min ahead)`);
      } else if (window.count < window.minRequired) {
        levels.push('bad');
        const when = window.estimated ? `in the next ${t.windowMins} min` : `in the ${t.windowMins} min before you reach the platform`;
        notes.push(`Only ${window.count} train${window.count === 1 ? '' : 's'} ${when} (want ${window.minRequired}+): expect it to be packed`);
      }
    }
    if (inRange && arrivals) {
      if (trains.length === 0) {
        levels.push('warn');
        notes.push(`No trains predicted here at the moment`);
      } else {
        const next = trains.find((x) => x >= clock);
        if (next != null) wait = next - clock;
      }
    }
  }

  const departAt = clock == null ? null : clock + wait;
  const arrive = departAt == null ? null : departAt + leg.rideMins;
  return {
    result: {
      type: 'tube' as const, label,
      level: worst(levels.filter((l) => l !== 'unknown').length ? levels.filter((l) => l !== 'unknown') : ['unknown']),
      notes, depart: departAt ?? undefined, arrive: arrive ?? undefined, window, busy,
    },
    clock: arrive,
  };
}

function simulateRailLeg(
  leg: RailLeg, clock: number | null, anchorTime: number | null, data: Data, input: PlanInput,
  stations: Record<string, string>, t: Thresholds, pinnedStd: number | null = null,
) {
  const label = leg.label ?? `${stations[leg.from] ?? leg.from} → ${stations[leg.to] ?? leg.to}`;
  const board = data.boards.get(boardKey(leg.from, leg.to));
  const unknown = (note: string) => ({
    result: { type: 'rail' as const, label, level: 'unknown' as Level, notes: [note] },
    clock: null,
  });
  if (!board) return unknown('No departure data');
  if (pinnedStd != null) {
    const svc = findService(data, leg, pinnedStd);
    if (!svc) return unknown(`Can't find the ${fmtHHMM(pinnedStd)} in the live data`);
    return railResult(leg, label, svc, 'ok', [], t);
  }
  if (clock == null) return unknown('Depends on an earlier leg');

  const catchable = (s: RailService) => {
    const dep = expectedDep(s) ?? parseHHMM(s.std)!;
    return dep >= clock - 0.5;
  };

  const notes: string[] = [];
  let level: Level = 'ok';
  let svc: RailService | undefined;

  if (leg.anchor && anchorTime != null) {
    const anchor = findService(data, leg, anchorTime);
    if (!anchor) return unknown(`${fmtHHMM(anchorTime)} isn't on the departure board yet (boards show ~2 hours ahead)`);
    if (catchable(anchor) || anchor.cancelled) {
      svc = anchor;
    } else {
      svc = board.services.find((s) => !s.cancelled && catchable(s));
      level = 'warn';
      notes.push(`You'd miss the ${fmtHHMM(anchorTime)}${svc ? `; next is the ${svc.std}` : ''}`);
    }
  } else {
    svc = board.services.find((s) => !s.cancelled && catchable(s));
  }
  if (!svc) {
    return {
      result: { type: 'rail' as const, label, level: 'bad' as Level, notes: [...notes, `No trains found from ${stations[leg.from] ?? leg.from} after ${fmtHHMM(clock)}`] },
      clock: null,
    };
  }

  return railResult(leg, label, svc, level, notes, t);
}

/** A service by scheduled departure, from the departure board or (once it has left) the arrival board. */
function findService(data: Data, leg: RailLeg, std: number): RailService | undefined {
  const key = boardKey(leg.from, leg.to);
  return (
    data.boards.get(key)?.services.find((s) => parseHHMM(s.std) === std) ??
    data.arrBoards.get(key)?.services.find((s) => parseHHMM(s.std) === std)
  );
}

function railResult(leg: RailLeg, label: string, svc: RailService, level: Level, notes: string[], t: Thresholds) {
  const e = estimate(svc, leg.to);
  const rl = railLevel(svc, e, t);
  level = worst([level, rl.level]);
  if (rl.note) notes.push(rl.note);

  return {
    result: {
      type: 'rail' as const, label, level, notes,
      depart: e.dep ?? undefined, arrive: e.arr ?? undefined,
      rail: {
        std: svc.std, etd: svc.etd, platform: svc.platform, operator: svc.operator,
        delayMins: e.delayMins, arrivalAt: e.arr != null ? fmtHHMM(e.arr) : undefined,
      },
    },
    clock: svc.cancelled || e.arrivalCancelled ? null : e.arr,
  };
}

// ---------- Orchestration ----------

/** How long after a planned train departs we assume you're still on that journey. */
const EN_ROUTE_MINS = 75;

export function chooseAnchor(pc: PeriodConfig, now: number, requested?: number | null): number | null {
  const times = pc.anchorTimes.map(parseHHMM).filter((x): x is number => x != null).sort((a, b) => a - b);
  if (requested != null && times.includes(requested)) return requested;
  // Next train you can still leave for (5 min slack past the ideal leave time)...
  const upcoming = times.find((T) => T - pc.leadMins >= now - 5);
  if (upcoming != null) return upcoming;
  // ...otherwise assume you're en route on the most recent one.
  return [...times].reverse().find((T) => now - T <= EN_ROUTE_MINS) ?? null;
}

async function fetchAll(pc: PeriodConfig, input: PlanInput, arrKeys: Set<string>): Promise<Data> {
  const railKeys = new Map<string, RailLeg>();
  const stops = new Set<string>();
  const countStops = new Set<string>();
  const lineIds = new Set<string>();
  for (const r of pc.routes)
    for (const leg of r.legs) {
      if (leg.type === 'rail') {
        railKeys.set(boardKey(leg.from, leg.to), leg);
        leg.lines?.forEach((l) => lineIds.add(l));
      }
      if (leg.type === 'tube') {
        stops.add(leg.stop);
        lineIds.add(leg.line);
        if (leg.countTrains) countStops.add(leg.stop);
      }
      if (leg.type === 'line') leg.lines.forEach((l) => lineIds.add(l));
    }

  const data: Data = {
    boards: new Map(), arrBoards: new Map(), arrivals: new Map(), lines: new Map(), busy: new Map(), disruptions: [], errors: [],
  };
  const tasks: Promise<void>[] = [];
  const record = (what: string) => (err: unknown) => {
    data.errors.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  };
  for (const [key, leg] of railKeys) {
    tasks.push(input.rail.board(leg.from, leg.to).then((b) => void data.boards.set(key, b), record(`Rail ${key}`)));
    if (arrKeys.has(key) && input.rail.arrivals)
      tasks.push(
        input.rail.arrivals(leg.to, leg.from).then((b) => void data.arrBoards.set(key, b), record(`Rail arrivals ${key}`)),
      );
  }
  for (const stop of stops)
    tasks.push(input.tfl.arrivals(stop).then((a) => void data.arrivals.set(stop, a), record(`TfL arrivals ${stop}`)));
  const tfl = input.tfl;
  if (tfl.crowding)
    for (const stop of countStops)
      tasks.push(tfl.crowding(stop).then((b) => void data.busy.set(stop, b), record(`TfL busyness ${stop}`)));
  if (tfl.disruptions && stops.size)
    tasks.push(tfl.disruptions([...stops]).then((d) => void (data.disruptions = d), record('TfL station disruptions')));
  if (lineIds.size)
    tasks.push(
      input.tfl.lineStatus([...lineIds]).then((ls) => ls.forEach((l) => data.lines.set(l.id, l)), record('TfL line status')),
    );
  await Promise.all(tasks);
  return data;
}

function anchorSummaries(pc: PeriodConfig, data: Data, selected: number | null, t: Thresholds): AnchorTrain[] {
  const leg = pc.routes[0].legs.find((l): l is RailLeg => l.type === 'rail' && !!l.anchor);
  if (!leg) return [];
  const board = data.boards.get(boardKey(leg.from, leg.to));
  const arrBoard = data.arrBoards.get(boardKey(leg.from, leg.to));
  return pc.anchorTimes.map((time) => {
    const T = parseHHMM(time);
    const s = board?.services.find((x) => parseHHMM(x.std) === T) ?? arrBoard?.services.find((x) => parseHHMM(x.std) === T);
    if (!s) return { std: time, etd: '', cancelled: false, delayMins: null, level: 'unknown' as Level, found: false, selected: T === selected };
    const e = estimate(s, leg.to);
    const rl = railLevel(s, e, t);
    return {
      std: s.std, etd: s.etd, platform: s.platform, cancelled: s.cancelled, delayMins: e.delayMins,
      level: rl.level, reason: s.reason, found: true, selected: T === selected,
    };
  });
}

function summarise(r: RouteResult, thresholds: Thresholds): string {
  const bits: string[] = [];
  const rail = r.legs.find((l) => l.rail);
  if (rail?.rail) {
    const d = rail.rail.delayMins;
    bits.push(`${rail.rail.std} ${rail.rail.etd === 'On time' || d === 0 ? 'on time' : d == null ? rail.rail.etd.toLowerCase() : `${d} min late`}`);
  }
  const w = r.legs.find((l) => l.window)?.window;
  if (w && w.count != null)
    bits.push(`${w.count} trains ${w.estimated ? `in the next ${thresholds.windowMins} min` : `in the ${thresholds.windowMins} min before you reach the platform`}`);
  if (r.arriveAt != null) bits.push(`arrive ~${fmtHHMM(r.arriveAt)}`);
  return bits.join(' · ');
}

/** Join notes into readable sentences. */
const sentences = (parts: string[]) =>
  [...new Set(parts)]
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => (/[.!?]$/.test(p) ? p : `${p}.`))
    .join(' ');

interface Wording {
  ok: string;
  warn: string;
  switchTo: (name: string) => string;
}

const PLAN_WORDING: Wording = {
  ok: 'Usual route: all good',
  warn: 'Usual route, but keep an eye on it',
  switchTo: (name) => `Take the backup: ${name}`,
};

const HERE_WORDING: Wording = {
  ok: 'Carry on as normal',
  warn: 'Carry on, but keep an eye on it',
  switchTo: (name) => `Change: ${name}`,
};

function recommend(routes: RouteResult[], thresholds: Thresholds, w: Wording = PLAN_WORDING): Recommendation {
  const main = routes[0];
  if (main.level === 'unknown') {
    return { routeId: null, level: 'unknown', headline: 'Too early to call', detail: sentences(main.legs.flatMap((l) => l.notes)) };
  }
  if (main.level === 'ok') {
    return { routeId: main.id, level: 'ok', headline: w.ok, detail: summarise(main, thresholds) };
  }
  if (main.level === 'warn') {
    return { routeId: main.id, level: 'warn', headline: w.warn, detail: sentences(main.reasons) };
  }
  const order = (r: RouteResult) => RANK[r.level === 'unknown' ? 'warn' : r.level];
  const candidates = routes
    .slice(1)
    .filter((r) => r.level !== 'bad')
    .sort((a, b) => order(a) - order(b) || (a.arriveAt ?? Infinity) - (b.arriveAt ?? Infinity));
  const best = candidates[0];
  if (best?.laterTrain) {
    return {
      routeId: best.id,
      level: 'bad',
      headline: `Get the ${best.laterTrain} instead`,
      detail: sentences([...main.reasons, `Same route, one train later`, best.arriveAt != null ? `Arrive ~${fmtHHMM(best.arriveAt)}` : '']),
    };
  }
  if (best) {
    return {
      routeId: best.id,
      level: 'bad',
      headline: w.switchTo(best.name),
      detail: sentences([
        ...main.reasons,
        best.decideAt ? `Switch at ${best.decideAt}` : '',
        best.arriveAt != null ? `Arrive ~${fmtHHMM(best.arriveAt)}` : '',
      ]),
    };
  }
  const leastBad = [...routes].sort((a, b) => (a.arriveAt ?? Infinity) - (b.arriveAt ?? Infinity))[0];
  return {
    routeId: leastBad.arriveAt != null ? leastBad.id : null,
    level: 'bad',
    headline: 'Everything is disrupted',
    detail: sentences([
      ...main.reasons,
      leastBad.arriveAt != null ? `Least bad looks like ${leastBad.name} (~${fmtHHMM(leastBad.arriveAt)})` : '',
    ]),
  };
}

/** When you're not on your usual route any more: just pick the best of what's left. */
function recommendBest(routes: RouteResult[], thresholds: Thresholds): Recommendation {
  const order = (r: RouteResult) => RANK[r.level === 'unknown' ? 'warn' : r.level];
  const best = [...routes].sort((a, b) => order(a) - order(b) || (a.arriveAt ?? Infinity) - (b.arriveAt ?? Infinity))[0];
  if (!best) return { routeId: null, level: 'unknown', headline: 'No routes from here', detail: '' };
  return {
    routeId: best.id,
    level: best.level,
    headline: `Carry on: ${best.name}`,
    detail: best.level === 'ok' ? summarise(best, thresholds) : sentences(best.reasons),
  };
}

export async function planCommute(input: PlanInput): Promise<CommuteResult> {
  const pc = input.config[input.period];
  const position = input.position ? resolvePosition(input.config, pc, input.position) : undefined;
  if (position && position.kind !== 'before' && position.kind !== 'origin') return planFromHere(input, position);
  return planWholeJourney(input, position);
}

function baseResult(input: PlanInput, data: Data) {
  const pc = input.config[input.period];
  return {
    period: input.period,
    periodLabel: pc.label,
    now: input.now,
    lines: [...data.lines.values()],
    messages: [
      ...new Set([
        ...[...data.boards.values()].flatMap((b) => b.messages),
        ...data.disruptions.filter((d) => closureLevel(d)).map((d) => `${d.name}: ${d.description.trim()}`),
      ]),
    ],
    sources: { rail: input.rail.name, tfl: input.tfl.name },
    errors: data.errors,
  };
}

/** You're at home/the office or at the first station: plan the whole journey. */
async function planWholeJourney(input: PlanInput, position?: PositionResult): Promise<CommuteResult> {
  const { config, period, now } = input;
  const pc = config[period];
  const t = config.thresholds;
  const anchorLeg = pc.routes[0].legs.find((l): l is RailLeg => l.type === 'rail' && !!l.anchor);

  // With a location we know you haven't left yet, so plan from when you could get to the start.
  const travel = position?.travelMins ?? 0;
  const ready = now + travel;
  const anchor = position
    ? chooseUpcoming(pc, ready, input.train)
    : chooseAnchor(pc, now, input.train);
  const enRoute = !position && anchor != null && now > anchor;
  const arrKeys = new Set<string>();
  if (anchorLeg && anchor != null && now > anchor - 2) arrKeys.add(boardKey(anchorLeg.from, anchorLeg.to));
  const data = await fetchAll(pc, input, arrKeys);
  const base = baseResult(input, data);

  if (anchor == null) {
    return {
      ...base, planStart: null, anchorTime: null, enRoute: false, anchors: anchorSummaries(pc, data, null, t), routes: [], position,
      notice: `Your last planned train (${pc.anchorTimes.at(-1)}) has gone. Showing line status only.`,
      recommendation: { routeId: null, level: 'unknown', headline: 'No more planned trains', detail: '' },
    };
  }

  // Before the train: plan from now (or the ideal leave time). After it has left:
  // assume you're on it and replay the plan from the ideal leave time.
  const planFrom = (T: number) => (ready <= T ? Math.max(ready, T - pc.leadMins) : T - pc.leadMins);
  const start = planFrom(anchor);
  // Once you're on the planned train, only routes that use that train are still options.
  const usesAnchor = (r: RouteConfig) =>
    r.legs.some((l) => l.type === 'rail' && l.anchor && l.from === anchorLeg?.from && l.to === anchorLeg?.to);
  const routes = pc.routes
    .filter((r, i) => i === 0 || !enRoute || usesAnchor(r))
    .map((r) => simulate(r, start, anchor, data, input, { enRoute }));

  // If the main route is bad, also consider the main route on a later planned train.
  if (routes[0].level === 'bad') {
    for (const time of pc.anchorTimes) {
      const T = parseHHMM(time);
      if (T == null || T <= anchor) continue;
      const alt = simulate(pc.routes[0], planFrom(T), T, data, input);
      routes.push({ ...alt, id: `${alt.id}@${time}`, name: `${pc.routes[0].name} on the ${time}`, decideAt: undefined, laterTrain: time });
    }
  }

  const recommendation = recommend(routes, t);
  if (position) {
    // When to set off for the recommended route's first train.
    const rec = routes.find((r) => r.id === recommendation.routeId) ?? routes[0];
    const firstDep = rec.legs.find((l) => l.depart != null)?.depart;
    if (firstDep != null && travel > 0) {
      const leaveBy = firstDep - travel - pc.leadMins;
      position.leaveBy = fmtHHMM(leaveBy);
      recommendation.detail = sentences([
        leaveBy - now <= 0 ? `Leave now (${travel} min to ${config.places[pc.origin]?.name ?? 'the station'})` : `Leave by ${fmtHHMM(leaveBy)}`,
        recommendation.detail,
      ]);
    }
  }

  return {
    ...base,
    planStart: start,
    anchorTime: fmtHHMM(anchor),
    enRoute,
    anchors: anchorSummaries(pc, data, anchor, t),
    routes,
    recommendation,
    position,
  };
}

/** Next planned train you can still get to (no "you might already be on it" guess). */
function chooseUpcoming(pc: PeriodConfig, ready: number, requested?: number | null): number | null {
  const times = pc.anchorTimes.map(parseHHMM).filter((x): x is number => x != null).sort((a, b) => a - b);
  if (requested != null && times.includes(requested)) return requested;
  return times.find((T) => T >= ready - 1) ?? null;
}

/**
 * Between places and not on a train (walking, on the tube): keep the routes whose
 * next stop after `from` you're heading towards.
 */
function routesHeadedThisWay(config: CommuteConfig, pc: PeriodConfig, from: string, pos: PositionInput): Set<string> {
  const places = config.places;
  const scored: { id: string; detour: number }[] = [];
  for (const r of pc.routes) {
    const idx = r.legs.findIndex((l) => l.at === from);
    if (idx < 0) continue;
    const next = r.legs.slice(idx).map((l) => l.at).find((p) => p && p !== from) ?? pc.destination;
    if (!places[next] || !places[from]) continue;
    scored.push({ id: r.id, detour: distanceM(pos, places[from]) + distanceM(pos, places[next]) - distanceM(places[from], places[next]) });
  }
  const min = Math.min(...scored.map((s) => s.detour));
  return new Set(scored.filter((s) => s.detour <= min + 300).map((s) => s.id));
}

/** The train you're most likely on: left `from` most recently and hasn't reached `to` yet. */
function currentTrain(data: Data, from: string, to: string, now: number): RailService | undefined {
  const key = boardKey(from, to);
  const all = [...(data.arrBoards.get(key)?.services ?? []), ...(data.boards.get(key)?.services ?? [])];
  const candidates = all
    .filter((s) => !s.cancelled)
    .map((s) => ({ s, e: estimate(s, to) }))
    .filter(({ s, e }) => (e.dep ?? parseHHMM(s.std)!) <= now + 1 && (e.arr == null || e.arr >= now - 1))
    .sort((a, b) => (b.e.dep ?? 0) - (a.e.dep ?? 0));
  return candidates[0]?.s;
}

/** You're part-way: re-plan from where you are, offering only what you can still do. */
async function planFromHere(input: PlanInput, position: PositionResult): Promise<CommuteResult> {
  const { config, period, now } = input;
  const pc = config[period];
  const t = config.thresholds;
  const arrKeys = new Set<string>();
  if (position.kind === 'onboard') arrKeys.add(boardKey(position.from!, position.to!));
  const data = await fetchAll(pc, input, arrKeys);
  const base = baseResult(input, data);
  const empty = { planStart: now, anchorTime: null, enRoute: false, anchors: [] as AnchorTrain[] };

  if (position.kind === 'arrived') {
    return {
      ...base, ...empty, routes: [], position,
      recommendation: { routeId: null, level: 'ok', headline: `You've arrived`, detail: `You're at ${config.places[pc.destination]?.name ?? 'your destination'}.` },
    };
  }

  // Planned trains still matter for legs ahead of you (e.g. the 17:40 from London Bridge).
  const anchor = chooseUpcoming(pc, now, input.train);
  const routes: RouteResult[] = [];
  let anchorAhead = false; // is the planned-train leg still in front of you?
  let onTrain: number | null = null;

  if (position.kind === 'onboard') {
    const train = currentTrain(data, position.from!, position.to!, now);
    if (train) position.train = train.std;
    const std = train ? parseHHMM(train.std) : null;
    onTrain = std;
    for (const r of pc.routes) {
      const idx = r.legs.findIndex((l) => l.type === 'rail' && l.from === position.from && l.to === position.to);
      if (idx < 0) continue;
      anchorAhead ||= r.legs.slice(idx).some((l) => l.type === 'rail' && l.anchor);
      routes.push(
        simulate(r, now, anchor, data, input, std != null ? { fromIndex: idx, pinned: { legIndex: idx, std } } : { fromIndex: idx }),
      );
    }
  } else {
    const placeId = position.kind === 'at' ? position.place! : position.from!;
    const heading = position.kind === 'transit' ? routesHeadedThisWay(config, pc, placeId, input.position!) : null;
    for (const r of pc.routes) {
      const idx = r.legs.findIndex((l) => l.at === placeId);
      if (idx < 0 || (heading && !heading.has(r.id))) continue;
      anchorAhead ||= r.legs.slice(idx).some((l) => l.type === 'rail' && l.anchor);
      routes.push(simulate(r, now, anchor, data, input, { fromIndex: idx }));
    }
  }

  // Different routes can collapse into the same remaining journey (e.g. every
  // evening route ends with the train from London Bridge). Keep the first.
  const seen = new Set<string>();
  const unique = routes.filter((r) => {
    const sig = JSON.stringify(r.legs.filter((l) => l.type !== 'walk').map((l) => l.label));
    if (seen.has(sig)) return false;
    seen.add(sig);
    return true;
  });
  routes.length = 0;
  routes.push(...unique);

  let recommendation: Recommendation;
  if (routes.length === 0) {
    recommendation = { routeId: null, level: 'unknown', headline: 'Not on any of your routes', detail: 'Head for one of your usual stations and check again.' };
  } else if (position.kind === 'transit') {
    // Between stops: you've made your choice; show how it's going.
    const r = recommendBest(routes, t);
    recommendation = { ...r, headline: 'Keep going', detail: r.detail };
  } else if (routes[0].id === pc.routes[0].id) {
    recommendation = recommend(routes, t, HERE_WORDING);
  } else {
    recommendation = recommendBest(routes, t);
  }

  return {
    ...base,
    planStart: now,
    anchorTime: onTrain != null ? fmtHHMM(onTrain) : anchor != null ? fmtHHMM(anchor) : null,
    enRoute: position.kind === 'onboard',
    anchors: anchorAhead ? anchorSummaries(pc, data, onTrain ?? anchor, t) : [],
    routes,
    recommendation,
    position,
  };
}
