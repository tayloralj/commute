// Shared types. All clock times are "London minutes": minutes since midnight
// Europe/London (e.g. 07:07 -> 427). Commutes don't cross midnight, so this
// keeps the maths simple and avoids timezone bugs.

export type Level = 'ok' | 'warn' | 'bad' | 'unknown';

// ---------- Data from feeds (normalised) ----------

export interface CallingPoint {
  crs: string;
  name: string;
  st: string; // scheduled "HH:MM"
  et: string; // "On time" | "HH:MM" | "Delayed" | "Cancelled" | "" (from et or at)
  cancelled: boolean;
}

export interface RailService {
  id: string;
  std: string; // scheduled departure "HH:MM"
  etd: string; // "On time" | "HH:MM" | "Delayed" | "Cancelled"
  platform?: string;
  operator?: string;
  destination: string;
  cancelled: boolean;
  reason?: string; // cancel or delay reason
  callingPoints: CallingPoint[]; // subsequent calling points
}

export interface Board {
  crs: string;
  stationName: string;
  services: RailService[];
  messages: string[]; // NRCC disruption messages
}

export interface TubeArrival {
  lineId: string;
  platformName: string; // e.g. "Eastbound - Platform 4"
  destination: string;
  expected: number; // London minutes (fractional)
  vehicleId?: string; // lets the logger follow a train between polls
}

/** How busy a station is, as a fraction of its normal peak (TfL "percentage of baseline"). */
export interface StationBusyness {
  live: number | null; // right now
  typical: number | null; // usual for this day of the week and 15-minute slot
}

export interface StationDisruption {
  stop: string;
  name: string;
  type: string;
  description: string;
}

/** Trains actually seen passing a platform (from the logger). */
export interface PassHistory {
  /** London-minute times of trains seen in [from, to), or null if we weren't watching then. */
  passes(stop: string, line: string, platform: string, from: number, to: number): number[] | null;
  /** Average trains per `windowMins` before `at` on recent weekdays, or null without enough history. */
  typical(stop: string, line: string, platform: string, at: number, windowMins: number): number | null;
}

export interface LineStatus {
  id: string;
  name: string;
  severity: number; // TfL statusSeverity, 10 = Good Service
  description: string;
  reason?: string;
}

export interface RailSource {
  name: string;
  /** Departures from `fromCrs` calling at `toCrs`. `timeOffset` shifts the window in minutes (-119..119). */
  board(fromCrs: string, toCrs: string, timeOffset?: number): Promise<Board>;
  /**
   * Arrivals at `toCrs` from `fromCrs`, normalised to look like departures from
   * `fromCrs` (std/etd at `fromCrs`, callingPoints containing `toCrs`). Used once
   * your train has left and dropped off the departure board.
   */
  arrivals?(toCrs: string, fromCrs: string): Promise<Board>;
}

export interface TflSource {
  name: string;
  arrivals(stopId: string): Promise<TubeArrival[]>;
  lineStatus(lineIds: string[]): Promise<LineStatus[]>;
  crowding?(stopId: string): Promise<StationBusyness>;
  disruptions?(stopIds: string[]): Promise<StationDisruption[]>;
}

// ---------- Config ----------

/** Every leg says which place it starts at, so the app can re-plan from wherever you are. */
interface LegBase {
  at?: string; // key into CommuteConfig.places
}

export interface RailLeg extends LegBase {
  type: 'rail';
  from: string; // CRS
  to: string; // CRS
  label?: string;
  anchor?: boolean; // the leg that uses the period's planned train times
  lines?: string[]; // TfL ids for the train operator's status, e.g. ["southern"]
}

export interface TubeLeg extends LegBase {
  type: 'tube';
  line: string; // TfL line id, e.g. "jubilee"
  stop: string; // TfL StopPoint id (where you board)
  platform: string; // prefix of platformName, e.g. "Eastbound"
  destination?: string; // only count trains whose destination contains this (DLR has no "Eastbound")
  rideMins: number;
  label?: string;
  countTrains?: boolean; // apply the "trains in the N mins before I arrive" rule
  assumedWaitMins?: number; // used when predictions don't reach that far
}

/** A leg we only check the line status of (DLR, Elizabeth line, District...). */
export interface LineLeg extends LegBase {
  type: 'line';
  lines: string[]; // any one of these working is fine (e.g. district OR circle)
  rideMins: number;
  waitMins?: number;
  label: string;
}

