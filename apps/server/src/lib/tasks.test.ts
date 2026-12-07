import { afterAll, describe, expect, test, mock } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { Actor } from "@shared/types.ts";
import { ApiError } from "./errors.ts";
import * as schema from "../db/schema.ts";
import { CREATE_SQL } from "../db/sql.ts";

// Keep bootstrap config away from the real data directory when this file loads first.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cetus-tasks-test-"));
const originalDataDir = process.env.CETUS_DATA_DIR;
const originalDbPath = process.env.CETUS_DB_PATH;
const originalAuthSecret = process.env.CETUS_AUTH_SECRET;
process.env.CETUS_DATA_DIR = dataDir;
process.env.CETUS_DB_PATH = path.join(dataDir, "cetus.db");
process.env.CETUS_AUTH_SECRET = "test-secret";

// tasks.ts opens the shared database at import time. Mock it with an in-memory one
// so the test does not depend on whether another test file loaded the real module.
const sqlite = new Database(":memory:");
sqlite.exec("PRAGMA foreign_keys = ON;");
sqlite.exec(CREATE_SQL);
const testDb = drizzle(sqlite, { schema });

mock.module("../db/index.ts", () => ({
  db: testDb,
  sqlite,
  runDatabaseMaintenance: () => {},
}));
mock.module("./security.ts", () => ({
  recordAudit: () => {},
}));

const { createTask, listDashboardTasks, listTasks, setTaskEnabled, updateTask } = await import("./tasks.ts");

const actor: Actor = { type: "user", id: "user-test", name: "Test Admin", role: "admin", scopes: ["*"] };

function insertScheduledTask(input: {
  enabled: boolean;
  scheduleKind: "once" | "interval" | "cron";
  onceAt?: Date | null;
  intervalMinutes?: number | null;
  cron?: string | null;
  completedAt?: Date | null;
  nextRunAt?: Date | null;
  action?: "stop" | "update";
  name?: string;
}) {
  const id = crypto.randomUUID();
  testDb.insert(schema.task).values({
    id,
    name: input.name ?? "Stop arrs",
    action: input.action ?? "stop",
    enabled: input.enabled,
    targetMode: "all",
    scheduleKind: input.scheduleKind,
    timezone: "UTC",
    onceAt: input.onceAt ?? null,
    intervalMinutes: input.intervalMinutes ?? null,
    cron: input.cron ?? null,
    completedAt: input.completedAt ?? null,
    nextRunAt: input.nextRunAt ?? null,
    createdBy: "test",
  }).run();
  return id;
}

function insertOnceTask(input: { onceAt: Date | null; completedAt: Date | null }) {
  return insertScheduledTask({
    enabled: false,
    scheduleKind: "once",
    onceAt: input.onceAt,
    completedAt: input.completedAt,
  });
}

function taskRow(id: string) {
  return testDb.select().from(schema.task).where(eq(schema.task.id, id)).get();
}

function futureDate() {
  // SQLite timestamp columns store whole seconds.
  return new Date(Math.ceil((Date.now() + 3_600_000) / 1000) * 1000);
}

function enableError(id: string) {
  try {
    setTaskEnabled(id, true, actor);
  } catch (error) {
    return error;
  }
  return null;
}

function updateError(id: string, input: unknown) {
  try {
    updateTask(id, input, actor);
  } catch (error) {
    return error;
  }
  return null;
}

