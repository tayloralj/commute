// National Rail live departures (Darwin).
//
// Two ways in, same data:
//  - OpenLDBWS: the classic SOAP/XML web service. Needs DARWIN_TOKEN.
//  - Rail Data Marketplace (raildata.org.uk): the same "GetDepBoardWithDetails"
//    as REST/JSON. Needs RDM_API_KEY (and RDM_DEPBOARD_URL from the product page).
// Both responses are normalised by normaliseBoard().

import { XMLParser } from 'fast-xml-parser';
import type { Board, CallingPoint, RailService, RailSource } from './types.ts';

const SOAP_ACTION_ARR = 'http://thalesgroup.com/RTTI/2015-05-14/ldb/GetArrBoardWithDetails';
const OPENLDBWS_URL = 'https://lite.realtime.nationalrail.co.uk/OpenLDBWS/ldb12.asmx';
const SOAP_ACTION = 'http://thalesgroup.com/RTTI/2015-05-14/ldb/GetDepBoardWithDetails';
const DEFAULT_RDM_URL =
  'https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120/GetDepBoardWithDetails';

const asArray = <T>(x: T | T[] | undefined | null): T[] => (x == null ? [] : Array.isArray(x) ? x : [x]);

const text = (x: unknown): string => {
  if (x == null) return '';
  if (typeof x === 'object' && '#text' in (x as object)) return String((x as { '#text': unknown })['#text']);
  return String(x);
};

const stripHtml = (s: string) => s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const truthy = (x: unknown) => x === true || x === 'true';

function normaliseCallingPoint(cp: any): CallingPoint {
  const cancelled = truthy(cp.isCancelled) || text(cp.et) === 'Cancelled';
  return {
    crs: text(cp.crs),
    name: text(cp.locationName),
    st: text(cp.st),
    et: text(cp.et) || text(cp.at),
    cancelled,
  };
}

function normaliseService(s: any): RailService {
  // SOAP: subsequentCallingPoints.callingPointList[].callingPoint[]
  // JSON: subsequentCallingPoints[].callingPoint[]
  const lists = asArray(s.subsequentCallingPoints?.callingPointList ?? s.subsequentCallingPoints);
  const callingPoints = lists.flatMap((l: any) => asArray(l?.callingPoint)).map(normaliseCallingPoint);
  const dest = asArray(s.destination?.location ?? s.destination)
    .map((d: any) => text(d.locationName))
    .join(' & ');
  const etd = text(s.etd);
  const cancelled = truthy(s.isCancelled) || etd === 'Cancelled';
  return {
    id: text(s.serviceID),
    std: text(s.std),
    etd,
    platform: text(s.platform) || undefined,
    operator: text(s.operator) || undefined,
    destination: dest,
    cancelled,
    reason: text(s.cancelReason) || text(s.delayReason) || undefined,
    callingPoints,
  };
}

/**
 * Arrival board -> departures-from-origin shape: std/etd are the times at
 * `fromCrs` (from previousCallingPoints) and the only calling point is `toCrs`.
 */
export function normaliseArrivalBoard(raw: any, fromCrs: string): Board {
  const services: RailService[] = [];
  for (const s of asArray(raw.trainServices?.service ?? raw.trainServices)) {
    const lists = asArray(s.previousCallingPoints?.callingPointList ?? s.previousCallingPoints);
    const prev = lists.flatMap((l: any) => asArray(l?.callingPoint)).find((cp: any) => text(cp.crs) === fromCrs);
    if (!prev) continue;
    const cancelled = truthy(s.isCancelled) || text(s.eta) === 'Cancelled';
    services.push({
      id: text(s.serviceID),
      std: text(prev.st),
      etd: text(prev.at) || text(prev.et),
      platform: text(s.platform) || undefined,
      operator: text(s.operator) || undefined,
      destination: asArray(s.destination?.location ?? s.destination).map((d: any) => text(d.locationName)).join(' & '),
      cancelled,
      reason: text(s.cancelReason) || text(s.delayReason) || undefined,
      callingPoints: [{ crs: text(raw.crs), name: text(raw.locationName), st: text(s.sta), et: text(s.eta) || text(s.ata), cancelled }],
    });
  }
  return { crs: fromCrs, stationName: text(raw.locationName), services, messages: normaliseBoard(raw).messages };
}

/** Takes the GetStationBoardResult object (SOAP, parsed) or the JSON body (RDM). */
export function normaliseBoard(raw: any): Board {
  const services = asArray(raw.trainServices?.service ?? raw.trainServices).map(normaliseService);
  const messages = asArray(raw.nrccMessages?.message ?? raw.nrccMessages)
    .map((m: any) => stripHtml(typeof m === 'object' && m && 'Value' in m ? String(m.Value) : text(m)))
    .filter(Boolean);
  return { crs: text(raw.crs), stationName: text(raw.locationName), services, messages };
}

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: true,
  parseTagValue: false, // keep "07:07", platform "1" etc. as strings
  isArray: (name) => ['service', 'callingPointList', 'callingPoint', 'message', 'location'].includes(name),
});

