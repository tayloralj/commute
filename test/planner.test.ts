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

test('outside planned anchor times: falls back to next live train on the board', async () => {
  const now = at('08:00');
  const r = await planCommute({
    config, period: 'morning', now,
    position: { lat: 51.2903, lon: -0.0519 }, // at Woldingham after 07:37
    rail: new MockRailSource(now, 'normal'),
    tfl: new MockTflSource(now, 'normal'),
  });
  assert.equal(r.anchorTime, '08:07');
  assert.equal(r.recommendation.routeId, 'main');
  assert.equal(r.recommendation.level, 'ok');
  assert.ok(r.anchors.some((a) => a.std === '08:07' && a.selected));
});

test('shifted timetable (+/- 5 min): matches the real train instead of "Too early to call"', async () => {
  const now = at('06:55');
  const inner = new MockRailSource(now, 'normal');
  const shiftedRail = {
    name: 'Rail Data Marketplace (JSON)',
    async board(from: string, to: string, offset?: number) {
      const b = await inner.board(from, to, offset);
      if (from === 'WOH' && to === 'LBG') {
        for (const s of b.services) if (s.std === '07:07') s.std = '07:08';
      }
      return b;
    },
  };
  const r = await planCommute({ config, period: 'morning', now, rail: shiftedRail, tfl: new MockTflSource(now, 'normal') });
  assert.equal(r.anchorTime, '07:08');
  assert.equal(r.recommendation.routeId, 'main');
  assert.equal(r.recommendation.level, 'ok');
});

test('high-frequency connecting legs use offset board when 10 rows do not reach arrival time', async () => {
  const now = at('06:35');
  const r = await planCommute({
    config, period: 'morning', now,
    rail: new MockRailSource(now, 'normal'),
    tfl: new MockTflSource(now, 'normal'),
  });
  const elizabeth = r.routes.find((x) => x.id === 'elizabeth')!;
  const waterloo = r.routes.find((x) => x.id === 'waterloo')!;
  assert.equal(elizabeth.level, 'ok');
  assert.equal(waterloo.level, 'ok');
  assert.ok(elizabeth.arriveAt != null);
  assert.ok(waterloo.arriveAt != null);
});

test('evening at 17:00: DLR and Elizabeth backups start early enough to catch the 17:40', async () => {
  const r = await plan('evening', '17:00', 'normal');
  const dlr = r.routes.find((x) => x.id === 'dlr')!;
  const elizabeth = r.routes.find((x) => x.id === 'elizabeth')!;
  assert.equal(dlr.level, 'ok');
  assert.equal(elizabeth.level, 'ok');
  assert.equal(dlr.legs.at(-1)?.rail?.std, '17:40');
  assert.equal(elizabeth.legs.at(-1)?.rail?.std, '17:40');
});

test('live on-time train with network-wide Southern severe delays is a watch, not bad', async () => {
  const now = at('06:55');
  const inner = new MockRailSource(now, 'normal');
  const liveRail = {
    name: 'Rail Data Marketplace (JSON)',
    board: (from: string, to: string, offset?: number) => inner.board(from, to, offset),
  };
  const r = await planCommute({ config, period: 'morning', now, rail: liveRail, tfl: new MockTflSource(now, 'southern') });
  assert.equal(r.recommendation.routeId, 'main');
  assert.equal(r.recommendation.level, 'warn');
});

test('stale manual train selection falls back automatically once the train has gone', async () => {
  const now = at('07:20');
  const r = await planCommute({
    config, period: 'morning', now,
    train: at('07:07'),
    position: { lat: 51.2903, lon: -0.0519 }, // at Woldingham; 07:07 already left
    rail: new MockRailSource(now, 'normal'),
    tfl: new MockTflSource(now, 'normal'),
  });
  assert.equal(r.anchorTime, '07:37');
  assert.equal(r.recommendation.level, 'ok');
});

test('onboard currentTrain matches geographic progress when an earlier train is delayed', async () => {
  const now = at('07:39');
  const rail = {
    name: 'Rail Data Marketplace (JSON)',
    async board(from: string, to: string) {
      return { crs: from, stationName: from, services: [], messages: [] };
    },
    async arrivals(to: string, from: string) {
      if (from !== 'WOH' || to !== 'LBG') return { crs: from, stationName: from, services: [], messages: [] };
      return {
        crs: 'WOH',
        stationName: 'London Bridge',
        messages: [],
        services: [
          {
            id: 'delayed-0707', std: '07:07', etd: '07:17', operator: 'Southern', destination: 'London Bridge', cancelled: false,
            callingPoints: [{ crs: 'LBG', name: 'London Bridge', st: '07:40', et: '07:50', cancelled: false }],
          },
          {
            id: 'ontime-0737', std: '07:37', etd: 'On time', operator: 'Southern', destination: 'London Bridge', cancelled: false,
            callingPoints: [{ crs: 'LBG', name: 'London Bridge', st: '08:10', et: 'On time', cancelled: false }],
          },
        ],
      };
    },
  };
  const r = await planCommute({
    config, period: 'morning', now,
    // Near Norwood Junction (~60% of the way from Woldingham to London Bridge)
    position: { lat: 51.397, lon: -0.0752, lastPlace: 'WOH', lastPlaceAgeMins: 22 },
    rail,
    tfl: new MockTflSource(now, 'normal'),
  });
  assert.equal(r.position?.train, '07:07');
});

test('no direct LBG->WOH trains on Sunday: recommends Victoria/Waterloo rather than DLR to LBG', async () => {
  const now = at('17:50');
  const inner = new MockRailSource(now, 'normal');
  const sundayRail = {
    name: 'Rail Data Marketplace (JSON)',
    async board(from: string, to: string, offset?: number) {
      if (from === 'LBG' && to === 'WOH') return { crs: 'LBG', stationName: 'London Bridge', services: [], messages: [] };
      return inner.board(from, to, offset);
    },
  };
  const r = await planCommute({ config, period: 'evening', now, rail: sundayRail, tfl: new MockTflSource(now, 'normal') });
  assert.equal(r.routes.find((x) => x.id === 'dlr')?.level, 'bad');
  assert.match(r.recommendation.routeId!, /^(victoria|waterloo)$/);
});

test('after anchor window with no LBG->WOH trains: still simulates and recommends Victoria/Waterloo', async () => {
  const now = at('19:20');
  const inner = new MockRailSource(now, 'normal');
  const sundayRail = {
    name: 'Rail Data Marketplace (JSON)',
    async board(from: string, to: string, offset?: number) {
      if (from === 'LBG' && to === 'WOH') return { crs: 'LBG', stationName: 'London Bridge', services: [], messages: [] };
      return inner.board(from, to, offset);
    },
  };
  const r = await planCommute({ config, period: 'evening', now, rail: sundayRail, tfl: new MockTflSource(now, 'normal') });
  assert.ok(r.routes.length >= 5);
  assert.match(r.recommendation.routeId!, /^(victoria|waterloo)$/);
  assert.ok(r.routes.find((x) => x.id === 'victoria')?.arriveAt != null);
  assert.ok(r.routes.find((x) => x.id === 'waterloo')?.arriveAt != null);
});
