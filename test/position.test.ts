import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolvePosition, travelMins } from '../src/position.ts';
import { planCommute } from '../src/planner.ts';
import { MockRailSource, MockTflSource, type Scenario } from '../src/mock.ts';
import { parseHHMM } from '../src/time.ts';
import type { CommuteConfig, PositionInput } from '../src/types.ts';

const config: CommuteConfig = JSON.parse(readFileSync(new URL('../config/commute.json', import.meta.url), 'utf8'));
const at = (s: string) => parseHHMM(s)!;

const HOME = { lat: 51.2835, lon: -0.035 };
const WOH = { lat: 51.2903, lon: -0.0519 };
const EAST_CROYDON = { lat: 51.3755, lon: -0.0925 };
const BALHAM = { lat: 51.4431, lon: -0.1525 };
const LBG = { lat: 51.5048, lon: -0.0863 };
const ON_LONDON_BRIDGE = { lat: 51.5083, lon: -0.0877 };
const CANARY_WHARF = { lat: 51.5045, lon: -0.0195 };

const where = (pos: PositionInput, period: 'morning' | 'evening' = 'morning') => resolvePosition(config, config[period], pos);

test('works out where you are', () => {
  assert.equal(where(HOME).kind, 'before');
  assert.equal(where(WOH).kind, 'origin');
  assert.equal(where(LBG).kind, 'at');
  assert.equal(where(CANARY_WHARF).kind, 'arrived');
  assert.equal(where(CANARY_WHARF, 'evening').kind, 'origin');
});

test('on a train: which line depends on where you are', () => {
  const lbgTrain = where({ ...EAST_CROYDON, lastPlace: 'WOH', lastPlaceAgeMins: 15 });
  assert.equal(lbgTrain.kind, 'onboard');
  assert.equal(lbgTrain.to, 'LBG'); // shared track at East Croydon: main route wins
  const vicTrain = where({ ...BALHAM, lastPlace: 'WOH', lastPlaceAgeMins: 25 });
  assert.equal(vicTrain.kind, 'onboard');
  assert.notEqual(vicTrain.to, 'LBG');
});

test('walking near a station is not "on a train"', () => {
  const p = where({ ...ON_LONDON_BRIDGE, lastPlace: 'LBG', lastPlaceAgeMins: 3 });
  assert.equal(p.kind, 'transit');
});

test('stale "last seen" is ignored', () => {
  assert.equal(where({ ...EAST_CROYDON, lastPlace: 'WOH', lastPlaceAgeMins: 600 }).kind, 'before');
});

test('leaving Woldingham back towards home is not "on a train" or "transit"', () => {
  const p = where({ ...HOME, lastPlace: 'WOH', lastPlaceAgeMins: 20 });
  assert.equal(p.kind, 'before');
});

test('travel time: walk when close, drive when far', () => {
  assert.equal(travelMins(1000), 16);
  assert.ok(travelMins(8000) < 40);
});

async function plan(time: string, scenario: Scenario, position: PositionInput, period: 'morning' | 'evening' = 'morning') {
  const now = at(time);
  return planCommute({ config, period, now, position, rail: new MockRailSource(now, scenario), tfl: new MockTflSource(now, scenario) });
}

test('at home: tells you when to leave', async () => {
  const r = await plan('06:30', 'normal', HOME);
  assert.equal(r.position?.kind, 'before');
  assert.equal(r.position?.leaveBy, '06:40'); // 07:07 - 5 min early - 22 min walk
  assert.match(r.recommendation.detail, /Leave by 06:40/);
});

test('at home, 07:07 cancelled: get the 07:37 instead', async () => {
  const r = await plan('06:30', 'cancelled', HOME);
  assert.equal(r.recommendation.headline, 'Get the 07:37 instead');
  assert.equal(r.position?.leaveBy, '07:10');
});

test('on the 07:07 with a gappy Jubilee: change at London Bridge', async () => {
  const r = await plan('07:25', 'sparse', { ...EAST_CROYDON, lastPlace: 'WOH', lastPlaceAgeMins: 18 });
  assert.equal(r.position?.train, '07:07');
  assert.equal(r.recommendation.routeId, 'dlr');
  assert.match(r.recommendation.headline, /^Change:/);
  assert.ok(r.anchors.find((a) => a.std === '07:07')?.selected);
});

test('on a Victoria train: only the Victoria routes are offered', async () => {
  const r = await plan('07:45', 'normal', { ...BALHAM, lastPlace: 'WOH', lastPlaceAgeMins: 23 });
  assert.ok(r.routes.length > 0);
  assert.ok(r.routes.every((x) => x.id === 'victoria' || x.id === 'waterloo'));
});

test('at London Bridge, Jubilee fine: carry on as normal', async () => {
  const r = await plan('07:44', 'normal', { ...LBG, lastPlace: 'WOH', lastPlaceAgeMins: 37 });
  assert.equal(r.recommendation.headline, 'Carry on as normal');
  assert.deepEqual(r.routes.map((x) => x.id), ['main', 'dlr', 'elizabeth']);
});

test('evening at London Bridge: just your train, no duplicates', async () => {
  const r = await plan('17:33', 'normal', { ...LBG, lastPlace: 'CWF', lastPlaceAgeMins: 15 }, 'evening');
  assert.equal(r.routes.length, 1);
  assert.equal(r.recommendation.headline, 'Carry on as normal');
});
