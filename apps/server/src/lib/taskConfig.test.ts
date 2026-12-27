import { afterAll, beforeEach, describe, expect, test, mock } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { ActorAccess } from "./security.ts";
import type { TaskStackRef } from "./taskConfig.ts";
import { ApiError } from "./errors.ts";
import * as schema from "../db/schema.ts";
import { CREATE_SQL } from "../db/sql.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cetus-task-config-test-"));
const originalDataDir = process.env.CETUS_DATA_DIR;
const originalDbPath = process.env.CETUS_DB_PATH;
const originalAuthSecret = process.env.CETUS_AUTH_SECRET;
process.env.CETUS_DATA_DIR = dataDir;
process.env.CETUS_DB_PATH = path.join(dataDir, "cetus.db");
process.env.CETUS_AUTH_SECRET = "test-secret";

const sqlite = new Database(":memory:");
sqlite.exec("PRAGMA foreign_keys = ON;");
sqlite.exec(CREATE_SQL);
const testDb = drizzle(sqlite, { schema });

mock.module("../db/index.ts", () => ({
  db: testDb,
  sqlite,
  runDatabaseMaintenance: () => {},
}));

const { taskSummaryFromRow, validateTaskInput } = await import("./taskConfig.ts");

const stacks = new Map<string, TaskStackRef>([
  ["stack-a", { id: "stack-a", hostId: "host-local", name: "arrs", projectName: "arrs" }],
  ["stack-b", { id: "stack-b", hostId: "host-worker", name: "media", projectName: "media" }],
  ["cetus-worker", { id: "cetus-worker", hostId: "host-worker", name: "cetus-worker", projectName: "cetus-worker" }],
]);

const lookupStack = (id: string) => stacks.get(id) ?? null;

const keyAccess = (hostIds: string[], stackIds: string[] = []): ActorAccess => ({
  kind: "key",
  restricted: hostIds.length > 0 || stackIds.length > 0,
  hostRestricted: hostIds.length > 0,
  stackRestricted: stackIds.length > 0,
  allowedHostIds: hostIds,
  allowedStackIds: stackIds,
});

const userAccess = (hostIds: string[], stackIds: string[]): ActorAccess => ({
  kind: "user",
  restricted: true,
  hostRestricted: true,
  stackRestricted: true,
  allowedHostIds: hostIds,
  allowedStackIds: stackIds,
});

function insertGroup(id: string) {
  testDb.insert(schema.hostGroup).values({ id, name: id }).run();
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}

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

afterAll(() => {
  mock.restore();
  sqlite.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.CETUS_DATA_DIR;
  else process.env.CETUS_DATA_DIR = originalDataDir;
  if (originalDbPath === undefined) delete process.env.CETUS_DB_PATH;
  else process.env.CETUS_DB_PATH = originalDbPath;
  if (originalAuthSecret === undefined) delete process.env.CETUS_AUTH_SECRET;
  else process.env.CETUS_AUTH_SECRET = originalAuthSecret;
});

