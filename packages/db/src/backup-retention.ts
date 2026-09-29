/**
 * Pure retention planner for database backups. `pruneOldBackups` in
 * backup-lib.ts applies the plan; keeping the decision here lets it be tested
 * and dry-run against a real backup directory without touching any file.
 */

export type BackupRetentionTiers = {
  /**
   * Keep every backup newer than this many hours. When unset (or not a
   * positive finite number) the planner keeps the legacy behaviour: every
   * backup inside `dailyDays` is kept.
   */
  hourlyHours?: number;
  dailyDays: number;
  weeklyWeeks: number;
  monthlyMonths: number;
};

export type BackupPruneEntry = { name: string; mtimeMs: number };

export type BackupPruneTier = "hourly" | "daily" | "weekly" | "monthly" | "expired";

export type BackupPruneDecision = BackupPruneEntry & { keep: boolean; tier: BackupPruneTier };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * ISO week key for grouping backups by calendar week (ISO 8601).
 */
export function isoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Calendar day in host-local time, matching the local timestamp in backup file names. */
export function localDayKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function monthlyRetentionCutoff(nowMs: number, monthlyMonths: number): number {
  const months = Math.max(1, monthlyMonths);
  const now = new Date(nowMs);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1);
}

export function normalizeHourlyHours(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Tiered backup retention:
 * - Hourly tier (optional): keep ALL backups from the last `hourlyHours` hours
 * - Daily tier: with the hourly tier set, keep the NEWEST backup per local
 *   calendar day for `dailyDays` days; without it, keep ALL backups from the
 *   last `dailyDays` days (legacy)
 * - Weekly tier: keep the NEWEST backup per calendar week for `weeklyWeeks` weeks
 * - Monthly tier: keep the NEWEST backup per calendar month for `monthlyMonths` months
 * - Everything else is deleted
 *
 * Returns one decision per entry, newest first.
 */
export function planBackupPrune(
  entries: readonly BackupPruneEntry[],
  retention: BackupRetentionTiers,
  nowMs: number,
): BackupPruneDecision[] {
  const hourlyHours = normalizeHourlyHours(retention.hourlyHours);
  const hourlyCutoff = hourlyHours === undefined ? undefined : nowMs - hourlyHours * HOUR_MS;
  const dailyCutoff = nowMs - Math.max(1, retention.dailyDays) * DAY_MS;
  const weeklyCutoff = nowMs - Math.max(1, retention.weeklyWeeks) * 7 * DAY_MS;
  const monthlyCutoff = monthlyRetentionCutoff(nowMs, retention.monthlyMonths);

  // Newest first so the first entry per day/week/month bucket is the one we keep.
  const sorted = [...entries].sort((a, b) => b.mtimeMs - a.mtimeMs);

  const keepDayBuckets = new Set<string>();
  const keepWeekBuckets = new Set<string>();
  const keepMonthBuckets = new Set<string>();
  const decisions: BackupPruneDecision[] = [];

  const bucket = (set: Set<string>, key: string): boolean => {
    if (set.has(key)) return false;
    set.add(key);
    return true;
  };

  for (const entry of sorted) {
    if (hourlyCutoff !== undefined && entry.mtimeMs >= hourlyCutoff) {
      decisions.push({ ...entry, keep: true, tier: "hourly" });
      continue;
    }

    const date = new Date(entry.mtimeMs);

    if (entry.mtimeMs >= dailyCutoff) {
      const keep = hourlyCutoff === undefined ? true : bucket(keepDayBuckets, localDayKey(date));
      decisions.push({ ...entry, keep, tier: "daily" });
      continue;
    }

    if (entry.mtimeMs >= weeklyCutoff) {
      decisions.push({ ...entry, keep: bucket(keepWeekBuckets, isoWeekKey(date)), tier: "weekly" });
      continue;
    }

    if (entry.mtimeMs >= monthlyCutoff) {
      decisions.push({ ...entry, keep: bucket(keepMonthBuckets, monthKey(date)), tier: "monthly" });
      continue;
    }

    decisions.push({ ...entry, keep: false, tier: "expired" });
  }

  return decisions;
}
