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

const {
  createTask,
  getTaskDetail,
  listDashboardTasks,
  listTaskRuns,
  listTasks,
  previewTask,
  setTaskEnabled,
  updateTask,
} = await import("./tasks.ts");
const { createTaskRun, executeTaskRun } = await import("./taskRunner.ts");

const actor: Actor = { type: "user", id: "user-test", name: "Test Admin", role: "admin", scopes: ["*"] };
const otherAdmin: Actor = { type: "user", id: "user-other", name: "Other Admin", role: "admin", scopes: ["*"] };
const restrictedActor: Actor = {
  type: "user",
  id: "user-restricted",
  name: "Restricted Operator",
  role: "operator",
  scopes: ["tasks:read", "tasks:write"],
};

testDb.insert(schema.user).values([
  { id: "user-test", name: "Test Admin", email: "test-admin@example.test", role: "admin", emailVerified: true },
  { id: "user-other", name: "Other Admin", email: "other-admin@example.test", role: "admin", emailVerified: true },
  { id: "user-restricted", name: "Restricted Operator", email: "restricted@example.test", role: "operator", emailVerified: true },
]).run();

testDb.insert(schema.hostGroup).values([
  { id: "tg-group-alpha", name: "Group Alpha", position: 10 },
  { id: "tg-group-beta", name: "Group Beta", position: 11 },
]).run();
testDb.insert(schema.host).values([
  { id: "tg-host-alpha", name: "Alpha Worker", slug: "tg-host-alpha", kind: "worker", status: "offline", groupId: "tg-group-alpha" },
  { id: "tg-host-beta", name: "Beta Worker", slug: "tg-host-beta", kind: "worker", status: "offline", groupId: "tg-group-beta" },
  { id: "tg-host-solo", name: "Solo Worker", slug: "tg-host-solo", kind: "worker", status: "offline", groupId: null },
]).run();
testDb.insert(schema.stack).values([
  { id: "tg-stack-alpha", hostId: "tg-host-alpha", name: "alpha", dir: "/tmp/alpha", projectName: "alpha", displayName: "Alpha", status: "running" },
  { id: "tg-stack-beta", hostId: "tg-host-beta", name: "beta", dir: "/tmp/beta", projectName: "beta", displayName: "Beta", status: "stopped" },
  { id: "tg-stack-solo", hostId: "tg-host-solo", name: "solo", dir: "/tmp/solo", projectName: "solo", displayName: "Solo", status: "running" },
]).run();

function setRestrictedGrant(hostIds: string[], stackIds: string[] = []) {
  const values = {
    hostIds: JSON.stringify(hostIds),
    stackIds: JSON.stringify(stackIds),
    groupIds: "[]",
    updatedAt: new Date(),
  };
  const existing = testDb.select().from(schema.userGrant).where(eq(schema.userGrant.userId, restrictedActor.id)).get();
  if (existing) {
    testDb.update(schema.userGrant).set(values).where(eq(schema.userGrant.userId, restrictedActor.id)).run();
  } else {
    testDb.insert(schema.userGrant).values({ userId: restrictedActor.id, ...values }).run();
  }
}

const groupCron = { kind: "cron", timezone: "UTC", onceAt: null, intervalMinutes: null, cron: "0 4 * * *" };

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

function thrownError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
}

