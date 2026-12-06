import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normaliseArrivalBoard, normaliseBoard, parseSoapArrivalBoard, parseSoapBoard, RailDataMarketplaceSource } from '../src/darwin.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

test('parses a Darwin SOAP departure board', () => {
  const b = parseSoapBoard(fixture('dep-board.xml'));
  assert.equal(b.crs, 'WOH');
  assert.equal(b.services.length, 2);
  const [late, cancelled] = b.services;
  assert.equal(late.std, '07:07');
  assert.equal(late.etd, '07:15');
  assert.equal(late.platform, '1');
  assert.equal(late.destination, 'London Bridge');
  assert.match(late.reason!, /points failure/);
  assert.deepEqual(late.callingPoints.map((c) => [c.crs, c.st, c.et]), [['ECR', '07:19', '07:27'], ['LBG', '07:40', '07:49']]);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.callingPoints[0].cancelled, true);
  assert.deepEqual(b.messages, ['Disruption between East Croydon and London Bridge.']);
});

test('arrival board is reshaped to look like a departure from the origin', () => {
  const b = parseSoapArrivalBoard(fixture('arr-board.xml'), 'WOH');
  assert.equal(b.services.length, 1);
  const s = b.services[0];
  assert.equal(s.std, '07:07');
  assert.equal(s.etd, '07:12'); // actual departure
  assert.deepEqual(s.callingPoints.map((c) => [c.crs, c.st, c.et]), [['LBG', '07:40', '07:46']]);
});

test('SOAP faults become errors', () => {
  const xml = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><soap:Fault><faultcode>soap:Client</faultcode><faultstring>Invalid token</faultstring></soap:Fault></soap:Body></soap:Envelope>`;
  assert.throws(() => parseSoapBoard(xml), /Invalid token/);
});

test('normalises the Rail Data Marketplace JSON shape too', () => {
  const b = normaliseBoard({
    locationName: 'Woldingham',
    crs: 'WOH',
    nrccMessages: [{ Value: '<p>Engineering works</p>' }],
    trainServices: [
      {
        std: '07:07', etd: 'On time', platform: '2', operator: 'Southern', serviceID: 'x',
        destination: [{ locationName: 'London Bridge', crs: 'LBG' }],
        subsequentCallingPoints: [{ callingPoint: [{ locationName: 'London Bridge', crs: 'LBG', st: '07:40', et: 'On time' }] }],
      },
    ],
  });
  assert.equal(b.services[0].etd, 'On time');
  assert.equal(b.services[0].callingPoints[0].crs, 'LBG');
  assert.deepEqual(b.messages, ['Engineering works']);
});

test('arrival board uses actual arrival time (ata) when eta is empty', () => {
  const b = normaliseArrivalBoard(
    {
      crs: 'LBG',
      locationName: 'London Bridge',
      trainServices: [
        {
          serviceID: 'arr1', sta: '07:40', eta: '', ata: '07:42', operator: 'Southern',
          destination: [{ locationName: 'London Bridge' }],
          previousCallingPoints: [{ callingPoint: [{ crs: 'WOH', locationName: 'Woldingham', st: '07:07', at: 'No report' }] }],
        },
      ],
    },
    'WOH',
  );
  assert.equal(b.services.length, 1);
  assert.equal(b.services[0].etd, 'No report');
  assert.equal(b.services[0].callingPoints[0].et, '07:42');
});

test('RailDataMarketplaceSource omits arrivals when no arrUrl is configured', () => {
  const withoutArr = new RailDataMarketplaceSource('key');
  assert.equal(withoutArr.arrivals, undefined);
  const withArr = new RailDataMarketplaceSource('key', undefined, 'https://example.test/arr');
  assert.equal(typeof withArr.arrivals, 'function');
});
