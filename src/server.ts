import { createServer, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenLdbwsSource, RailDataMarketplaceSource } from './darwin.ts';
import { TflLiveSource } from './tfl.ts';
import { MockRailSource, MockTflSource, SCENARIOS, isScenario, mockGaps, type Scenario } from './mock.ts';
import { JubileeLogger, MockHistory, type LogTarget } from './logger.ts';
import { planCommute } from './planner.ts';
import { londonMinutes, parseHHMM } from './time.ts';
import type { Board, CommuteConfig, LineStatus, RailService, RailSource, StationBusyness, StationDisruption, TflSource, TubeArrival } from './types.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = join(ROOT, 'public');
const CONFIG = process.env.COMMUTE_CONFIG ?? join(ROOT, 'config', 'commute.json');
const PORT = Number(process.env.PORT ?? 3000);

// ---------- caching wrappers (keep well inside API rate limits) ----------

function cached<T>(ttlMs: number) {
  const store = new Map<string, { at: number; value: Promise<T> }>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const hit = store.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = load();
    store.set(key, { at: Date.now(), value });
    value.catch(() => store.delete(key));
    return value;
  };
}

const RECENT_TTL_MS = 2 * 60 * 60 * 1000;

class CachedRail implements RailSource {
  name: string;
  private inner: RailSource;
  private cache = cached<Board>(30_000);
  // Remember recently seen departures so we can still track a train after it
  // drops off the departure board even if an arrivals feed isn't configured.
  private recent = new Map<string, Map<string, { service: RailService; seenAt: number }>>();
  constructor(inner: RailSource) {
    this.inner = inner;
    this.name = inner.name;
  }
  async board(from: string, to: string, timeOffset = 0) {
    const b = await this.cache(`${from}>${to}@${timeOffset}`, () => this.inner.board(from, to, timeOffset));
    const key = `${from}>${to}`;
    let map = this.recent.get(key);
    if (!map) {
      map = new Map();
      this.recent.set(key, map);
    }
    const now = Date.now();
    for (const s of b.services) map.set(s.std, { service: s, seenAt: now });
    for (const [k, v] of map) if (now - v.seenAt > RECENT_TTL_MS) map.delete(k);
    return b;
  }
  async arrivals(to: string, from: string): Promise<Board> {
    const key = `${from}>${to}`;
    if (this.inner.arrivals) {
      return this.cache(`arr:${key}`, () => this.inner.arrivals!(to, from));
    }
    const now = Date.now();
    const map = this.recent.get(key);
    const services = map
      ? [...map.values()].filter((v) => now - v.seenAt <= RECENT_TTL_MS).map((v) => v.service)
      : [];
    return { crs: from, stationName: from, services, messages: [] };
  }
}

class CachedTfl implements TflSource {
  name: string;
  private inner: TflSource;
  private arr = cached<TubeArrival[]>(20_000);
  private status = cached<LineStatus[]>(60_000);
  private busy = cached<StationBusyness>(120_000);
  private disr = cached<StationDisruption[]>(120_000);
  constructor(inner: TflSource) {
    this.inner = inner;
    this.name = inner.name;
  }
  arrivals(stop: string) {
    return this.arr(stop, () => this.inner.arrivals(stop));
  }
  lineStatus(ids: string[]) {
    return this.status(ids.join(','), () => this.inner.lineStatus(ids));
  }
  crowding(stop: string) {
    return this.busy(stop, () => this.inner.crowding!(stop));
  }
  disruptions(stops: string[]) {
    return this.disr(stops.join(','), () => this.inner.disruptions!(stops));
  }
}

// ---------- source selection ----------

function liveRail(): RailSource | null {
  const mode = process.env.RAIL_SOURCE ?? 'auto';
  if (mode === 'mock') return null;
  if ((mode === 'auto' || mode === 'openldbws') && process.env.DARWIN_TOKEN)
    return new CachedRail(new OpenLdbwsSource(process.env.DARWIN_TOKEN));
  if ((mode === 'auto' || mode === 'raildata') && process.env.RDM_API_KEY)
    return new CachedRail(
      new RailDataMarketplaceSource(
        process.env.RDM_API_KEY,
        process.env.RDM_DEPBOARD_URL || undefined,
        process.env.RDM_ARRBOARD_URL || undefined,
        process.env.RDM_ARR_API_KEY || undefined,
      ),
    );
  return null;
}

function liveTfl(): TflSource | null {
  if (process.env.TFL_SOURCE === 'mock') return null;
  return new CachedTfl(new TflLiveSource(process.env.TFL_APP_KEY));
}

// Pretend locations for demo mode. `last` = the station the phone last saw you at.
const DEMO_PLACES = {
  morning: [
    { id: 'home', label: 'At home (village, 1.5 km from the station)', lat: 51.2835, lon: -0.0350 },
    { id: 'woh', label: 'At Woldingham station', lat: 51.2903, lon: -0.0519 },
    { id: 'ecr', label: 'On the train, near East Croydon', lat: 51.3755, lon: -0.0925, last: 'WOH' },
    { id: 'nwd', label: 'On the train, near Norwood Junction', lat: 51.3970, lon: -0.0752, last: 'WOH' },
    { id: 'clj-train', label: 'On a Victoria train, near Balham', lat: 51.4431, lon: -0.1525, last: 'WOH' },
    { id: 'lbg', label: 'At London Bridge', lat: 51.5048, lon: -0.0863, last: 'WOH' },
    { id: 'bridge', label: 'Walking over London Bridge to Monument', lat: 51.5083, lon: -0.0877, last: 'LBG' },
    { id: 'bank', label: 'At Bank DLR', lat: 51.5126, lon: -0.0886, last: 'LBG' },
    { id: 'cwf', label: 'At Canary Wharf', lat: 51.5045, lon: -0.0195, last: 'LBG' },
  ],
  evening: [
    { id: 'office', label: 'At the office, Canary Wharf', lat: 51.5045, lon: -0.0195 },
    { id: 'wsm', label: 'At Westminster', lat: 51.5010, lon: -0.1246, last: 'CWF' },
    { id: 'lbg', label: 'At London Bridge', lat: 51.5048, lon: -0.0863, last: 'CWF' },
    { id: 'ecr', label: 'On the train, near East Croydon', lat: 51.3755, lon: -0.0925, last: 'LBG' },
    { id: 'woh', label: 'At Woldingham', lat: 51.2903, lon: -0.0519, last: 'LBG' },
  ],
};

