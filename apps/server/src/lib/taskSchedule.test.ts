import { describe, expect, test } from "bun:test";
import { computeTaskNextRun, nextTaskRuns } from "./taskSchedule.ts";

const from = new Date("2026-01-01T00:00:00.000Z");

describe("task schedule next run", () => {
  test("once returns its time until completed", () => {
    const source = {
      scheduleKind: "once" as const,
      timezone: "UTC",
      onceAt: "2026-02-01T10:00:00.000Z",
      intervalMinutes: null,
      cron: null,
      enabled: true,
      completedAt: null,
    };
    expect(computeTaskNextRun(source, from)).toBe("2026-02-01T10:00:00.000Z");
    expect(computeTaskNextRun({ ...source, completedAt: "2026-01-01T00:00:00.000Z" }, from)).toBeNull();
    expect(computeTaskNextRun({ ...source, enabled: false }, from)).toBeNull();
  });

  test("interval adds minutes to the reference time", () => {
    const source = {
      scheduleKind: "interval" as const,
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: 15,
      cron: null,
      enabled: true,
      completedAt: null,
    };
    expect(computeTaskNextRun(source, from)).toBe("2026-01-01T00:15:00.000Z");
  });

  test("cron uses the five-field expression and timezone", () => {
    const source = {
      scheduleKind: "cron" as const,
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: null,
      cron: "30 9 * * *",
      enabled: true,
      completedAt: null,
    };
    expect(computeTaskNextRun(source, from)).toBe("2026-01-01T09:30:00.000Z");
    expect(computeTaskNextRun({ ...source, timezone: "America/New_York" }, new Date("2026-01-01T12:00:00.000Z")))
      .toBe("2026-01-01T14:30:00.000Z");
  });

  test("preview counts consecutive runs", () => {
    const cron = {
      scheduleKind: "cron" as const,
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: null,
      cron: "30 9 * * *",
      enabled: true,
      completedAt: null,
    };
    expect(nextTaskRuns(cron, from, 3)).toEqual([
      "2026-01-01T09:30:00.000Z",
      "2026-01-02T09:30:00.000Z",
      "2026-01-03T09:30:00.000Z",
    ]);

    const interval = {
      scheduleKind: "interval" as const,
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: 60,
      cron: null,
      enabled: true,
      completedAt: null,
    };
    expect(nextTaskRuns(interval, from, 3)).toEqual([
      "2026-01-01T01:00:00.000Z",
      "2026-01-01T02:00:00.000Z",
      "2026-01-01T03:00:00.000Z",
    ]);

    const once = {
      scheduleKind: "once" as const,
      timezone: "UTC",
      onceAt: "2026-01-05T00:00:00.000Z",
      intervalMinutes: null,
      cron: null,
      enabled: true,
      completedAt: null,
    };
    expect(nextTaskRuns(once, from, 3)).toEqual(["2026-01-05T00:00:00.000Z"]);
    expect(nextTaskRuns({ ...once, completedAt: "2026-01-01T00:00:00.000Z" }, from, 3)).toEqual([]);
  });
});
