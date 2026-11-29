import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planCommute, tubeWindow } from '../src/planner.ts';
import { MockRailSource, MockTflSource, type Scenario } from '../src/mock.ts';
import { JubileeLogger, MockHistory } from '../src/logger.ts';
import { closureLevel } from '../src/tfl.ts';
import { londonMinutes, parseHHMM } from '../src/time.ts';
import type { CommuteConfig, TflSource, TubeArrival } from '../src/types.ts';

const config: CommuteConfig = JSON.parse(readFileSync(new URL('../config/commute.json', import.meta.url), 'utf8'));
const t = config.thresholds;
const at = (s: string) => parseHHMM(s)!;
const LBG = { lat: 51.5048, lon: -0.0863, lastPlace: 'WOH', lastPlaceAgeMins: 37 };

async function plan(time: string, scenario: Scenario, withHistory = true, position?: typeof LBG) {
  const now = at(time);
  return planCommute({
    config, period: 'morning', now, position,
    history: withHistory ? new MockHistory(now, [2.5, 2, 3, 2.5]) : undefined,
    rail: new MockRailSource(now, scenario), tfl: new MockTflSource(now, scenario),
  });
}

test('window uses trains actually seen for the part already gone', () => {
  const now = at('07:50');
  const eta = at('07:54');
  const observed = [at('07:45'), at('07:47'), at('07:49')];
  const predicted = [at('07:51'), at('07:53'), at('07:56')];
  const w = tubeWindow(predicted, eta, now, t, observed, 5);
  assert.equal(w.estimated, false);
  assert.equal(w.count, 5); // 07:45, 07:47, 07:49 seen + 07:51, 07:53 due
  assert.deepEqual(w.observed, observed);
  assert.equal(w.typical, 5);
});

test('closures: whole station closed is a problem, lift outages are ignored', () => {
  assert.equal(closureLevel({ stop: 'x', name: 'x', type: 'Closure', description: 'London Bridge station is closed due to overcrowding.' }), 'bad');
  assert.equal(closureLevel({ stop: 'x', name: 'x', type: 'Information', description: 'Tooley Street entrance closed until 10:00.' }), 'warn');
  assert.equal(closureLevel({ stop: 'x', name: 'x', type: 'Lift', description: 'The lift to platform 4 is closed.' }), null);
});

test('London Bridge Underground closed: walk to Monument instead', async () => {
  const r = await plan('07:44', 'closed', true, LBG);
  assert.equal(r.recommendation.routeId, 'dlr');
  assert.ok(r.messages.some((m) => /closed due to overcrowding/.test(m)));
});

test('London Bridge much busier than usual: change', async () => {
  const r = await plan('07:44', 'busy', true, LBG);
  assert.equal(r.routes[0].level, 'bad');
  assert.ok(r.routes[0].reasons.some((x) => /70% busier than usual/.test(x)));
});

test('Southern severe delays count against Southern trains only', async () => {
  const r = await plan('06:55', 'southern');
  const main = r.routes.find((x) => x.id === 'main')!;
  assert.equal(main.level, 'bad');
  assert.ok(main.reasons.some((x) => /^Southern: Severe Delays/.test(x)));
  assert.ok(r.lines.some((l) => l.id === 'southern'));
});

test('logger records a train once it has been and gone', async () => {
  let board: TubeArrival[] = [];
  const fake: TflSource = { name: 'fake', arrivals: async () => board, lineStatus: async () => [] };
  const logger = new JubileeLogger(fake, [{ stop: 'S', line: 'jubilee', platform: 'Eastbound' }]);
  const t0 = Date.now();
  const m = (ms: number) => londonMinutes(new Date(ms));
  const train = (id: string, dueMs: number): TubeArrival => ({ lineId: 'jubilee', platformName: 'Eastbound - Platform 4', destination: 'Stratford', expected: m(dueMs), vehicleId: id });

  board = [train('101', t0 + 40_000), train('102', t0 + 8 * 60_000)];
  await logger.tick(t0);
  board = [train('102', t0 + 7.5 * 60_000)]; // 101 has gone; 102 still coming
  await logger.tick(t0 + 30_000);
  board = []; // 102 vanished while still far away (e.g. reformed): not a pass
  await logger.tick(t0 + 60_000);

  const seen = logger.passes('S', 'jubilee', 'Eastbound', m(t0), m(t0) + 10)!;
  assert.equal(logger.passes('S', 'jubilee', 'Eastbound', m(t0) - 5, m(t0) + 10), null, "can't vouch for before it started watching");
  assert.equal(seen.length, 1);
  assert.equal(logger.stats().passesStored, 1);
});
