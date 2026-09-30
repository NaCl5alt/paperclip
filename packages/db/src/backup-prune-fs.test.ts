import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneOldBackups } from "./backup-lib.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "paperclip-prune-fs-"));
  dirs.push(dir);
  return dir;
}

function touch(dir: string, name: string, mtimeMs: number) {
  const path = join(dir, name);
  writeFileSync(path, "x");
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pruneOldBackups (filesystem)", () => {
  function seed(dir: string, now: number) {
    // 5 days of hourly backups, plus files the pruner must never touch.
    for (let h = 1; h <= 5 * 24; h += 1) touch(dir, `paperclip-h${String(h).padStart(3, "0")}.sql.gz`, now - h * HOUR);
    touch(dir, "other-app-old.sql.gz", now - 30 * DAY);
    touch(dir, "paperclip-notes.txt", now - 30 * DAY);
    touch(dir, "paperclip-predeploy-x.sql.gz.err", now - 30 * DAY);
  }

  it("without hourlyHours keeps every backup inside the daily window (legacy)", () => {
    const dir = makeDir();
    const now = Date.now();
    seed(dir, now);
    expect(pruneOldBackups(dir, { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 }, "paperclip")).toBe(0);
    expect(readdirSync(dir).length).toBe(5 * 24 + 3);
  });

  it("with hourlyHours unlinks exactly the thinned daily-tier files and nothing else", () => {
    const dir = makeDir();
    const now = Date.now();
    seed(dir, now);
    const pruned = pruneOldBackups(dir, { hourlyHours: 48, dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 }, "paperclip");
    const left = readdirSync(dir);
    expect(pruned).toBeGreaterThan(0);
    expect(left.length).toBe(5 * 24 + 3 - pruned);
    // Hourly window survives intact.
    for (let h = 1; h < 48; h += 1) expect(left).toContain(`paperclip-h${String(h).padStart(3, "0")}.sql.gz`);
    // Files outside the prefix/extension filter are untouched.
    expect(left).toContain("other-app-old.sql.gz");
    expect(left).toContain("paperclip-notes.txt");
    expect(left).toContain("paperclip-predeploy-x.sql.gz.err");
    // h48..h120 (73 hourly files, 4-5 local days) thin to exactly one per local day.
    const olderKept = left.filter((n) => /^paperclip-h\d+\.sql\.gz$/.test(n) && Number(n.slice(11, 14)) >= 48);
    expect(olderKept.length).toBeGreaterThanOrEqual(4);
    expect(olderKept.length).toBeLessThanOrEqual(5);
    expect(pruned).toBe(73 - olderKept.length);
  });

  it("is a no-op on a missing directory", () => {
    expect(pruneOldBackups(join(tmpdir(), "paperclip-prune-missing-xyz"), { hourlyHours: 48, dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 }, "paperclip")).toBe(0);
  });

  it("keeps pre-deploy dumps for 7 days, deletes empty files, and skips entries that vanish or are not files", () => {
    const dir = makeDir();
    const now = Date.now();
    seed(dir, now);
    touch(dir, "paperclip-predeploy-abc-1.sql.gz", now - 3 * DAY - 30 * 60 * 1000);
    touch(dir, "paperclip-predeploy-abc-2.sql.gz", now - 8 * DAY);
    // Empty file placed as the NEWEST backup of a local day inside the daily
    // window, so without the size rule it would win that day's bucket.
    const d4 = new Date(now - 4 * DAY);
    const endOfDay4 = new Date(d4.getFullYear(), d4.getMonth(), d4.getDate(), 23, 59, 59).getTime();
    writeFileSync(join(dir, "paperclip-empty.sql.gz"), "");
    utimesSync(join(dir, "paperclip-empty.sql.gz"), endOfDay4 / 1000, endOfDay4 / 1000);
    symlinkSync(join(dir, "does-not-exist"), join(dir, "paperclip-dangling.sql.gz"));
    // Old enough to be pruned if it were treated as a backup file.
    mkdirSync(join(dir, "paperclip-dir.sql.gz"));
    utimesSync(join(dir, "paperclip-dir.sql.gz"), (now - 100 * DAY) / 1000, (now - 100 * DAY) / 1000);
    expect(() => pruneOldBackups(dir, { hourlyHours: 48, dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 }, "paperclip")).not.toThrow();
    const left = readdirSync(dir);
    expect(left).toContain("paperclip-predeploy-abc-1.sql.gz");
    expect(left).not.toContain("paperclip-empty.sql.gz");
    expect(left).toContain("paperclip-dangling.sql.gz");
    expect(left).toContain("paperclip-dir.sql.gz");
  });
});

