import { describe, expect, test } from "bun:test";
import { taskSummaryFromRow, validateTaskInput, type TaskStackRef } from "./taskConfig.ts";

const stacks = new Map<string, TaskStackRef>([
  ["stack-a", { id: "stack-a", hostId: "host-local", name: "arrs", projectName: "arrs" }],
  ["stack-b", { id: "stack-b", hostId: "host-worker", name: "media", projectName: "media" }],
  ["cetus-worker", { id: "cetus-worker", hostId: "host-worker", name: "cetus-worker", projectName: "cetus-worker" }],
]);

const lookupStack = (id: string) => stacks.get(id) ?? null;

function cronTask(overrides: Record<string, unknown> = {}) {
  return {
    name: "Nightly update",
    description: "",
    action: "update",
    enabled: true,
    targetMode: "selected",
    targets: [{ stackId: "stack-a", services: [], excludeServices: [] }],
    excludeStackIds: [],
    schedule: { kind: "cron", timezone: "UTC", onceAt: null, intervalMinutes: null, cron: "0 4 * * *" },
    updateOptions: undefined,
    ...overrides,
  };
}

describe("task config validation", () => {
  test("task summaries survive malformed stored dates", () => {
    const invalid = new Date("not-a-date");
    const row = {
      id: "task-malformed",
      name: "Malformed",
      description: "",
      action: "update",
      enabled: true,
      targetMode: "all",
      excludeStackIds: "[]",
      scheduleKind: "once",
      timezone: "UTC",
      onceAt: invalid,
      intervalMinutes: null,
      cron: null,
      updateOptions: "{}",
      nextRunAt: invalid,
      lastRunAt: invalid,
      lastStatus: "success",
      completedAt: invalid,
      createdBy: "test",
      createdAt: invalid,
      updatedAt: invalid,
    } as unknown as Parameters<typeof taskSummaryFromRow>[0];

    const summary = taskSummaryFromRow(row, [{ displayName: "Docs" }]);
    expect(summary.nextRunAt).toBeNull();
    expect(summary.lastRunAt).toBeNull();
    expect(summary.completedAt).toBeNull();
    expect(summary.schedule.onceAt).toBeNull();
    expect(summary.createdAt).toBe("1970-01-01T00:00:00.000Z");
    expect(summary.updatedAt).toBe("1970-01-01T00:00:00.000Z");
  });

  test("normalizes names, descriptions, services, exclusions, and update options", () => {
    const task = validateTaskInput(cronTask({
      name: "  Nightly update  ",
      description: "  keep it short  ",
      targets: [{
        stackId: "stack-a",
        services: [" web ", "web", "db", ""],
        excludeServices: ["gluetun", " gluetun "],
      }],
      updateOptions: {
        onlyWhenUpdateAvailable: false,
        healthCheck: false,
        rollback: false,
        healthGraceSeconds: 30,
        respectUpdateLabels: false,
        excludeServices: ["db", " db ", " "],
      },
    }), { lookupStack });

    expect(task.name).toBe("Nightly update");
    expect(task.description).toBe("keep it short");
    expect(task.targets[0].services).toEqual(["web", "db"]);
    expect(task.targets[0].excludeServices).toEqual(["gluetun"]);
    expect(task.updateOptions).toEqual({
      onlyWhenUpdateAvailable: false,
      healthCheck: false,
      rollback: false,
      healthGraceSeconds: 30,
      respectUpdateLabels: false,
      excludeServices: ["db"],
    });
  });

  test("rejects non-string service and exclusion entries", () => {
    expect(() => validateTaskInput(cronTask({
      targets: [{ stackId: "stack-a", services: [123], excludeServices: [] }],
    }), { lookupStack })).toThrow("Service names must be strings.");
    expect(() => validateTaskInput(cronTask({
      targets: [{ stackId: "stack-a", services: [], excludeServices: [123] }],
    }), { lookupStack })).toThrow("Service names must be strings.");
    expect(() => validateTaskInput(cronTask({
      updateOptions: { excludeServices: [123] },
    }), { lookupStack })).toThrow("Service names must be strings.");
    expect(() => validateTaskInput(cronTask({
      targetMode: "all",
      targets: [],
      excludeStackIds: [123],
    }), { lookupStack })).toThrow("Excluded stack ids must be strings.");
  });

  test("accepts once, interval, and cron schedules", () => {
    const once = validateTaskInput(cronTask({
      schedule: { kind: "once", timezone: "Europe/Ljubljana", onceAt: "2030-01-02T03:04:00.000Z" },
    }), { lookupStack });
    expect(once.schedule).toEqual({
      kind: "once",
      timezone: "Europe/Ljubljana",
      onceAt: "2030-01-02T03:04:00.000Z",
      intervalMinutes: null,
      cron: null,
    });

    const interval = validateTaskInput(cronTask({
      schedule: { kind: "interval", timezone: "UTC", intervalMinutes: 45 },
    }), { lookupStack });
    expect(interval.schedule).toEqual({
      kind: "interval",
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: 45,
      cron: null,
    });

    const cron = validateTaskInput(cronTask(), { lookupStack });
    expect(cron.schedule.cron).toBe("0 4 * * *");
    expect(cron.updateOptions?.healthGraceSeconds).toBe(90);
  });

  test("rejects invalid cron, timezone, once time, and interval", () => {
    expect(() => validateTaskInput(cronTask({
      schedule: { kind: "cron", timezone: "UTC", cron: "not a cron" },
    }), { lookupStack })).toThrow();
    expect(() => validateTaskInput(cronTask({
      schedule: { kind: "cron", timezone: "Mars/Olympus", cron: "0 4 * * *" },
    }), { lookupStack })).toThrow();
    expect(() => validateTaskInput(cronTask({
      schedule: { kind: "once", timezone: "UTC", onceAt: "not a date" },
    }), { lookupStack })).toThrow();
    expect(() => validateTaskInput(cronTask({
      schedule: { kind: "interval", timezone: "UTC", intervalMinutes: 0 },
    }), { lookupStack })).toThrow();
    expect(() => validateTaskInput(cronTask({
      schedule: { kind: "interval", timezone: "UTC", intervalMinutes: 43_201 },
    }), { lookupStack })).toThrow();
  });

  test("down tasks must use selected targets and no service selection", () => {
    expect(() => validateTaskInput(cronTask({
      action: "down",
      targetMode: "all",
      targets: [],
    }), { lookupStack })).toThrow();

    expect(() => validateTaskInput(cronTask({
      action: "down",
      targets: [{ stackId: "stack-a", services: ["web"], excludeServices: [] }],
    }), { lookupStack })).toThrow();

    const down = validateTaskInput(cronTask({
      action: "down",
      targets: [{ stackId: "stack-a", services: [], excludeServices: [] }],
    }), { lookupStack });
    expect(down.action).toBe("down");
    expect(down.targets).toHaveLength(1);
  });

  test("all mode cannot list targets and selected mode needs existing stacks", () => {
    expect(() => validateTaskInput(cronTask({
      targetMode: "all",
      targets: [{ stackId: "stack-a", services: [], excludeServices: [] }],
    }), { lookupStack })).toThrow();

    expect(() => validateTaskInput(cronTask({ targets: [] }), { lookupStack })).toThrow();
    expect(() => validateTaskInput(cronTask({
      targets: [{ stackId: "missing", services: [], excludeServices: [] }],
    }), { lookupStack })).toThrow();
    expect(() => validateTaskInput(cronTask({
      targets: [
        { stackId: "stack-a", services: [], excludeServices: [] },
        { stackId: "stack-a", services: [], excludeServices: [] },
      ],
    }), { lookupStack })).toThrow();

    const all = validateTaskInput(cronTask({
      targetMode: "all",
      targets: [],
      excludeStackIds: ["stack-a", "stack-a", " stack-b "],
    }), { lookupStack });
    expect(all.excludeStackIds).toEqual(["stack-a", "stack-b"]);

    const selected = validateTaskInput(cronTask({
      targetMode: "selected",
      excludeStackIds: ["stack-a"],
    }), { lookupStack });
    expect(selected.excludeStackIds).toEqual([]);
  });

  test("update options apply only to update tasks and grace stays in bounds", () => {
    const lifecycle = validateTaskInput(cronTask({
      action: "restart",
      updateOptions: { healthGraceSeconds: 30 },
    }), { lookupStack });
    expect(lifecycle.updateOptions).toBeNull();

    expect(() => validateTaskInput(cronTask({
      updateOptions: { healthGraceSeconds: 9 },
    }), { lookupStack })).toThrow();
    expect(() => validateTaskInput(cronTask({
      updateOptions: { healthGraceSeconds: 601 },
    }), { lookupStack })).toThrow();

    const low = validateTaskInput(cronTask({
      updateOptions: { healthGraceSeconds: 10 },
    }), { lookupStack });
    expect(low.updateOptions?.healthGraceSeconds).toBe(10);
    const high = validateTaskInput(cronTask({
      updateOptions: { healthGraceSeconds: 600 },
    }), { lookupStack });
    expect(high.updateOptions?.healthGraceSeconds).toBe(600);
  });

  test("lifecycle tasks cannot target Cetus stacks but update tasks can", () => {
    expect(() => validateTaskInput(cronTask({
      action: "restart",
      targets: [{ stackId: "cetus-worker", services: [], excludeServices: [] }],
    }), { lookupStack })).toThrow();

    const update = validateTaskInput(cronTask({
      targets: [{ stackId: "cetus-worker", services: [], excludeServices: [] }],
    }), { lookupStack });
    expect(update.targets[0].stackId).toBe("cetus-worker");
  });

  test("restricted keys cannot use all mode and must stay within selected targets", () => {
    expect(() => validateTaskInput(cronTask({
      targetMode: "all",
      targets: [],
    }), {
      lookupStack,
      restrictions: { hostIds: ["host-local"], stackIds: [] },
    })).toThrow();

    expect(() => validateTaskInput(cronTask({
      targets: [{ stackId: "stack-b", services: [], excludeServices: [] }],
    }), {
      lookupStack,
      restrictions: { hostIds: ["host-local"], stackIds: [] },
    })).toThrow();

    const allowed = validateTaskInput(cronTask({
      targets: [{ stackId: "stack-a", services: [], excludeServices: [] }],
    }), {
      lookupStack,
      restrictions: { hostIds: ["host-local"], stackIds: [] },
    });
    expect(allowed.targets[0].stackId).toBe("stack-a");
  });

  test("name and description length limits are enforced", () => {
    expect(() => validateTaskInput(cronTask({ name: "x".repeat(121) }), { lookupStack })).toThrow();
    expect(() => validateTaskInput(cronTask({ description: "x".repeat(501) }), { lookupStack })).toThrow();
    expect(() => validateTaskInput(cronTask({ action: "explode" }), { lookupStack })).toThrow();
  });
});