function soapResult(xml: string, responseName: string): any {
  const doc = parser.parse(xml);
  const body = doc?.Envelope?.Body;
  if (body?.Fault) throw new Error(`Darwin SOAP fault: ${text(body.Fault.faultstring ?? body.Fault.Reason?.Text)}`);
  const result = body?.[responseName]?.GetStationBoardResult;
  if (!result) throw new Error('Darwin: unexpected SOAP response');
  return result;
}

export function parseSoapBoard(xml: string): Board {
  return normaliseBoard(soapResult(xml, 'GetDepBoardWithDetailsResponse'));
}

export function parseSoapArrivalBoard(xml: string, fromCrs: string): Board {
  return normaliseArrivalBoard(soapResult(xml, 'GetArrBoardWithDetailsResponse'), fromCrs);
}

const clampOffset = (mins = 0) => Math.max(-119, Math.min(119, Math.round(mins)));

function soapEnvelope(
  token: string, crs: string, filterCrs: string, numRows: number,
  op: 'GetDepBoardWithDetails' | 'GetArrBoardWithDetails' = 'GetDepBoardWithDetails',
  timeOffset?: number,
): string {
  const filterType = op === 'GetDepBoardWithDetails' ? 'to' : 'from';
  // Arrivals: look back as well, to find a train that's already on its way.
  const offset = clampOffset(timeOffset ?? (op === 'GetDepBoardWithDetails' ? 0 : -60));
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"
  xmlns:typ="http://thalesgroup.com/RTTI/2013-11-28/Token/types"
  xmlns:ldb="http://thalesgroup.com/RTTI/2021-11-01/ldb/">
  <soap:Header><typ:AccessToken><typ:TokenValue>${token}</typ:TokenValue></typ:AccessToken></soap:Header>
  <soap:Body>
    <ldb:${op}Request>
      <ldb:numRows>${numRows}</ldb:numRows>
      <ldb:crs>${crs}</ldb:crs>
      <ldb:filterCrs>${filterCrs}</ldb:filterCrs>
      <ldb:filterType>${filterType}</ldb:filterType>
      <ldb:timeOffset>${offset}</ldb:timeOffset>
      <ldb:timeWindow>120</ldb:timeWindow>
    </ldb:${op}Request>
  </soap:Body>
</soap:Envelope>`;
}

export class OpenLdbwsSource implements RailSource {
  name = 'National Rail OpenLDBWS (XML)';
  private token: string;
  constructor(token: string) {
    this.token = token;
  }

  private async call(action: string, body: string): Promise<string> {
    const res = await fetch(OPENLDBWS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: action },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    const xml = await res.text();
    if (res.status === 401) throw new Error('Darwin: token rejected (401)');
    if (!res.ok && !xml.includes('Fault')) throw new Error(`Darwin: HTTP ${res.status}`);
    return xml;
  }

  async board(fromCrs: string, toCrs: string, timeOffset = 0): Promise<Board> {
    return parseSoapBoard(await this.call(SOAP_ACTION, soapEnvelope(this.token, fromCrs, toCrs, 10, 'GetDepBoardWithDetails', timeOffset)));
  }

  async arrivals(toCrs: string, fromCrs: string): Promise<Board> {
    const xml = await this.call(SOAP_ACTION_ARR, soapEnvelope(this.token, toCrs, fromCrs, 10, 'GetArrBoardWithDetails', -60));
    return parseSoapArrivalBoard(xml, fromCrs);
  }
}

export class RailDataMarketplaceSource implements RailSource {
  name = 'Rail Data Marketplace (JSON)';
  private key: string;
  private baseUrl: string;
  arrivals?: (toCrs: string, fromCrs: string) => Promise<Board>;
  /**
   * RDM sells departures and arrivals as separate products, each with its own
   * URL and key. Arrivals are optional (only used once you're on the train).
   */
  constructor(key: string, baseUrl = DEFAULT_RDM_URL, arrUrl?: string, arrKey?: string) {
    this.key = key;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    const cleanArrUrl = arrUrl?.replace(/\/$/, '');
    if (cleanArrUrl) {
      const keyToUse = arrKey ?? key;
      this.arrivals = async (toCrs: string, fromCrs: string): Promise<Board> => {
        const url = `${cleanArrUrl}/${toCrs}?numRows=10&filterCrs=${fromCrs}&filterType=from&timeOffset=-60&timeWindow=120`;
        const res = await fetch(url, { headers: { 'x-apikey': keyToUse }, signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`Rail Data Marketplace arrivals: HTTP ${res.status}`);
        return normaliseArrivalBoard(await res.json(), fromCrs);
      };
    }
  }

  async board(fromCrs: string, toCrs: string, timeOffset = 0): Promise<Board> {
    const offset = clampOffset(timeOffset);
    const url = `${this.baseUrl}/${fromCrs}?numRows=10&filterCrs=${toCrs}&filterType=to&timeOffset=${offset}&timeWindow=120`;
    const res = await fetch(url, { headers: { 'x-apikey': this.key }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`Rail Data Marketplace: HTTP ${res.status}`);
    return normaliseBoard(await res.json());
  }
}
