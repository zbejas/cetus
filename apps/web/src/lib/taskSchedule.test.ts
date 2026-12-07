import { describe, expect, test } from "bun:test";
import {
  emptyScheduleDraft,
  formatTaskDate,
  instantToWallTime,
  scheduleDraftError,
  scheduleDraftFrom,
  scheduleFromDraft,
  scheduleText,
  wallTimeToInstant,
} from "./taskSchedule";

describe("task schedule presets", () => {
  test("infers daily, weekly, monthly, interval, once, and custom schedules", () => {
    expect(scheduleDraftFrom({
      kind: "cron",
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: null,
      cron: "0 4 * * *",
    })).toMatchObject({ preset: "daily", time: "04:00" });

    expect(scheduleDraftFrom({
      kind: "cron",
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: null,
      cron: "0 8 * * 1,2,3,4,5",
    })).toMatchObject({ preset: "weekly", time: "08:00", weekdays: [1, 2, 3, 4, 5] });

    expect(scheduleDraftFrom({
      kind: "cron",
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: null,
      cron: "30 6 1 * *",
    })).toMatchObject({ preset: "monthly", time: "06:30", monthDay: 1 });

    expect(scheduleDraftFrom({
      kind: "interval",
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: 4320,
      cron: null,
    })).toMatchObject({ preset: "every", intervalValue: 3, intervalUnit: "days" });

    const once = scheduleDraftFrom({
      kind: "once",
      timezone: "UTC",
      onceAt: "2030-01-02T03:04:00.000Z",
      intervalMinutes: null,
      cron: null,
    });
    expect(once.preset).toBe("once");
    expect(once.onceAt).not.toBe("");

    expect(scheduleDraftFrom({
      kind: "cron",
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: null,
      cron: "*/15 * * * *",
    })).toMatchObject({ preset: "custom", cron: "*/15 * * * *" });
  });

  test("builds stable cron and interval schedules", () => {
    expect(scheduleFromDraft({ ...emptyScheduleDraft(), preset: "daily", time: "04:00" }, "UTC"))
      .toMatchObject({ kind: "cron", cron: "0 4 * * *", timezone: "UTC" });

    expect(scheduleFromDraft({
      ...emptyScheduleDraft(),
      preset: "weekly",
      time: "08:00",
      weekdays: [1, 2, 3, 4, 5],
    }, "Europe/Ljubljana")).toMatchObject({ kind: "cron", cron: "0 8 * * 1,2,3,4,5" });

    expect(scheduleFromDraft({
      ...emptyScheduleDraft(),
      preset: "monthly",
      time: "23:15",
      monthDay: 15,
    }, "UTC")).toMatchObject({ kind: "cron", cron: "15 23 15 * *" });

    expect(scheduleFromDraft({
      ...emptyScheduleDraft(),
      preset: "every",
      intervalValue: 90,
      intervalUnit: "minutes",
    }, "UTC")).toMatchObject({ kind: "interval", intervalMinutes: 90 });
  });

  test("rejects invalid schedules", () => {
    expect(scheduleDraftError({ ...emptyScheduleDraft(), preset: "custom", cron: "0 4 * *" }, "UTC"))
      .toContain("five fields");
    expect(scheduleDraftError(emptyScheduleDraft(), "Not/AZone")).toContain("IANA timezone");
    expect(scheduleDraftError({ ...emptyScheduleDraft(), preset: "weekly", weekdays: [] }, "UTC"))
      .toContain("weekday");
    expect(scheduleDraftError({ ...emptyScheduleDraft(), preset: "monthly", monthDay: 32 }, "UTC"))
      .toContain("between 1 and 31");
  });

  test("labels schedules in their configured timezone", () => {
    expect(scheduleText({
      kind: "cron",
      timezone: "Europe/Ljubljana",
      onceAt: null,
      intervalMinutes: null,
      cron: "0 8 * * 1,2,3,4,5",
    })).toBe("Weekly Mon-Fri 08:00 · Europe/Ljubljana");

    expect(scheduleText({
      kind: "interval",
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: 360,
      cron: null,
    })).toBe("Every 6 hours");
  });

  test("resolves once wall times in the task timezone, including DST", () => {
    expect(wallTimeToInstant("2030-01-02T04:00", "UTC")).toBe("2030-01-02T04:00:00.000Z");
    expect(wallTimeToInstant("2030-01-02T04:00", "Europe/Ljubljana")).toBe("2030-01-02T03:00:00.000Z");
    expect(wallTimeToInstant("2030-07-01T04:00", "Europe/Ljubljana")).toBe("2030-07-01T02:00:00.000Z");

    expect(instantToWallTime("2030-01-02T03:00:00.000Z", "Europe/Ljubljana")).toBe("2030-01-02T04:00");
    expect(instantToWallTime("2030-07-01T02:00:00.000Z", "Europe/Ljubljana")).toBe("2030-07-01T04:00");
    expect(instantToWallTime("2030-01-02T04:00:00.000Z", "UTC")).toBe("2030-01-02T04:00");
  });

  test("rejects wall times that do not exist in the task timezone", () => {
    expect(wallTimeToInstant("2030-03-31T02:30", "Europe/Ljubljana")).toBeNull();
    expect(scheduleDraftError({
      ...emptyScheduleDraft(),
      preset: "once",
      onceAt: "2030-03-31T02:30",
    }, "Europe/Ljubljana")).toContain("valid date and time");
  });

  test("round-trips a once draft through the task timezone", () => {
    const draft = scheduleDraftFrom({
      kind: "once",
      timezone: "Europe/Ljubljana",
      onceAt: "2030-01-02T03:00:00.000Z",
      intervalMinutes: null,
      cron: null,
    });

    expect(draft.onceAt).toBe("2030-01-02T04:00");
    expect(scheduleFromDraft(draft, "Europe/Ljubljana")).toMatchObject({
      kind: "once",
      timezone: "Europe/Ljubljana",
      onceAt: "2030-01-02T03:00:00.000Z",
    });

    const utcDraft = { ...draft, onceAt: "2030-01-02T04:00" };
    expect(scheduleFromDraft(utcDraft, "UTC")).toMatchObject({
      kind: "once",
      onceAt: "2030-01-02T04:00:00.000Z",
    });
  });

  test("caps intervals at 30 days", () => {
    expect(scheduleDraftError({
      ...emptyScheduleDraft(),
      preset: "every",
      intervalValue: 30,
      intervalUnit: "days",
    }, "UTC")).toBeNull();
    expect(scheduleDraftError({
      ...emptyScheduleDraft(),
      preset: "every",
      intervalValue: 31,
      intervalUnit: "days",
    }, "UTC")).toContain("30 days");
    expect(scheduleFromDraft({
      ...emptyScheduleDraft(),
      preset: "every",
      intervalValue: 43_201,
      intervalUnit: "minutes",
    }, "UTC")).toBeNull();
  });

  test("preserves an ambiguous fall-back instant when the wall time is unchanged", () => {
    for (const [timezone, instant] of [
      ["America/New_York", "2030-11-03T06:30:00.000Z"],
      ["Europe/Dublin", "2030-10-27T00:30:00.000Z"],
    ] as const) {
      const draft = scheduleDraftFrom({
        kind: "once",
        timezone,
        onceAt: instant,
        intervalMinutes: null,
        cron: null,
      });
      expect(scheduleFromDraft(draft, timezone)).toMatchObject({ kind: "once", onceAt: instant });
    }
  });

  test("can suffix a task date with its timezone", () => {
    const formatted = formatTaskDate("2030-01-02T04:00:00.000Z", "UTC", true);
    expect(formatted).toContain("04:00");
    expect(formatted.endsWith(" · UTC")).toBe(true);
  });
});
