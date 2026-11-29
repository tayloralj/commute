// TfL Unified API. Works anonymously at a low rate limit; set TFL_APP_KEY for more.

import type { LineStatus, TflSource, TubeArrival } from './types.ts';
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
