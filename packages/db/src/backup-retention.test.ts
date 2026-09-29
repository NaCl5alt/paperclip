import { describe, expect, it } from "vitest";
import {
  isoWeekKey,
  monthKey,
  monthlyRetentionCutoff,
  planBackupPrune,
  type BackupPruneEntry,
} from "./backup-retention.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const DEFAULTS = { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 };

// Local-time constructor so day buckets do not depend on the test host's TZ.
const at = (y: number, m: number, d: number, h: number, min = 20) => new Date(y, m - 1, d, h, min).getTime();

function hourlySeries(fromMs: number, toMs: number, stepMs = HOUR): BackupPruneEntry[] {
  const out: BackupPruneEntry[] = [];
  for (let t = fromMs; t <= toMs; t += stepMs) out.push({ name: `paperclip-${t}.sql.gz`, mtimeMs: t });
  return out;
}

const kept = (entries: BackupPruneEntry[], retention: Parameters<typeof planBackupPrune>[1], now: number) =>
  planBackupPrune(entries, retention, now).filter((d) => d.keep).map((d) => d.name).sort();

/** Verbatim copy of the pre-change pruner's decision logic (backup-lib.ts @ 23b844db4). */
function legacyKept(entries: BackupPruneEntry[], retention: typeof DEFAULTS, now: number): string[] {
  const dailyCutoff = now - Math.max(1, retention.dailyDays) * 24 * 60 * 60 * 1000;
  const weeklyCutoff = now - Math.max(1, retention.weeklyWeeks) * 7 * 24 * 60 * 60 * 1000;
  const monthlyCutoff = monthlyRetentionCutoff(now, retention.monthlyMonths);
  const sorted = [...entries].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const weeks = new Set<string>();
  const months = new Set<string>();
  const keep: string[] = [];
  for (const entry of sorted) {
    if (entry.mtimeMs >= dailyCutoff) {
      keep.push(entry.name);
      continue;
    }
    const date = new Date(entry.mtimeMs);
    if (entry.mtimeMs >= weeklyCutoff) {
      if (!weeks.has(isoWeekKey(date))) {
        weeks.add(isoWeekKey(date));
        keep.push(entry.name);
      }
      continue;
    }
    if (entry.mtimeMs >= monthlyCutoff) {
      if (!months.has(monthKey(date))) {
        months.add(monthKey(date));
        keep.push(entry.name);
      }
      continue;
    }
  }
  return keep.sort();
}