describe("group tasks and access scoping", () => {
  test("persists group selections, ungrouped, and creator on create and update", () => {
    const detail = createTask({
      name: "Group update",
      action: "update",
      enabled: true,
      targetMode: "group",
      targets: [],
      excludeStackIds: ["tg-stack-solo"],
      groupIds: [" tg-group-alpha ", "tg-group-alpha", "tg-group-beta"],
      includeUngrouped: true,
      schedule: groupCron,
    }, actor);
    expect(detail.groupIds).toEqual(["tg-group-alpha", "tg-group-beta"]);
    expect(detail.includeUngrouped).toBe(true);
    expect(detail.targets).toEqual([]);
    expect(detail.excludeStackIds).toEqual(["tg-stack-solo"]);

    const row = taskRow(detail.id);
    expect(row?.includeUngrouped).toBe(true);
    expect(row?.createdById).toBe(actor.id);
    expect(row?.createdBy).toBe(actor.name);
    const groupRows = testDb.select().from(schema.taskGroup)
      .where(eq(schema.taskGroup.taskId, detail.id))
      .all()
      .sort((a, b) => a.position - b.position);
    expect(groupRows.map((entry) => entry.groupId)).toEqual(["tg-group-alpha", "tg-group-beta"]);

    const updated = updateTask(detail.id, {
      name: "Group update",
      action: "update",
      enabled: true,
      targetMode: "group",
      targets: [],
      excludeStackIds: [],
      groupIds: ["tg-group-beta"],
      includeUngrouped: false,
      schedule: groupCron,
    }, otherAdmin);
    expect(updated.groupIds).toEqual(["tg-group-beta"]);
    expect(updated.includeUngrouped).toBe(false);
    expect(taskRow(detail.id)?.createdById).toBe(actor.id);
    expect(taskRow(detail.id)?.createdBy).toBe(actor.name);
    expect(testDb.select().from(schema.taskGroup)
      .where(eq(schema.taskGroup.taskId, detail.id))
      .all()
      .map((entry) => entry.groupId)).toEqual(["tg-group-beta"]);

    const selected = updateTask(detail.id, {
      name: "Selected after group",
      action: "update",
      enabled: true,
      targetMode: "selected",
      targets: [{ stackId: "tg-stack-alpha", services: [], excludeServices: [] }],
      excludeStackIds: [],
      schedule: groupCron,
    }, otherAdmin);
    expect(selected.groupIds).toEqual([]);
    expect(selected.includeUngrouped).toBe(false);
    expect(selected.targets.map((target) => target.stackId)).toEqual(["tg-stack-alpha"]);
    expect(testDb.select().from(schema.taskGroup)
      .where(eq(schema.taskGroup.taskId, detail.id))
      .all()).toEqual([]);
    expect(taskRow(detail.id)?.createdById).toBe(actor.id);
  });

  test("deleting a host group cascades task_group rows and keeps other group targets", () => {
    testDb.insert(schema.hostGroup).values({ id: "tg-group-cascade", name: "Group Cascade", position: 12 }).run();
    const detail = createTask({
      name: "Cascade group task",
      action: "update",
      enabled: true,
      targetMode: "group",
      targets: [],
      excludeStackIds: [],
      groupIds: ["tg-group-alpha", "tg-group-cascade"],
      includeUngrouped: false,
      schedule: groupCron,
    }, actor);
    testDb.delete(schema.hostGroup).where(eq(schema.hostGroup.id, "tg-group-cascade")).run();
    expect(testDb.select().from(schema.taskGroup)
      .where(eq(schema.taskGroup.taskId, detail.id))
      .all()
      .map((entry) => entry.groupId)).toEqual(["tg-group-alpha"]);
    const after = getTaskDetail(detail.id, actor);
    expect(after.groupIds).toEqual(["tg-group-alpha"]);
    expect(after.includeUngrouped).toBe(false);
    expect(after.resolvedTargets.map((target) => target.stackId)).toEqual(["tg-stack-alpha"]);
  });

  test("restricted users see own all/group tasks, allowed selections, and admin tasks resolve with owner access", () => {
    setRestrictedGrant(["tg-host-alpha"]);

    const adminAll = createTask({
      name: "Admin all task",
      action: "update",
      enabled: true,
      targetMode: "all",
      targets: [],
      excludeStackIds: [],
      schedule: groupCron,
    }, actor);

    const ownAll = createTask({
      name: "Restricted all task",
      action: "update",
      enabled: true,
      targetMode: "all",
      targets: [],
      excludeStackIds: [],
      schedule: groupCron,
    }, restrictedActor);
    expect(ownAll.resolvedTargets.map((target) => target.stackId)).toEqual(["tg-stack-alpha"]);

    const restrictedList = listTasks(restrictedActor).tasks;
    expect(restrictedList.some((task) => task.id === adminAll.id)).toBe(false);
    expect(restrictedList.some((task) => task.id === ownAll.id)).toBe(true);
    const error = thrownError(() => getTaskDetail(adminAll.id, restrictedActor));
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error("expected ApiError");
    expect(error.status).toBe(404);

    const adminView = getTaskDetail(ownAll.id, actor);
    expect(adminView.resolvedTargets.map((target) => target.stackId)).toEqual(["tg-stack-alpha"]);
    expect(listTasks(actor).tasks.some((task) => task.id === adminAll.id)).toBe(true);
    expect(listTasks(actor).tasks.some((task) => task.id === ownAll.id)).toBe(true);

    const ownGroup = createTask({
      name: "Restricted group task",
      action: "update",
      enabled: true,
      targetMode: "group",
      targets: [],
      excludeStackIds: [],
      groupIds: ["tg-group-alpha"],
      includeUngrouped: false,
      schedule: groupCron,
    }, restrictedActor);
    expect(ownGroup.resolvedTargets.map((target) => target.stackId)).toEqual(["tg-stack-alpha"]);
    expect(listTasks(restrictedActor).tasks.some((task) => task.id === ownGroup.id)).toBe(true);

    const ownOtherGroup = createTask({
      name: "Restricted other group task",
      action: "update",
      enabled: true,
      targetMode: "group",
      targets: [],
      excludeStackIds: [],
      groupIds: ["tg-group-beta"],
      includeUngrouped: false,
      schedule: groupCron,
    }, restrictedActor);
    expect(ownOtherGroup.groupIds).toEqual(["tg-group-beta"]);
    expect(ownOtherGroup.resolvedTargets).toEqual([]);
    expect(ownOtherGroup.warnings).toContain("No stacks match this task.");

    const selectedAllowed = createTask({
      name: "Selected allowed",
      action: "update",
      enabled: true,
      targetMode: "selected",
      targets: [{ stackId: "tg-stack-alpha", services: [], excludeServices: [] }],
      excludeStackIds: [],
      schedule: groupCron,
    }, actor);
    const selectedMixed = createTask({
      name: "Selected mixed",
      action: "update",
      enabled: true,
      targetMode: "selected",
      targets: [
        { stackId: "tg-stack-alpha", services: [], excludeServices: [] },
        { stackId: "tg-stack-beta", services: [], excludeServices: [] },
      ],
      excludeStackIds: [],
      schedule: groupCron,
    }, actor);
    const restrictedAfter = listTasks(restrictedActor).tasks;
    expect(restrictedAfter.some((task) => task.id === selectedAllowed.id)).toBe(true);
    expect(restrictedAfter.some((task) => task.id === selectedMixed.id)).toBe(false);
    expect(getTaskDetail(selectedAllowed.id, restrictedActor).id).toBe(selectedAllowed.id);
    expect(thrownError(() => getTaskDetail(selectedMixed.id, restrictedActor))).toBeInstanceOf(ApiError);
    expect(listTasks(restrictedActor).tasks.map((task) => task.id)).not.toContain(adminAll.id);

    const selectedDenied = thrownError(() => createTask({
      name: "Denied selection",
      action: "update",
      enabled: true,
      targetMode: "selected",
      targets: [{ stackId: "tg-stack-beta", services: [], excludeServices: [] }],
      excludeStackIds: [],
      schedule: groupCron,
    }, restrictedActor));
    expect(selectedDenied).toBeInstanceOf(ApiError);
    if (!(selectedDenied instanceof ApiError)) throw new Error("expected ApiError");
    expect(selectedDenied.status).toBe(403);
    expect(selectedDenied.code).toBe("target_forbidden");

    testDb.update(schema.userGrant)
      .set({ hostIds: JSON.stringify(["tg-host-beta"]), updatedAt: new Date() })
      .where(eq(schema.userGrant.userId, restrictedActor.id))
      .run();
    const liveView = getTaskDetail(ownAll.id, actor);
    expect(liveView.resolvedTargets.map((target) => target.stackId)).toEqual(["tg-stack-beta"]);
    setRestrictedGrant(["tg-host-alpha"]);

    testDb.insert(schema.taskRun).values({
      id: "tg-run-visible",
      taskId: selectedAllowed.id,
      taskName: selectedAllowed.name,
      trigger: "manual",
      status: "success",
      startedAt: new Date(),
      finishedAt: new Date(),
      actorName: actor.name,
      summary: "2 succeeded",
    }).run();
    testDb.insert(schema.taskRunTarget).values([
      {
        id: "tg-run-target-alpha",
        runId: "tg-run-visible",
        stackId: "tg-stack-alpha",
        stackName: "alpha",
        hostId: "tg-host-alpha",
        hostName: "Alpha Worker",
        services: "[]",
        status: "success",
      },
      {
        id: "tg-run-target-beta",
        runId: "tg-run-visible",
        stackId: "tg-stack-beta",
        stackName: "beta",
        hostId: "tg-host-beta",
        hostName: "Beta Worker",
        services: "[]",
        status: "success",
      },
    ]).run();

    const restrictedRuns = listTaskRuns(selectedAllowed.id, restrictedActor);
    expect(restrictedRuns).toHaveLength(1);
    expect(restrictedRuns[0].targets.map((target) => target.stackId)).toEqual(["tg-stack-alpha"]);
    expect(listTaskRuns(selectedAllowed.id, actor)[0].targets).toHaveLength(2);

    testDb.insert(schema.apiKey).values({
      id: "tg-key-restricted",
      name: "Restricted Key",
      prefix: "tgkeyrestrict1",
      hash: "test-hash",
      scopes: JSON.stringify(["tasks:read", "tasks:write"]),
      hostIds: JSON.stringify(["tg-host-alpha"]),
      stackIds: "[]",
      groupIds: "[]",
      createdBy: actor.id,
    }).run();
    const keyActor: Actor = {
      type: "key",
      id: "tg-key-restricted",
      name: "Restricted Key",
      role: "key",
      scopes: ["tasks:read", "tasks:write"],
      keyId: "tg-key-restricted",
    };
    const keyTasks = listTasks(keyActor).tasks;
    expect(keyTasks.some((task) => task.id === selectedAllowed.id)).toBe(true);
    expect(keyTasks.some((task) => task.id === selectedMixed.id)).toBe(false);
    expect(keyTasks.some((task) => task.id === adminAll.id)).toBe(false);
    expect(keyTasks.some((task) => task.id === ownAll.id)).toBe(false);
    expect(keyTasks.some((task) => task.id === ownGroup.id)).toBe(false);
    expect(getTaskDetail(selectedAllowed.id, keyActor).id).toBe(selectedAllowed.id);
    expect(thrownError(() => getTaskDetail(adminAll.id, keyActor))).toBeInstanceOf(ApiError);
    expect(listTaskRuns(selectedAllowed.id, keyActor)[0].targets.map((target) => target.stackId))
      .toEqual(["tg-stack-alpha"]);
  });

  test("runner resolves group and all tasks with the task owner access", async () => {
    setRestrictedGrant(["tg-host-alpha"]);
    testDb.insert(schema.task).values({
      id: "tg-task-runner-owner",
      name: "Runner owner group",
      action: "update",
      enabled: true,
      targetMode: "group",
      excludeStackIds: "[]",
      includeUngrouped: false,
      scheduleKind: "cron",
      timezone: "UTC",
      cron: "0 4 * * *",
      updateOptions: "{}",
      createdBy: restrictedActor.name,
      createdById: restrictedActor.id,
    }).run();
    testDb.insert(schema.taskGroup).values([
      { id: "tg-runner-group-1", taskId: "tg-task-runner-owner", groupId: "tg-group-alpha", position: 0 },
      { id: "tg-runner-group-2", taskId: "tg-task-runner-owner", groupId: "tg-group-beta", position: 1 },
    ]).run();
    const ownerTask = taskRow("tg-task-runner-owner")!;
    const ownerRun = createTaskRun(ownerTask, { trigger: "schedule", actorName: "Scheduler" });
    await executeTaskRun(ownerRun.id);
    const ownerTargets = testDb.select().from(schema.taskRunTarget)
      .where(eq(schema.taskRunTarget.runId, ownerRun.id))
      .all();
    expect(ownerTargets).toHaveLength(1);
    expect(ownerTargets[0].stackId).toBe("tg-stack-alpha");
    expect(ownerTargets[0].status).toBe("skipped");
    expect(ownerTargets[0].error).toBe("Worker is offline.");
    const ownerRunAfter = testDb.select().from(schema.taskRun)
      .where(eq(schema.taskRun.id, ownerRun.id))
      .get();
    expect(ownerRunAfter?.status).toBe("skipped");
    expect(ownerRunAfter?.summary).toBe("1 skipped");

    testDb.insert(schema.task).values({
      id: "tg-task-runner-missing",
      name: "Runner missing owner",
      action: "update",
      enabled: true,
      targetMode: "all",
      excludeStackIds: "[]",
      includeUngrouped: false,
      scheduleKind: "cron",
      timezone: "UTC",
      cron: "0 4 * * *",
      updateOptions: "{}",
      createdBy: "Ghost",
      createdById: "ghost-user-missing",
    }).run();
    const missingTask = taskRow("tg-task-runner-missing")!;
    const missingRun = createTaskRun(missingTask, { trigger: "schedule", actorName: "Scheduler" });
    await executeTaskRun(missingRun.id);
    expect(testDb.select().from(schema.taskRunTarget)
      .where(eq(schema.taskRunTarget.runId, missingRun.id))
      .all()).toEqual([]);
    const missingRunAfter = testDb.select().from(schema.taskRun)
      .where(eq(schema.taskRun.id, missingRun.id))
      .get();
    expect(missingRunAfter?.status).toBe("skipped");
    expect(missingRunAfter?.summary).toBe("No targets resolved.");
  });

  test("group lifecycle warnings count omitted Cetus stacks on targeted hosts", () => {
    testDb.insert(schema.hostGroup).values({ id: "tg-group-cetus", name: "Group Cetus", position: 13 }).run();
    testDb.insert(schema.host).values({
      id: "tg-host-cetus",
      name: "Cetus Host",
      slug: "tg-host-cetus",
      kind: "worker",
      status: "online",
      groupId: "tg-group-cetus",
    }).run();
    testDb.insert(schema.stack).values({
      id: "tg-stack-cetus",
      hostId: "tg-host-cetus",
      name: "cetus-worker",
      dir: "/tmp/cetus-worker",
      projectName: "cetus-worker",
      displayName: "Cetus Worker",
      status: "running",
    }).run();
    try {
      const base = {
        name: "Group lifecycle",
        action: "restart",
        enabled: true,
        targetMode: "group",
        targets: [],
        excludeStackIds: [],
        groupIds: ["tg-group-cetus"],
        includeUngrouped: false,
        schedule: groupCron,
      };
      const lifecycle = previewTask(base, actor);
      expect(lifecycle.targets).toEqual([]);
      expect(lifecycle.warnings).toContain("1 Cetus stack excluded from group tasks.");

      const update = previewTask({ ...base, action: "update" }, actor);
      expect(update.targets.map((target) => target.stackId)).toEqual(["tg-stack-cetus"]);
    } finally {
      testDb.delete(schema.stack).where(eq(schema.stack.id, "tg-stack-cetus")).run();
      testDb.delete(schema.host).where(eq(schema.host.id, "tg-host-cetus")).run();
      testDb.delete(schema.hostGroup).where(eq(schema.hostGroup.id, "tg-group-cetus")).run();
    }
  });
});
