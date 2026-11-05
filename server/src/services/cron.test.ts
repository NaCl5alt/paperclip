import { describe, expect, it } from "vitest";
import { isDateFixedCron } from "./cron.js";

describe("isDateFixedCron", () => {
  it("treats a single day + single month (unrestricted DOW) as date-fixed", () => {
    // The canonical one-shot example from the spec: 09:00 on October 10th.
    expect(isDateFixedCron("0 9 10 10 *")).toBe(true);
  });

  it("treats January 1st and leap-day as date-fixed", () => {
    expect(isDateFixedCron("0 9 1 1 *")).toBe(true);
    expect(isDateFixedCron("0 9 29 2 *")).toBe(true);
  });

  it("stays date-fixed when only the time of day repeats", () => {
    // Multiple hours/minutes on the same calendar date is still one date.
    expect(isDateFixedCron("0 9,17 10 10 *")).toBe(true);
    expect(isDateFixedCron("*/5 9 10 10 *")).toBe(true);
    expect(isDateFixedCron("0 * 10 10 *")).toBe(true);
  });

  it("treats a fully-enumerated DOW range as unrestricted", () => {
    // `0-6` == every weekday == `*`.
    expect(isDateFixedCron("0 9 10 10 0-6")).toBe(true);
  });

  it("does NOT fold a monthly cron", () => {
    // `0 9 1 * *` fires on the 1st of every month.
    expect(isDateFixedCron("0 9 1 * *")).toBe(false);
  });

  it("does NOT fold a multi-month (quarterly) cron", () => {
    // `0 9 15 2,5,8,11 *` fires quarterly.
    expect(isDateFixedCron("0 9 15 2,5,8,11 *")).toBe(false);
  });

  it("does NOT fold when every day of a single month matches", () => {
    // `0 9 * 10 *` fires every day in October.
    expect(isDateFixedCron("0 9 * 10 *")).toBe(false);
  });

  it("does NOT fold when the month spans a range or all months", () => {
    expect(isDateFixedCron("0 9 10 1-12 *")).toBe(false);
    expect(isDateFixedCron("0 9 10 * *")).toBe(false);
  });

  it("does NOT fold when the day-of-month is a list or range", () => {
    expect(isDateFixedCron("0 9 10,20 10 *")).toBe(false);
    expect(isDateFixedCron("0 9 10-12 10 *")).toBe(false);
  });

  it("does NOT fold when the month is a list of two", () => {
    expect(isDateFixedCron("0 9 10 10,11 *")).toBe(false);
  });

  it("does NOT fold a day+month pinned cron that also restricts weekday", () => {
    // "Oct 10th only when it is a Monday" does not fire every year, so it is not
    // a reliable one-shot and must stay active.
    expect(isDateFixedCron("0 9 10 10 1")).toBe(false);
    expect(isDateFixedCron("0 9 10 10 1-5")).toBe(false);
  });

  it("returns false for invalid or non-5-field expressions", () => {
    expect(isDateFixedCron("")).toBe(false);
    expect(isDateFixedCron("not a cron")).toBe(false);
    expect(isDateFixedCron("0 9 10 10")).toBe(false);
    expect(isDateFixedCron("0 9 10 13 *")).toBe(false); // month 13 out of range
    expect(isDateFixedCron("0 9 32 10 *")).toBe(false); // day 32 out of range
  });
});