describe("planBackupPrune", () => {
  const now = at(2026, 9, 29, 16, 30);
  const series = hourlySeries(now - 40 * DAY, now - 10 * 60 * 1000);

  it("without hourlyHours matches the legacy pruner exactly", () => {
    for (const retention of [DEFAULTS, { dailyDays: 3, weeklyWeeks: 2, monthlyMonths: 2 }, { dailyDays: 14, weeklyWeeks: 1, monthlyMonths: 1 }]) {
      expect(kept(series, retention, now)).toEqual(legacyKept(series, retention, now));
    }
  });

  it("differentially matches the legacy pruner on irregular series", () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let round = 0; round < 50; round += 1) {
      const entries: BackupPruneEntry[] = [];
      for (let i = 0; i < 300; i += 1) {
        const t = now - Math.floor(rand() * 60 * DAY);
        entries.push({ name: `f-${round}-${i}`, mtimeMs: t });
      }
      expect(kept(entries, DEFAULTS, now)).toEqual(legacyKept(entries, DEFAULTS, now));
    }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined])(
    "treats hourlyHours=%s as unset (legacy)",
    (hourlyHours) => {
      expect(kept(series, { ...DEFAULTS, hourlyHours }, now)).toEqual(legacyKept(series, DEFAULTS, now));
    },
  );

  it("keeps every backup inside the hourly window", () => {
    const plan = planBackupPrune(series, { ...DEFAULTS, hourlyHours: 48 }, now);
    const inWindow = plan.filter((d) => d.mtimeMs >= now - 48 * HOUR);
    expect(inWindow.length).toBe(48);
    expect(inWindow.every((d) => d.keep && d.tier === "hourly")).toBe(true);
  });

  it("thins the rest of the daily window to the newest backup per local day", () => {
    const plan = planBackupPrune(series, { ...DEFAULTS, hourlyHours: 48 }, now);
    const daily = plan.filter((d) => d.tier === "daily" && d.keep);
    const days = daily.map((d) => {
      const date = new Date(d.mtimeMs);
      return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
    });
    expect(new Set(days).size).toBe(days.length);
    // Each kept daily entry is the newest of its day among the daily-tier entries.
    for (const d of daily) {
      const date = new Date(d.mtimeMs);
      const sameDay = plan.filter((x) => {
        const other = new Date(x.mtimeMs);
        return x.tier === "daily" && other.toDateString() === date.toDateString();
      });
      expect(Math.max(...sameDay.map((x) => x.mtimeMs))).toBe(d.mtimeMs);
    }
    // Hourly 48h ends 09-27 16:30 local; the daily window reaches back to 09-22 16:30.
    // Days 09-22 .. 09-27 each keep exactly one backup: 6 entries.
    expect(days).toEqual(["2026-9-27", "2026-9-26", "2026-9-25", "2026-9-24", "2026-9-23", "2026-9-22"]);
  });

  it("keeps the straddling day's newest pre-window backup in addition to its hourly ones", () => {
    const plan = planBackupPrune(series, { ...DEFAULTS, hourlyHours: 48 }, now);
    const straddle = plan.filter((d) => d.keep && new Date(d.mtimeMs).toDateString() === new Date(at(2026, 9, 27, 12)).toDateString());
    expect(straddle.filter((d) => d.tier === "hourly").length).toBe(8); // 16:20 .. 23:20
    expect(straddle.filter((d) => d.tier === "daily").map((d) => new Date(d.mtimeMs).getHours())).toEqual([15]);
  });

  it("leaves the weekly and monthly tiers unchanged by the hourly tier", () => {
    const withHourly = planBackupPrune(series, { ...DEFAULTS, hourlyHours: 48 }, now)
      .filter((d) => (d.tier === "weekly" || d.tier === "monthly") && d.keep)
      .map((d) => d.name);
    const legacy = planBackupPrune(series, DEFAULTS, now)
      .filter((d) => (d.tier === "weekly" || d.tier === "monthly") && d.keep)
      .map((d) => d.name);
    expect(withHourly).toEqual(legacy);
    expect(withHourly.length).toBeGreaterThan(0);
  });

  it("never marks the newest backup for deletion", () => {
    for (const hourlyHours of [undefined, 1, 48, 24 * 30]) {
      const plan = planBackupPrune(series, { ...DEFAULTS, hourlyHours }, now);
      expect(plan[0]!.mtimeMs).toBe(Math.max(...series.map((e) => e.mtimeMs)));
      expect(plan[0]!.keep).toBe(true);
    }
  });

  it("an hourly window wider than the daily window keeps everything the legacy daily tier kept", () => {
    const wide = kept(series, { ...DEFAULTS, hourlyHours: 24 * 30 }, now);
    for (const name of legacyKept(series, DEFAULTS, now)) {
      if (series.find((e) => e.name === name)!.mtimeMs >= now - 7 * DAY) expect(wide).toContain(name);
    }
  });

  it("returns exactly one decision per entry and does not mutate its input", () => {
    const input = [...series].reverse();
    const snapshot = input.map((e) => e.name);
    const plan = planBackupPrune(input, { ...DEFAULTS, hourlyHours: 48 }, now);
    expect(plan.length).toBe(input.length);
    expect(new Set(plan.map((d) => d.name)).size).toBe(input.length);
    expect(input.map((e) => e.name)).toEqual(snapshot);
  });
});
