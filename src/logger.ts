// Records Jubilee trains actually passing your platforms, so the app knows how
// many really went through in the 10 minutes before you arrive, and what's normal.
//
// TfL only publishes predictions, so we poll every 30 s and follow each train
// (by vehicle id). When a train that was due within a minute drops off the
// board, it has been and gone: we log it at its last predicted time.

import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { PassHistory, TflSource } from './types.ts';
import { londonMinutes } from './time.ts';

export interface LogTarget {
  stop: string;
  line: string;
  platform: string; // platformName prefix, e.g. "Eastbound"
}

interface Pass {
  t: number; // epoch ms
  stop: string;
  line: string;
  platform: string;
}

const POLL_MS = 30_000;
const HISTORY_DAYS = 28;
const DUE_SOON_MINS = 1.5; // "was about to arrive" when it vanished

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
const weekdayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short' });
const londonDate = (t: number) => dayFmt.format(new Date(t)); // "2026-11-30"
const isWeekday = (t: number) => !['Sat', 'Sun'].includes(weekdayFmt.format(new Date(t)));

export class JubileeLogger implements PassHistory {
  private tfl: TflSource;
  private targets: LogTarget[];
  private dataDir?: string;
  private passesLog: Pass[] = [];
  /** Trains currently on the board: key -> last predicted arrival (epoch ms). */
  private tracking = new Map<string, { due: number; target: LogTarget }>();
  /** Since when today we've been watching without a gap. */
  private watchingSince: number | null = null;
  private lastTick = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(tfl: TflSource, targets: LogTarget[], dataDir?: string) {
    this.tfl = tfl;
    this.targets = targets;
    this.dataDir = dataDir;
  }

  async start() {
    await this.load();
    await this.tick();
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    this.timer.unref?.();
    console.log(`  logger: watching ${this.targets.length} platforms${this.dataDir ? `, saving to ${this.dataDir}` : ' (memory only)'}`);
  }

  stop() {
    clearInterval(this.timer);
  }

  async tick(nowMs = Date.now()) {
    const stops = [...new Set(this.targets.map((t) => t.stop))];
    const seen = new Set<string>();
    let ok = true;
    for (const stop of stops) {
      try {
        const arrivals = await this.tfl.arrivals(stop);
        const nowMin = londonMinutes(new Date(nowMs));
        for (const target of this.targets.filter((t) => t.stop === stop)) {
          for (const a of arrivals) {
            if (a.lineId !== target.line || !a.platformName.startsWith(target.platform) || !a.vehicleId) continue;
            const key = `${stop}|${target.platform}|${a.vehicleId}`;
            seen.add(key);
            this.tracking.set(key, { due: nowMs + (a.expected - nowMin) * 60_000, target });
          }
        }
      } catch {
        ok = false; // keep what we're tracking; try again next time
      }
    }
    if (!ok) return;

    // Trains that were about to arrive and have dropped off the board have passed.
    const fresh: Pass[] = [];
    for (const [key, { due, target }] of this.tracking) {
      if (seen.has(key)) continue;
      this.tracking.delete(key);
      if (due - nowMs <= DUE_SOON_MINS * 60_000) {
        fresh.push({ t: Math.min(due, nowMs), stop: target.stop, line: target.line, platform: target.platform });
      }
    }
    this.record(fresh);

    // Track how long we've watched without a gap (a gap means missed trains).
    const today = londonDate(nowMs);
    if (this.watchingSince == null || nowMs - this.lastTick > 3 * POLL_MS || londonDate(this.watchingSince) !== today) {
      this.watchingSince = nowMs;
    }
    this.lastTick = nowMs;
  }

  private record(passes: Pass[]) {
    if (!passes.length) return;
    this.passesLog.push(...passes);
    const cutoff = Date.now() - HISTORY_DAYS * 86_400_000;
    if (this.passesLog[0]?.t < cutoff) this.passesLog = this.passesLog.filter((p) => p.t >= cutoff);
    if (this.dataDir) {
      const lines = passes.map((p) => JSON.stringify(p)).join('\n') + '\n';
      void appendFile(join(this.dataDir, `passes-${londonDate(passes[0].t)}.jsonl`), lines).catch((e) =>
        console.error('logger: could not save', e),
      );
    }
  }

  private async load() {
    if (!this.dataDir) return;
    await mkdir(this.dataDir, { recursive: true });
    const cutoff = Date.now() - HISTORY_DAYS * 86_400_000;
    const files = (await readdir(this.dataDir)).filter((f) => /^passes-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
    for (const f of files) {
      const text = await readFile(join(this.dataDir, f), 'utf8').catch(() => '');
      for (const line of text.split('\n')) {
        if (!line) continue;
        try {
          const p = JSON.parse(line) as Pass;
          if (p.t >= cutoff) this.passesLog.push(p);
        } catch {
          /* skip a half-written line */
        }
      }
    }
    this.passesLog.sort((a, b) => a.t - b.t);
  }

  private matches(p: Pass, stop: string, line: string, platform: string) {
    return p.stop === stop && p.line === line && p.platform === platform;
  }

  passes(stop: string, line: string, platform: string, from: number, to: number): number[] | null {
    const now = Date.now();
    if (this.watchingSince == null || now - this.lastTick > 3 * POLL_MS) return null;
    if (londonMinutes(new Date(this.watchingSince)) > from + 0.5) return null; // weren't watching yet
    const today = londonDate(now);
    return this.passesLog
      .filter((p) => this.matches(p, stop, line, platform) && londonDate(p.t) === today)
      .map((p) => londonMinutes(new Date(p.t)))
      .filter((m) => m >= from && m < to);
  }

  typical(stop: string, line: string, platform: string, at: number, windowMins: number): number | null {
    const today = londonDate(Date.now());
    const byDay = new Map<string, number>();
    for (const p of this.passesLog) {
      if (!this.matches(p, stop, line, platform) || !isWeekday(p.t)) continue;
      const day = londonDate(p.t);
      if (day === today) continue;
      if (!byDay.has(day)) byDay.set(day, 0);
      const m = londonMinutes(new Date(p.t));
      if (m >= at - windowMins && m < at) byDay.set(day, byDay.get(day)! + 1);
    }
    // Only days where we saw some trains that day count (avoids days the logger was off).
    const days = [...byDay.values()];
    if (days.length < 3) return null;
    return Math.round((days.reduce((a, b) => a + b, 0) / days.length) * 10) / 10;
  }

  stats() {
    return {
      watchingSince: this.watchingSince ? new Date(this.watchingSince).toISOString() : null,
      tracking: this.tracking.size,
      passesStored: this.passesLog.length,
      days: new Set(this.passesLog.map((p) => londonDate(p.t))).size,
    };
  }
}

/** Fake history for demo mode: trains at the same rhythm as the mock arrivals. */
export class MockHistory implements PassHistory {
  private now: number;
  private gaps: number[];
  constructor(now: number, gaps: number[]) {
    this.now = now;
    this.gaps = gaps;
  }
  passes(_stop: string, _line: string, _platform: string, from: number, to: number): number[] {
    const out: number[] = [];
    let t = this.now - 0.8;
    for (let i = 0; t >= from - 1; i++) {
      if (t >= from && t < to) out.push(t);
      t -= this.gaps[i % this.gaps.length];
    }
    return out.reverse();
  }
  typical(): number {
    return 4.5;
  }
}