const LIVE_RAIL = liveRail();
const LIVE_TFL = liveTfl();

async function loadConfig(): Promise<CommuteConfig> {
  return JSON.parse(await readFile(CONFIG, 'utf8'));
}

/** Every platform where we count trains, from the routes config. */
function logTargets(config: CommuteConfig): LogTarget[] {
  const out = new Map<string, LogTarget>();
  for (const period of [config.morning, config.evening])
    for (const r of period.routes)
      for (const l of r.legs)
        if (l.type === 'tube' && l.countTrains) out.set(`${l.stop}|${l.platform}`, { stop: l.stop, line: l.line, platform: l.platform });
  return [...out.values()];
}

const LOGGER = LIVE_TFL && process.env.LOGGER !== 'off'
  ? new JubileeLogger(LIVE_TFL, logTargets(await loadConfig()), process.env.DATA_DIR || undefined)
  : null;

// ---------- HTTP ----------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    // The Android app loads its pages from inside the APK, so it calls us cross-origin.
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(body));
}

async function planFromQuery(url: URL) {
  const at = parseHHMM(url.searchParams.get('at') ?? undefined);
  const scenarioParam = url.searchParams.get('scenario');
  const scenario: Scenario = isScenario(scenarioParam) ? scenarioParam : 'normal';
  // Pretending it's a different time only makes sense with fake data.
  const demo = url.searchParams.get('demo') === '1' || at != null;
  const now = at ?? londonMinutes();
  const periodParam = url.searchParams.get('period');
  const period = periodParam === 'morning' || periodParam === 'evening' ? periodParam : now < 12 * 60 ? 'morning' : 'evening';

  const rail = !demo && LIVE_RAIL ? LIVE_RAIL : new MockRailSource(now, scenario);
  const tfl = !demo && LIVE_TFL ? LIVE_TFL : new MockTflSource(now, scenario);
  const train = parseHHMM(url.searchParams.get('train') ?? undefined);
  const history = !demo && LIVE_TFL ? LOGGER ?? undefined : new MockHistory(now, mockGaps('jubilee', scenario));
  const num = (k: string) => {
    const v = url.searchParams.get(k);
    return v == null || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v);
  };
  const lat = num('lat');
  const lon = num('lon');
  const position =
    lat != null && lon != null
      ? {
          lat, lon,
          accuracyM: num('acc'),
          lastPlace: url.searchParams.get('last') || undefined,
          lastPlaceAgeMins: num('lastAge'),
        }
      : undefined;
  const result = await planCommute({ config: await loadConfig(), period, now, train, position, history, rail, tfl });
  return { ...result, demo, scenario };
}

/** Short version for phone notifications. */
function notification(r: Awaited<ReturnType<typeof planFromQuery>>) {
  const where = r.position && r.position.kind !== 'before' ? r.position.description : undefined;
  return {
    title: r.recommendation.headline,
    body: [where, r.recommendation.detail].filter(Boolean).join(' · ').slice(0, 400),
    level: r.recommendation.level,
    routeId: r.recommendation.routeId,
    // Changes when the advice changes; the phone only re-notifies when this differs.
    key: `${r.period}|${r.recommendation.routeId}|${r.recommendation.level}|${r.recommendation.headline}`,
  };
}

async function serveStatic(pathname: string, res: ServerResponse) {
  const rel = normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[/\\])+/, '');
  const file = join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) return json(res, 403, { error: 'forbidden' });
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch {
    json(res, 404, { error: 'not found' });
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400' });
      return res.end();
    }
    if (url.pathname === '/api/health') return json(res, 200, { ok: true });
    if (url.pathname === '/api/logger') return json(res, 200, LOGGER?.stats() ?? { running: false });
    if (url.pathname === '/api/commute') return json(res, 200, await planFromQuery(url));
    if (url.pathname === '/api/notify') return json(res, 200, notification(await planFromQuery(url)));
    if (url.pathname === '/api/meta')
      return json(res, 200, {
        rail: LIVE_RAIL?.name ?? 'Mock rail data (no Darwin/RDM key set)',
        tfl: LIVE_TFL?.name ?? 'Mock TfL data',
        railLive: !!LIVE_RAIL,
        scenarios: SCENARIOS,
        demoPlaces: DEMO_PLACES,
        places: (await loadConfig()).places,
        // When the phone should check in the background (weekdays, London time).
        windows: [
          { from: '06:15', to: '08:45' },
          { from: '16:45', to: '19:00' },
        ],
      });
    if (req.method === 'GET') return await serveStatic(url.pathname, res);
    json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    console.error(err);
    json(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, () => {
  console.log(`Commute checker on http://localhost:${PORT}`);
  console.log(`  rail: ${LIVE_RAIL?.name ?? 'MOCK (set DARWIN_TOKEN or RDM_API_KEY in .env for live trains)'}`);
  console.log(`  tfl:  ${LIVE_TFL?.name ?? 'MOCK'}`);
  void LOGGER?.start().catch((e) => console.error('logger: failed to start', e));
});