export interface WalkLeg extends LegBase {
  type: 'walk';
  mins: number;
  label: string;
}

export type Leg = RailLeg | TubeLeg | LineLeg | WalkLeg;

export interface RouteConfig {
  id: string;
  name: string;
  decideAt?: string; // where you'd switch to this route, shown in the UI
  legs: Leg[];
}

export interface Place {
  name: string;
  lat: number;
  lon: number;
  radiusM: number; // you count as "at" this place within this distance
  waypoint?: boolean; // somewhere you pass through on a train (triggers a check, but you're never "at" it)
}

export interface PeriodConfig {
  label: string;
  origin: string; // place id where the journey starts (station or office)
  destination: string; // place id where it ends
  /** Planned departure times for the main route's anchor rail leg. */
  anchorTimes: string[];
  /** Plan starts this many minutes before the anchor train departs. */
  leadMins: number;
  routes: RouteConfig[]; // first one is the main route
}

export interface Thresholds {
  delayWarnMins: number;
  delayBadMins: number;
  windowMins: number;
  minTrainsInWindow: number;
  predictionHorizonMins: number;
  busyWarnRatio: number; // station this much busier than usual = watch
  busyBadRatio: number; // ...or this much = problem
}

export interface CommuteConfig {
  thresholds: Thresholds;
  stations: Record<string, string>; // CRS -> name
  places: Record<string, Place>;
  morning: PeriodConfig;
  evening: PeriodConfig;
}

// ---------- Position ----------

export interface PositionInput {
  lat: number;
  lon: number;
  accuracyM?: number;
  lastPlace?: string; // last place you were "at", remembered by the phone
  lastPlaceAgeMins?: number;
}

export interface PositionResult {
  /**
   * before: at home/office, not yet at the first station
   * origin: at the first station / office
   * at: at a station part-way (an interchange)
   * onboard: on a train between two stations
   * transit: between places but not on a known train (tube, walking)
   * arrived: at the destination
   */
  kind: 'before' | 'origin' | 'at' | 'onboard' | 'transit' | 'arrived';
  description: string;
  place?: string;
  from?: string;
  to?: string;
  distanceM?: number;
  travelMins?: number;
  leaveBy?: string; // "HH:MM"
  train?: string; // the train you're on, "HH:MM" from `from`
}

// ---------- Results ----------

export interface LegResult {
  type: Leg['type'];
  label: string;
  level: Level;
  notes: string[];
  depart?: number; // London minutes
  arrive?: number;
  rail?: {
    std: string;
    etd: string;
    platform?: string;
    operator?: string;
    delayMins: number | null;
    arrivalAt?: string; // "HH:MM" estimated at the leg's destination
  };
  window?: TubeWindow;
  busy?: { name: string; ratio: number; live: number; typical: number };
}

export interface TubeWindow {
  platformEta: number; // when you reach the platform
  windowMins: number;
  count: number | null; // null = not in prediction range yet
  estimated: boolean; // window started in the past: counted the next windowMins instead
  minRequired: number;
  trainsInWindow: number[]; // London minutes
  nextAfter: number | null;
  biggestGapMins: number | null;
  observed: number[]; // trains in the window the logger actually saw pass
  typical: number | null; // what the count usually is at this time
}

export interface RouteResult {
  id: string;
  name: string;
  decideAt?: string;
  level: Level;
  reasons: string[];
  arriveAt: number | null;
  legs: LegResult[];
  laterTrain?: string; // the usual route on a later planned train
}

export interface AnchorTrain {
  std: string;
  etd: string;
  platform?: string;
  cancelled: boolean;
  delayMins: number | null;
  level: Level;
  reason?: string;
  found: boolean;
  selected: boolean;
}

export interface Recommendation {
  routeId: string | null;
  headline: string;
  level: Level;
  detail: string;
}

export interface CommuteResult {
  period: 'morning' | 'evening';
  periodLabel: string;
  now: number;
  planStart: number | null;
  anchorTime: string | null;
  enRoute: boolean; // the planned train has already left; assuming you're on it
  anchors: AnchorTrain[];
  recommendation: Recommendation;
  routes: RouteResult[];
  lines: LineStatus[];
  messages: string[];
  sources: { rail: string; tfl: string };
  errors: string[];
  notice?: string;
  position?: PositionResult;
}
