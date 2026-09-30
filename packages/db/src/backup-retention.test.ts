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

describe("planBackupPrune — pre-deploy dumps and invalid files (tiered mode)", () => {
  const now = at(2026, 9, 30, 14, 40);
  const TIERED = { ...DEFAULTS, hourlyHours: 48 };
  const regular = hourlySeries(now - 40 * DAY, now - 10 * 60 * 1000).map((e) => ({ ...e, sizeBytes: 600 }));
  const pre = (name: string, mtimeMs: number, sizeBytes = 600): BackupPruneEntry => ({ name, mtimeMs, sizeBytes, predeploy: true });
  const decide = (entries: BackupPruneEntry[], retention: Parameters<typeof planBackupPrune>[1] = TIERED) =>
    new Map(planBackupPrune(entries, retention, now).map((d) => [d.name, d]));

  it("keeps a pre-deploy dump for 7 days even when it is not the newest of its day", () => {
    // 09-26 03:05 local: the regular 09-26 23:40 backup is that day's daily winner.
    const d = decide([...regular, pre("paperclip-predeploy-a.sql.gz", at(2026, 9, 26, 3, 5))]);
    expect(d.get("paperclip-predeploy-a.sql.gz")).toMatchObject({ keep: true, tier: "predeploy" });
  });

  it("does not take the day's bucket away from the regular daily restore point", () => {
    const withPre = decide([...regular, pre("paperclip-predeploy-a.sql.gz", at(2026, 9, 26, 23, 59))]);
    const without = decide(regular);
    const dailyKept = (m: Map<string, { keep: boolean; tier: string }>) =>
      [...m.entries()].filter(([, v]) => v.tier === "daily" && v.keep).map(([k]) => k).sort();
    expect(dailyKept(withPre)).toEqual(dailyKept(without));
    expect(withPre.get("paperclip-predeploy-a.sql.gz")).toMatchObject({ keep: true, tier: "predeploy" });
  });

  it("protects exactly [now - 7d, now]: inclusive at the boundary, not 1 ms past it", () => {
    const d = decide([
      ...regular,
      pre("paperclip-predeploy-edge.sql.gz", now - 7 * DAY),
      pre("paperclip-predeploy-past.sql.gz", now - 7 * DAY - 1),
    ]);
    expect(d.get("paperclip-predeploy-edge.sql.gz")).toMatchObject({ keep: true, tier: "predeploy" });
    expect(d.get("paperclip-predeploy-past.sql.gz")!.tier).not.toBe("predeploy");
  });

  it("after 7 days rejoins the weekly/monthly tiers: kept only as the newest of its week", () => {
    // 10 days old; the regular hourly series has newer backups in the same ISO week.
    const d = decide([...regular, pre("paperclip-predeploy-old.sql.gz", at(2026, 9, 20, 1, 0))]);
    expect(d.get("paperclip-predeploy-old.sql.gz")).toMatchObject({ keep: false, tier: "weekly" });
    // Alone in its week it becomes that week's restore point.
    const lonely = decide([pre("paperclip-predeploy-old.sql.gz", at(2026, 9, 20, 1, 0))]);
    expect(lonely.get("paperclip-predeploy-old.sql.gz")).toMatchObject({ keep: true, tier: "weekly" });
  });

  it("is bounded: many deploys keep at most 7 days of dumps plus one per week/month", () => {
    const deploys: BackupPruneEntry[] = [];
    for (let i = 0; i < 60; i += 1) deploys.push(pre(`paperclip-predeploy-${i}.sql.gz`, now - i * 12 * HOUR - 30 * 60 * 1000));
    const plan = planBackupPrune([...regular, ...deploys], TIERED, now);
    const keptPre = plan.filter((x) => x.predeploy && x.keep);
    const within7d = deploys.filter((x) => x.mtimeMs >= now - 7 * DAY).length;
    expect(keptPre.filter((x) => x.tier === "predeploy" || x.tier === "hourly").length).toBe(within7d);
    expect(keptPre.filter((x) => x.tier === "weekly" || x.tier === "monthly").length).toBeLessThanOrEqual(4 + 1);
    expect(plan.filter((x) => x.predeploy && !x.keep).length).toBeGreaterThan(0);
  });

  it("inside the hourly window a pre-deploy dump is simply hourly", () => {
    const d = decide([...regular, pre("paperclip-predeploy-new.sql.gz", now - 3 * HOUR)]);
    expect(d.get("paperclip-predeploy-new.sql.gz")).toMatchObject({ keep: true, tier: "hourly" });
  });

  it("predeployDays=0 turns the exemption off; invalid values fall back to 7", () => {
    const entry = pre("paperclip-predeploy-a.sql.gz", at(2026, 9, 26, 3, 5));
    expect(decide([...regular, entry], { ...TIERED, predeployDays: 0 }).get(entry.name)).toMatchObject({ keep: false, tier: "daily" });
    for (const predeployDays of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(decide([...regular, entry], { ...TIERED, predeployDays }).get(entry.name)).toMatchObject({ keep: true, tier: "predeploy" });
    }
  });

  it("a 0-byte file never wins a daily or weekly bucket", () => {
    // Newest file of 09-26 (daily window) and newest of the 09-14 week (weekly) are empty.
    const emptyDaily = { name: "paperclip-empty-daily.sql.gz", mtimeMs: at(2026, 9, 26, 23, 59), sizeBytes: 0 };
    const emptyWeekly = { name: "paperclip-empty-weekly.sql.gz", mtimeMs: at(2026, 9, 20, 23, 59), sizeBytes: 0 };
    const d = decide([...regular, emptyDaily, emptyWeekly]);
    expect(d.get(emptyDaily.name)).toMatchObject({ keep: false, tier: "invalid" });
    expect(d.get(emptyWeekly.name)).toMatchObject({ keep: false, tier: "invalid" });
    // The real backups still hold those buckets.
    const base = decide(regular);
    const kept = (m: Map<string, { keep: boolean }>) => [...m.entries()].filter(([, v]) => v.keep).map(([k]) => k).sort();
    expect(kept(d)).toEqual(kept(base));
  });

  it("a 0-byte file inside the hourly window is left alone; unknown size counts as valid", () => {
    const d = decide([
      ...regular,
      { name: "paperclip-empty-new.sql.gz", mtimeMs: now - HOUR, sizeBytes: 0 },
      { name: "paperclip-unknown.sql.gz", mtimeMs: at(2026, 9, 26, 23, 59) },
    ]);
    expect(d.get("paperclip-empty-new.sql.gz")).toMatchObject({ keep: true, tier: "hourly" });
    expect(d.get("paperclip-unknown.sql.gz")).toMatchObject({ keep: true, tier: "daily" });
  });

  it("an empty pre-deploy dump inside 7 days is still kept (never delete a deploy's evidence early)", () => {
    const d = decide([...regular, pre("paperclip-predeploy-empty.sql.gz", at(2026, 9, 26, 3, 5), 0)]);
    expect(d.get("paperclip-predeploy-empty.sql.gz")).toMatchObject({ keep: true, tier: "predeploy" });
  });

  it("legacy mode ignores the pre-deploy flag and sizes entirely", () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let round = 0; round < 30; round += 1) {
      const entries: BackupPruneEntry[] = [];
      for (let i = 0; i < 200; i += 1) {
        entries.push({ name: `f-${round}-${i}`, mtimeMs: now - Math.floor(rand() * 60 * DAY), sizeBytes: rand() < 0.2 ? 0 : 600, predeploy: rand() < 0.2 });
      }
      for (const retention of [DEFAULTS, { dailyDays: 3, weeklyWeeks: 4, monthlyMonths: 1 }]) {
        expect(kept(entries, retention, now)).toEqual(legacyKept(entries, retention, now));
      }
    }
  });
});