beforeEach(() => {
  testDb.delete(schema.hostGroup).run();
});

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
    expect(task.groupIds).toEqual([]);
    expect(task.includeUngrouped).toBe(false);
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
    expect(() => validateTaskInput(cronTask({ targetMode: "weird" }), { lookupStack }))
      .toThrow("Target mode must be all, selected, or group.");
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

  test("group mode accepts groups and ungrouped and normalizes exclusions", () => {
    insertGroup("group-a");
    insertGroup("group-b");
    const grouped = validateTaskInput(cronTask({
      targetMode: "group",
      targets: [],
      groupIds: [" group-a ", "group-a", "group-b"],
      includeUngrouped: true,
      excludeStackIds: ["stack-a", " stack-b ", "stack-a"],
    }), { lookupStack });
    expect(grouped.targetMode).toBe("group");
    expect(grouped.targets).toEqual([]);
    expect(grouped.groupIds).toEqual(["group-a", "group-b"]);
    expect(grouped.includeUngrouped).toBe(true);
    expect(grouped.excludeStackIds).toEqual(["stack-a", "stack-b"]);

    const ungroupedOnly = validateTaskInput(cronTask({
      targetMode: "group",
      targets: [],
      includeUngrouped: true,
    }), { lookupStack });
    expect(ungroupedOnly.groupIds).toEqual([]);
    expect(ungroupedOnly.includeUngrouped).toBe(true);

    const groupOnly = validateTaskInput(cronTask({
      targetMode: "group",
      targets: [],
      groupIds: ["group-a"],
    }), { lookupStack });
    expect(groupOnly.includeUngrouped).toBe(false);
  });

  test("group mode rejects empty selection, individual targets, unknown groups, and down", () => {
    insertGroup("group-a");
    const emptyError = captureError(() => validateTaskInput(cronTask({
      targetMode: "group",
      targets: [],
      groupIds: [],
      includeUngrouped: false,
    }), { lookupStack }));
    expect(emptyError).toBeInstanceOf(ApiError);
    if (!(emptyError instanceof ApiError)) throw new Error("expected ApiError");
    expect(emptyError.status).toBe(422);
    expect(emptyError.code).toBe("task_targets_invalid");
    expect(emptyError.message).toBe("Select at least one host group or Ungrouped for this task.");

    const targetError = captureError(() => validateTaskInput(cronTask({
      targetMode: "group",
      targets: [{ stackId: "stack-a", services: [], excludeServices: [] }],
      groupIds: ["group-a"],
    }), { lookupStack }));
    expect(targetError).toBeInstanceOf(ApiError);
    if (!(targetError instanceof ApiError)) throw new Error("expected ApiError");
    expect(targetError.status).toBe(422);
    expect(targetError.code).toBe("task_targets_invalid");

    const unknownError = captureError(() => validateTaskInput(cronTask({
      targetMode: "group",
      targets: [],
      groupIds: ["missing-group"],
    }), { lookupStack }));
    expect(unknownError).toBeInstanceOf(ApiError);
    if (!(unknownError instanceof ApiError)) throw new Error("expected ApiError");
    expect(unknownError.status).toBe(422);
    expect(unknownError.code).toBe("group_target_unknown");

    const boolError = captureError(() => validateTaskInput(cronTask({
      targetMode: "group",
      targets: [],
      groupIds: ["group-a"],
      includeUngrouped: "yes",
    }), { lookupStack }));
    expect(boolError).toBeInstanceOf(ApiError);
    if (!(boolError instanceof ApiError)) throw new Error("expected ApiError");
    expect(boolError.status).toBe(422);

    const downError = captureError(() => validateTaskInput(cronTask({
      action: "down",
      targetMode: "group",
      targets: [],
      groupIds: ["group-a"],
    }), { lookupStack }));
    expect(downError).toBeInstanceOf(ApiError);
    if (!(downError instanceof ApiError)) throw new Error("expected ApiError");
    expect(downError.status).toBe(422);
    expect(downError.code).toBe("task_down_targets_invalid");
  });

  test("all and selected modes reject group selections", () => {
    insertGroup("group-a");
    expect(() => validateTaskInput(cronTask({
      targetMode: "all",
      targets: [],
      groupIds: ["group-a"],
    }), { lookupStack })).toThrow("All-stack tasks cannot select host groups.");
    expect(() => validateTaskInput(cronTask({
      targetMode: "all",
      targets: [],
      includeUngrouped: true,
    }), { lookupStack })).toThrow("All-stack tasks cannot select host groups.");
    expect(() => validateTaskInput(cronTask({
      targetMode: "selected",
      groupIds: ["group-a"],
    }), { lookupStack })).toThrow("Selected tasks cannot select host groups.");

    const allEmptyFields = validateTaskInput(cronTask({
      targetMode: "all",
      targets: [],
      groupIds: [],
      includeUngrouped: false,
    }), { lookupStack });
    expect(allEmptyFields.groupIds).toEqual([]);
    expect(allEmptyFields.includeUngrouped).toBe(false);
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

  test("restricted keys cannot use all or group mode and must stay within selected targets", () => {
    insertGroup("group-a");
    const key = keyAccess(["host-local"]);
    expect(() => validateTaskInput(cronTask({
      targetMode: "all",
      targets: [],
    }), {
      lookupStack,
      access: key,
    })).toThrow();

    expect(() => validateTaskInput(cronTask({
      targetMode: "group",
      targets: [],
      groupIds: ["group-a"],
    }), {
      lookupStack,
      access: key,
    })).toThrow();

    expect(() => validateTaskInput(cronTask({
      targets: [{ stackId: "stack-b", services: [], excludeServices: [] }],
    }), {
      lookupStack,
      access: key,
    })).toThrow();

    expect(() => validateTaskInput(cronTask({
      targets: [{ stackId: "stack-a", services: [], excludeServices: [] }],
    }), {
      lookupStack,
      access: keyAccess(["host-local"], ["stack-b"]),
    })).toThrow();

    const allowed = validateTaskInput(cronTask({
      targets: [{ stackId: "stack-a", services: [], excludeServices: [] }],
    }), {
      lookupStack,
      access: key,
    });
    expect(allowed.targets[0].stackId).toBe("stack-a");
  });

  test("restricted users can use all and group modes but selected targets must be allowed", () => {
    insertGroup("group-a");
    const user = userAccess(["host-local"], ["stack-a"]);

    const all = validateTaskInput(cronTask({
      targetMode: "all",
      targets: [],
    }), { lookupStack, access: user });
    expect(all.targetMode).toBe("all");

    const group = validateTaskInput(cronTask({
      targetMode: "group",
      targets: [],
      groupIds: ["group-a"],
    }), { lookupStack, access: user });
    expect(group.groupIds).toEqual(["group-a"]);

    const allowed = validateTaskInput(cronTask({
      targets: [{ stackId: "stack-a", services: [], excludeServices: [] }],
    }), { lookupStack, access: user });
    expect(allowed.targets[0].stackId).toBe("stack-a");

    const error = captureError(() => validateTaskInput(cronTask({
      targets: [{ stackId: "stack-b", services: [], excludeServices: [] }],
    }), { lookupStack, access: user }));
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error("expected ApiError");
    expect(error.status).toBe(403);
    expect(error.code).toBe("target_forbidden");
    expect(error.message).toBe("This task is outside your access.");
  });

  test("legacy key restrictions remain accepted", () => {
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
