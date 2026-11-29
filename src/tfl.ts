// TfL Unified API. Works anonymously at a low rate limit; set TFL_APP_KEY for more.

import type { LineStatus, StationBusyness, StationDisruption, TflSource, TubeArrival } from './types.ts';
import { londonMinutes } from './time.ts';

const BASE = 'https://api.tfl.gov.uk';

export class TflLiveSource implements TflSource {
  name = 'TfL Unified API';
  private appKey?: string;
  constructor(appKey?: string) {
    this.appKey = appKey;
  }

  private async get(path: string): Promise<any> {
    const url = new URL(BASE + path);
    if (this.appKey) url.searchParams.set('app_key', this.appKey);
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`TfL ${path}: HTTP ${res.status}`);
    return res.json();
  }

  async arrivals(stopId: string): Promise<TubeArrival[]> {
    const data: any[] = await this.get(`/StopPoint/${encodeURIComponent(stopId)}/Arrivals`);
    return data.map((a) => ({
      lineId: a.lineId,
      platformName: a.platformName ?? '',
      destination: a.destinationName ?? a.towards ?? '',
      expected: londonMinutes(new Date(a.expectedArrival)),
      vehicleId: a.vehicleId ? `${a.vehicleId}` : undefined,
    }));
  }

  async crowding(stopId: string): Promise<StationBusyness> {
    const id = encodeURIComponent(stopId);
    const day = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short' }).format(new Date());
    const [live, typical] = await Promise.all([this.get(`/crowding/${id}/Live`), this.get(`/crowding/${id}/${day}`)]);
    const now = londonMinutes();
    const band = (typical?.timeBands ?? []).find((b: any) => {
      const [from, to] = String(b.timeBand).split('-');
      const f = hm(from);
      const t = hm(to) || 24 * 60;
      return f != null && now >= f && now < t;
    });
    return {
      live: live?.dataAvailable ? Number(live.percentageOfBaseline) : null,
      typical: band ? Number(band.percentageOfBaseLine) : null,
    };
  }

  async disruptions(stopIds: string[]): Promise<StationDisruption[]> {
    const data: any[] = await this.get(`/StopPoint/${stopIds.map(encodeURIComponent).join(',')}/Disruption`);
    return data.map((d) => ({
      stop: d.stationAtcoCode || d.atcoCode || '',
      name: d.commonName ?? '',
      type: d.type ?? '',
      description: d.description ?? '',
    }));
  }

  async lineStatus(lineIds: string[]): Promise<LineStatus[]> {
    const data: any[] = await this.get(`/Line/${lineIds.map(encodeURIComponent).join(',')}/Status`);
    return data.map((line) => {
      // A line can have several statuses (e.g. "Part Closure" + "Minor Delays"); report the worst.
      const statuses: any[] = line.lineStatuses ?? [];
      const worst = statuses.reduce<any>(
        (w, s) => (w == null || severityRank(s.statusSeverity) < severityRank(w.statusSeverity) ? s : w),
        null,
      );
      return {
        id: line.id,
        name: line.name,
        severity: worst?.statusSeverity ?? 10,
        description: statuses.map((s) => s.statusSeverityDescription).join(', ') || 'Good Service',
        reason: statuses.map((s) => s.reason).filter(Boolean).join(' ') || undefined,
      };
    });
  }
}

const hm = (s: string | undefined) => {
  const m = /^(\d{2}):(\d{2})$/.exec(s ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/**
 * Does this disruption close the station (or part of it)? Lift and escalator
 * outages don't stop you travelling, so they're ignored.
 */
export function closureLevel(d: StationDisruption): 'bad' | 'warn' | null {
  const text = `${d.type} ${d.description}`;
  if (/lift|escalator|toilet|step.free/i.test(text)) return null;
  // Only the whole station counts as closed; an entrance or exit closing is a warning.
  if (/\bstation (is |has |will be )?(now )?(been )?closed\b|no service/i.test(text)) return 'bad';
  if (/closed|closure|restrict|queue/i.test(text)) return 'warn';
  return null;
}

// TfL severities: 10 Good Service, 18 No Issues, 19 Information,
// 9 Minor Delays, 7 Reduced Service, 6 Severe Delays, 5 Part Closure,
// 4 Planned Closure, 3 Part Suspended, 2 Suspended, 1 Closed, 20 Service Closed,
// 16 Not Running, 11 Part Closed, 14 Change of frequency, 15 Diverted, 17 Issues Reported.
const BAD = new Set([1, 2, 4, 6, 16, 20]);
const OK = new Set([10, 18, 19]);

export function severityLevel(sev: number): 'ok' | 'warn' | 'bad' {
  if (OK.has(sev)) return 'ok';
  if (BAD.has(sev)) return 'bad';
  return 'warn';
}

/** Lower = worse; used to pick the worst of several statuses. */
function severityRank(sev: number): number {
  const lvl = severityLevel(sev);
  return lvl === 'bad' ? 0 : lvl === 'warn' ? 1 : 2;
}
