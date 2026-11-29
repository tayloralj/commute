import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chooseAnchor, planCommute, tubeWindow } from '../src/planner.ts';
import { MockRailSource, MockTflSource, type Scenario } from '../src/mock.ts';
import { parseHHMM } from '../src/time.ts';
import type { CommuteConfig } from '../src/types.ts';

const config: CommuteConfig = JSON.parse(readFileSync(new URL('../config/commute.json', import.meta.url), 'utf8'));
const t = config.thresholds;
const at = (s: string) => parseHHMM(s)!;

test('tube window counts trains in the 10 minutes before you arrive', () => {
  const eta = at('08:16');
  const trains = [at('08:05'), at('08:07'), at('08:10'), at('08:13'), at('08:17')];
  const w = tubeWindow(trains, eta, at('07:55'), t);
  assert.equal(w.count, 3); // 08:07, 08:10, 08:13 (08:05 is before the window)
  assert.equal(w.estimated, false);
  assert.equal(w.nextAfter, at('08:17'));
});

test('tube window is unknown when you arrive beyond the prediction horizon', () => {
  const w = tubeWindow([at('07:10')], at('08:16'), at('07:00'), t);
  assert.equal(w.count, null);
});

test('tube window estimates from frequency when the window started in the past', () => {
  const w = tubeWindow([at('17:51'), at('17:53'), at('17:58'), at('18:05')], at('17:52'), at('17:50'), t);
  assert.equal(w.estimated, true);
  assert.equal(w.count, 3); // 17:51, 17:53, 17:58 within 17:50-18:00
});

test('chooses the next train you can still catch, then stays with it en route', () => {
  const m = config.morning;
  assert.equal(chooseAnchor(m, at('06:30')), at('07:07'));
  assert.equal(chooseAnchor(m, at('07:05')), at('07:07')); // a bit late but still catchable
  assert.equal(chooseAnchor(m, at('07:10')), at('07:37'));
  assert.equal(chooseAnchor(m, at('07:55')), at('07:37')); // on the train
  assert.equal(chooseAnchor(m, at('09:30')), null);
  assert.equal(chooseAnchor(m, at('06:30'), at('07:37')), at('07:37')); // user override
});

async function plan(period: 'morning' | 'evening', time: string, scenario: Scenario) {
  const now = at(time);
  return planCommute({ config, period, now, rail: new MockRailSource(now, scenario), tfl: new MockTflSource(now, scenario) });
}

test('normal morning: usual route', async () => {
  const r = await plan('morning', '06:55', 'normal');
  assert.equal(r.recommendation.routeId, 'main');
  assert.equal(r.recommendation.level, 'ok');
});

test('cancelled 07:07: wait for the 07:37 rather than going via Victoria', async () => {
  const r = await plan('morning', '06:55', 'cancelled');
  assert.equal(r.recommendation.routeId, 'main@07:37');
});

test('late train before leaving: go via a Victoria train', async () => {
  const r = await plan('morning', '07:20', 'delayed');
  assert.equal(r.recommendation.level, 'bad');
  assert.match(r.recommendation.routeId!, /^(victoria|waterloo)$/);
});

test('on the train with a gappy Jubilee: switch at London Bridge', async () => {
  const r = await plan('morning', '07:55', 'sparse');
  assert.equal(r.enRoute, true);
  assert.equal(r.recommendation.routeId, 'dlr');
  assert.ok(!r.routes.some((x) => x.id === 'victoria'), 'Victoria route is no longer an option once on board');
});

test('on a late train: warning, not a switch', async () => {
  const r = await plan('morning', '07:55', 'delayed');
  assert.equal(r.recommendation.routeId, 'main');
  assert.equal(r.recommendation.level, 'warn');
});

test('evening with Jubilee severe and DLR suspended: Elizabeth line', async () => {
  const r = await plan('evening', '17:10', 'dlr');
  assert.equal(r.recommendation.routeId, 'elizabeth');
});
