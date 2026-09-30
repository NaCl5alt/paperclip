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
  /**
   * Tiered mode only: keep every pre-deploy dump newer than this many days,
   * outside the day/week/month buckets. Defaults to 7. Older pre-deploy dumps
   * rejoin the normal weekly/monthly tiers (kept only if they are the newest
   * backup of their week/month), so the exemption cannot grow without bound.
   */
  predeployDays?: number;
  dailyDays: number;
  weeklyWeeks: number;
  monthlyMonths: number;
};

export type BackupPruneEntry = {
  name: string;
  mtimeMs: number;
  /** Byte size, when known. A 0-byte file is never a restore point. */
  sizeBytes?: number;
  /** A dump taken right before a deploy (`<prefix>-predeploy-*`). */
  predeploy?: boolean;
};

export type BackupPruneTier = "hourly" | "predeploy" | "daily" | "weekly" | "monthly" | "invalid" | "expired";

export type BackupPruneDecision = BackupPruneEntry & { keep: boolean; tier: BackupPruneTier };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const DEFAULT_PREDEPLOY_RETENTION_DAYS = 7;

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
 * - Pre-deploy tier (hourly tier set): keep ALL `predeploy` dumps from the last
 *   `predeployDays` days (default 7); they do not use up a daily bucket
 * - Invalid (hourly tier set): a 0-byte file outside the hourly window is
 *   deleted and never counts as a day/week/month restore point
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
  const tiered = hourlyCutoff !== undefined;
  const predeployDays =
    typeof retention.predeployDays === "number" && Number.isFinite(retention.predeployDays) && retention.predeployDays >= 0
      ? retention.predeployDays
      : DEFAULT_PREDEPLOY_RETENTION_DAYS;
  const predeployCutoff = nowMs - predeployDays * DAY_MS;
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

    // Tiered mode only; the legacy path is kept byte-for-byte identical.
    if (tiered && entry.predeploy && entry.mtimeMs >= predeployCutoff) {
      decisions.push({ ...entry, keep: true, tier: "predeploy" });
      continue;
    }
    // An empty file must not win a day/week/month bucket and displace a real
    // restore point. Inside the hourly window it is left alone above.
    if (tiered && entry.sizeBytes === 0) {
      decisions.push({ ...entry, keep: false, tier: "invalid" });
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