function taskInput(overrides: Record<string, unknown> = {}) {
  return {
    name: "Stop arrs",
    action: "stop",
    enabled: true,
    targetMode: "all",
    targets: [],
    excludeStackIds: [],
    schedule: { kind: "once", timezone: "UTC", onceAt: null },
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

describe("re-enabling a completed once task", () => {
  test("rejects a past run time and leaves the task disabled", () => {
    const id = insertOnceTask({
      onceAt: new Date(Date.now() - 60_000),
      completedAt: new Date(),
    });

    const error = enableError(id);
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error("expected ApiError");
    expect(error.status).toBe(409);
    expect(error.message).toBe("Set a new run time before re-enabling this completed task.");

    const row = taskRow(id);
    expect(row?.enabled).toBe(false);
    expect(row?.completedAt).not.toBeNull();
    expect(row?.nextRunAt).toBeNull();
  });

  test("rejects a missing run time", () => {
    const id = insertOnceTask({ onceAt: null, completedAt: new Date() });

    const error = enableError(id);
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error("expected ApiError");
    expect(error.status).toBe(409);

    const row = taskRow(id);
    expect(row?.enabled).toBe(false);
    expect(row?.completedAt).not.toBeNull();
    expect(row?.nextRunAt).toBeNull();
  });

  test("enables after the once time moves into the future", () => {
    const id = insertOnceTask({
      onceAt: new Date(Date.now() - 60_000),
      completedAt: new Date(),
    });
    const future = futureDate();

    const updated = updateTask(id, {
      name: "Stop arrs",
      action: "stop",
      enabled: false,
      targetMode: "all",
      targets: [],
      excludeStackIds: [],
      schedule: { kind: "once", timezone: "UTC", onceAt: future.toISOString() },
    }, actor);
    expect(updated.enabled).toBe(false);

    const detail = setTaskEnabled(id, true, actor);
    expect(detail.enabled).toBe(true);
    expect(detail.completedAt).toBeNull();
    expect(detail.nextRunAt).toBe(future.toISOString());
  });

  test("enables an uncompleted once task with a future run time", () => {
    const future = futureDate();
    const id = insertOnceTask({ onceAt: future, completedAt: null });

    const detail = setTaskEnabled(id, true, actor);
    expect(detail.enabled).toBe(true);
    expect(detail.completedAt).toBeNull();
    expect(detail.nextRunAt).toBe(future.toISOString());
  });
});

describe("updating a completed once task", () => {
  test("rejects saving it enabled with the old past run time", () => {    const now = Math.floor(Date.now() / 1000) * 1000;
    const past = new Date(now - 60_000);
    const completedAt = new Date(now - 30_000);
    const id = insertOnceTask({ onceAt: past, completedAt });

    const error = updateError(id, taskInput({
      schedule: { kind: "once", timezone: "UTC", onceAt: past.toISOString() },
    }));
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error("expected ApiError");
    expect(error.status).toBe(409);
    expect(error.message).toBe("Set a new run time before re-enabling this completed task.");

    const row = taskRow(id);
    expect(row?.enabled).toBe(false);
    expect(row?.completedAt?.getTime()).toBe(completedAt.getTime());
    expect(row?.nextRunAt).toBeNull();
  });

  test("accepts enabled with a new future run time and clears completedAt", () => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const id = insertOnceTask({
      onceAt: new Date(now - 60_000),
      completedAt: new Date(now - 30_000),
    });
    const future = futureDate();

    const detail = updateTask(id, taskInput({
      schedule: { kind: "once", timezone: "UTC", onceAt: future.toISOString() },
    }), actor);
    expect(detail.enabled).toBe(true);
    expect(detail.completedAt).toBeNull();
    expect(detail.nextRunAt).toBe(future.toISOString());

    const row = taskRow(id);
    expect(row?.enabled).toBe(true);
    expect(row?.completedAt).toBeNull();
    expect(row?.nextRunAt?.getTime()).toBe(future.getTime());
  });

  test("updates an enabled recurring task normally", () => {
    const id = insertScheduledTask({
      enabled: true,
      scheduleKind: "interval",
      intervalMinutes: 30,
    });

    const detail = updateTask(id, taskInput({
      name: "Stop arrs nightly",
      schedule: { kind: "interval", timezone: "UTC", intervalMinutes: 45 },
    }), actor);
    expect(detail.name).toBe("Stop arrs nightly");
    expect(detail.enabled).toBe(true);
    expect(detail.completedAt).toBeNull();
    expect(detail.schedule.intervalMinutes).toBe(45);
  });

  test("keeps the existing next run when only metadata changes", () => {
    const next = futureDate();
    const id = insertScheduledTask({
      enabled: true,
      scheduleKind: "interval",
      intervalMinutes: 30,
      nextRunAt: next,
    });

    const detail = updateTask(id, taskInput({
      name: "Renamed without a schedule change",
      schedule: { kind: "interval", timezone: "UTC", intervalMinutes: 30 },
    }), actor);
    expect(detail.name).toBe("Renamed without a schedule change");
    expect(detail.nextRunAt).toBe(next.toISOString());
  });

  test("rejects a stale expected version", () => {
    const id = insertScheduledTask({
      enabled: true,
      scheduleKind: "interval",
      intervalMinutes: 30,
    });
    const row = taskRow(id);
    expect(row).toBeDefined();
    const stale = new Date((row!.updatedAt?.getTime() ?? Date.now()) - 60_000).toISOString();

    const error = updateError(id, taskInput({
      expectedUpdatedAt: stale,
      schedule: { kind: "interval", timezone: "UTC", intervalMinutes: 30 },
    }));
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error("expected ApiError");
    expect(error.status).toBe(409);
    expect(error.code).toBe("task_conflict");
  });
});

describe("down acknowledgement and past once times", () => {
  test("rejects a down task without acknowledgement", () => {
    testDb.insert(schema.host).values({
      id: "host-a",
      name: "core",
      slug: "core",
      kind: "local",
      status: "online",
    }).run();
    testDb.insert(schema.stack).values({
      id: "stack-a",
      hostId: "host-a",
      name: "arrs",
      dir: "/tmp/arrs",
      projectName: "arrs",
      displayName: "Arrs",
      status: "running",
    }).run();

    const input = {
      name: "Down arrs",
      action: "down",
      enabled: true,
      targetMode: "selected",
      targets: [{ stackId: "stack-a", services: [], excludeServices: [] }],
      excludeStackIds: [],
      schedule: { kind: "cron", timezone: "UTC", onceAt: null, intervalMinutes: null, cron: "0 4 * * *" },
    };
    let error: unknown = null;
    try {
      createTask(input, actor);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error("expected ApiError");
    expect(error.status).toBe(422);
    expect(error.code).toBe("task_down_unacknowledged");

    const detail = createTask({ ...input, acknowledged: true }, actor);
    expect(detail.action).toBe("down");
  });

  test("rejects an enabled once task with a past time", () => {
    let error: unknown = null;
    try {
      createTask({
        name: "Past once",
        action: "stop",
        enabled: true,
        targetMode: "all",
        targets: [],
        excludeStackIds: [],
        schedule: {
          kind: "once",
          timezone: "UTC",
          onceAt: new Date(Date.now() - 60_000).toISOString(),
        },
      }, actor);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error("expected ApiError");
    expect(error.status).toBe(422);
    expect(error.code).toBe("task_once_at_invalid");
  });
});

describe("dashboard task list", () => {
  test("keeps a later update task visible behind earlier lifecycle tasks", () => {
    const base = Date.now() + 10 * 60_000;
    for (let index = 0; index < 5; index += 1) {
      insertScheduledTask({
        enabled: true,
        scheduleKind: "interval",
        intervalMinutes: 30,
        nextRunAt: new Date(base + index * 1000),
        action: "stop",
        name: `Early lifecycle ${index}`,
      });
    }
    const updateId = insertScheduledTask({
      enabled: true,
      scheduleKind: "interval",
      intervalMinutes: 30,
      nextRunAt: new Date(base + 60_000),
      action: "update",
      name: "Later update",
    });

    const tasks = listDashboardTasks(actor, 50);
    expect(tasks.find((task) => task.id === updateId)?.name).toBe("Later update");
  });

  test("keeps a saved target when its stack row is removed", () => {
    testDb.insert(schema.stack).values({
      id: "stack-removable",
      hostId: "host-a",
      name: "removable",
      dir: "/tmp/removable",
      projectName: "removable",
      displayName: "Removable",
      status: "running",
    }).run();
    const detail = createTask({
      name: "Removable target",
      action: "update",
      enabled: true,
      targetMode: "selected",
      targets: [{ stackId: "stack-removable", services: [], excludeServices: [] }],
      excludeStackIds: [],
      schedule: { kind: "cron", timezone: "UTC", onceAt: null, intervalMinutes: null, cron: "0 4 * * *" },
    }, actor);

    testDb.delete(schema.stack).where(eq(schema.stack.id, "stack-removable")).run();
    const target = testDb.select().from(schema.taskTarget)
      .where(eq(schema.taskTarget.taskId, detail.id))
      .get();
    expect(target?.stackId).toBeNull();
    expect(target?.stackName).toBe("Removable");
    expect(listTasks(actor).tasks.find((task) => task.id === detail.id)?.targetPreview[0]).toBe("Removable");
  });
});
