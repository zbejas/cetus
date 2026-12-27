import { afterAll, beforeEach, describe, expect, test, mock } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../db/schema.ts";
import { CREATE_SQL } from "../db/sql.ts";
import type { RemoteStackSnapshot } from "./remote.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cetus-identity-test-"));
const stacksDir = path.join(dataDir, "stacks");
fs.mkdirSync(stacksDir, { recursive: true });
const originalDataDir = process.env.CETUS_DATA_DIR;
const originalDbPath = process.env.CETUS_DB_PATH;
const originalAuthSecret = process.env.CETUS_AUTH_SECRET;
const originalStacksDir = process.env.CETUS_STACKS_DIR;
const originalSelfProject = process.env.CETUS_SELF_PROJECT;
process.env.CETUS_DATA_DIR = dataDir;
process.env.CETUS_DB_PATH = path.join(dataDir, "cetus.db");
process.env.CETUS_AUTH_SECRET = "test-secret";
process.env.CETUS_STACKS_DIR = stacksDir;
delete process.env.CETUS_SELF_PROJECT;

const sqlite = new Database(":memory:");
sqlite.exec("PRAGMA foreign_keys = ON;");
sqlite.exec(CREATE_SQL);
const testDb = drizzle(sqlite, { schema });

mock.module("../db/index.ts", () => ({
  db: testDb,
  sqlite,
  runDatabaseMaintenance: () => {},
}));

const selfContainerInfo = {
  containerId: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  imageRef: "ghcr.io/zbejas/cetus:latest",
  project: "manager-project",
  service: "cetus",
  workingDir: "/opt/stacks/working-dir-manager",
  role: "manager" as const,
};
mock.module("./selfContainer.ts", () => ({
  getSelfContainerInfo: async () => selfContainerInfo,
}));

const {
  findWorkerCetusStackRow,
  getStackRow,
  listStacks,
  reclassifyHostStacks,
  syncRemoteStacks,
} = await import("./stacks.ts");
const { enqueueUpdateQueue } = await import("./updateQueue.ts");
const { buildTaskTargetViews, resolveTaskTargetsDetailed } = await import("./taskTargets.ts");
const { validateTaskInput } = await import("./taskConfig.ts");
const { initializeSelfInfo, isCetusLifecycleStack, isSelfUpdateTarget } = await import("./selfInfo.ts");
const { isUpdateSweepEligible } = await import("./scheduler.ts");

function clearDb() {
  for (const table of [
    schema.updateQueue,
    schema.operation,
    schema.taskTarget,
    schema.task,
    schema.stack,
    schema.host,
    schema.setting,
  ]) {
    testDb.delete(table).run();
  }
}

function insertHost(input: {
  id: string;
  kind?: "local" | "worker";
  info?: Record<string, unknown>;
  groupId?: string | null;
  status?: "online" | "offline";
}) {
  testDb.insert(schema.host).values({
    id: input.id,
    name: input.id,
    slug: input.id,
    kind: input.kind ?? "worker",
    status: input.status ?? "online",
    groupId: input.groupId ?? null,
    info: JSON.stringify(input.info ?? {}),
    labels: "{}",
    lastSeenAt: new Date(),
    createdAt: new Date(),
  }).run();
}

function insertStack(input: {
  id: string;
  hostId: string;
  name: string;
  projectName?: string;
  dir?: string;
  cetusRole?: "manager" | "worker" | null;
  displayName?: string;
}) {
  testDb.insert(schema.stack).values({
    id: input.id,
    hostId: input.hostId,
    name: input.name,
    dir: input.dir ?? `/opt/stacks/${input.name}`,
    projectName: input.projectName ?? input.name,
    cetusRole: input.cetusRole ?? null,
    status: "running",
    displayName: input.displayName ?? input.name,
    updatedAt: new Date(),
  }).run();
}

function remoteService(overrides: Partial<RemoteStackSnapshot["services"][number]> = {}): RemoteStackSnapshot["services"][number] {
  return {
    name: "app",
    image: "nginx:alpine",
    state: "running",
    health: "none",
    status: "Up",
    ports: [],
    containerId: null,
    containerName: null,
    cpu: null,
    memoryUsed: null,
    memoryLimit: null,
    uptime: null,
    oneShot: false,
    ...overrides,
  };
}

function remoteSnapshot(overrides: Partial<RemoteStackSnapshot> & { name: string }): RemoteStackSnapshot {
  return {
    dir: `/opt/stacks/${overrides.name}`,
    composeFile: "compose.yaml",
    projectName: overrides.name,
    status: "running",
    compose: "services:\n  app:\n    image: nginx:alpine\n",
    env: "",
    services: [remoteService()],
    profiles: [],
    ...overrides,
  };
}

afterAll(() => {
  mock.restore();
  sqlite.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  for (const [key, value] of [
    ["CETUS_DATA_DIR", originalDataDir],
    ["CETUS_DB_PATH", originalDbPath],
    ["CETUS_AUTH_SECRET", originalAuthSecret],
    ["CETUS_STACKS_DIR", originalStacksDir],
    ["CETUS_SELF_PROJECT", originalSelfProject],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  clearDb();
  delete process.env.CETUS_SELF_PROJECT;
});

const workerDescriptor = {
  role: "worker",
  containerId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  projectName: "cetus",
  service: "cetus",
  workingDir: "/opt/stacks/cetus",
  imageRef: "registry.example/custom/cetus:nightly",
};

describe("Cetus stack role persistence", () => {
  test("classifies renamed worker stacks and clears stale roles on identity changes", () => {
    insertHost({ id: "worker-1", info: { cetusStack: workerDescriptor } });
    const active = remoteSnapshot({
      name: "cetus",
      projectName: "cetus",
      dir: "/opt/stacks/cetus",
      services: [{
        name: "cetus",
        image: "registry.example/custom/cetus:nightly",
        state: "exited",
        health: "none",
        status: "Exited",
        ports: [],
        containerId: null,
        containerName: null,
        cpu: null,
        memoryUsed: null,
        memoryLimit: null,
        uptime: null,
        oneShot: false,
      }],
    });
    const normal = remoteSnapshot({
      name: "media",
      projectName: "media",
      dir: "/opt/stacks/media",
      services: [{
        name: "app",
        image: "ghcr.io/zbejas/cetus:latest",
        state: "running",
        health: "none",
        status: "Up",
        ports: [],
        containerId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        containerName: "media-app-1",
        cpu: null,
        memoryUsed: null,
        memoryLimit: null,
        uptime: null,
        oneShot: false,
      }],
    });
    syncRemoteStacks("worker-1", [active, normal]);
    const rows = testDb.select().from(schema.stack).all();
    expect(rows.find((row) => row.name === "cetus")?.cetusRole).toBe("worker");
    expect(rows.find((row) => row.name === "media")?.cetusRole).toBeNull();

    syncRemoteStacks("worker-1", [{
      ...normal,
      name: "cetus",
      projectName: "other-project",
      dir: "/opt/stacks/other",
      services: [{
        name: "app",
        image: "ghcr.io/zbejas/cetus:latest",
        state: "running",
        health: "none",
        status: "Up",
        ports: [],
        containerId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        containerName: "cetus-app-1",
        cpu: null,
        memoryUsed: null,
        memoryLimit: null,
        uptime: null,
        oneShot: false,
      }],
      compose: "services:\n  app:\n    image: ghcr.io/zbejas/cetus:latest\n",
    }]);
    expect(testDb.select().from(schema.stack).all().find((row) => row.name === "cetus")?.cetusRole).toBeNull();
  });

  test("classifies remote stacks from cached compose markers without a descriptor", () => {
    insertHost({ id: "worker-old", info: {} });
    syncRemoteStacks("worker-old", [
      remoteSnapshot({
        name: "cetus",
        projectName: "custom-project",
        dir: "/opt/stacks/custom",
        compose: "services:\n  cetus:\n    image: registry.example/cetus:custom\n    environment:\n      CETUS_MODE: worker\n",
      }),
      remoteSnapshot({
        name: "cetus-ui",
        projectName: "cetus-ui",
        compose: "services:\n  app:\n    image: ghcr.io/zbejas/cetus:latest\n",
      }),
    ]);
    const rows = testDb.select().from(schema.stack).all();
    expect(rows.find((row) => row.name === "cetus")?.cetusRole).toBe("worker");
    expect(rows.find((row) => row.name === "cetus-ui")?.cetusRole).toBeNull();
    expect(findWorkerCetusStackRow("worker-old")?.name).toBe("cetus");
  });

  test("hello reclassification updates existing worker rows without waiting for a snapshot", () => {
    insertHost({ id: "worker-hello", info: {} });
    insertStack({ id: "s-cetus", hostId: "worker-hello", name: "renamed-cetus", projectName: "renamed-cetus" });
    insertStack({ id: "s-media", hostId: "worker-hello", name: "media", projectName: "media" });
    testDb.update(schema.host).set({
      info: JSON.stringify({ cetusStack: { ...workerDescriptor, projectName: "renamed-cetus", workingDir: "/opt/stacks/renamed-cetus" } }),
    }).where(eq(schema.host.id, "worker-hello")).run();
    const changed = reclassifyHostStacks("worker-hello");
    expect(changed).toBe(1);
    expect(getStackRow("s-cetus")?.cetusRole).toBe("worker");
    expect(getStackRow("s-media")?.cetusRole).toBeNull();
  });

  test("hello reclassification preserves marker-derived roles without cached snapshots", () => {
    insertHost({ id: "worker-marker", info: {} });
    const markerCompose = "services:\n  cetus:\n    image: registry.example/cetus:custom\n    environment:\n      CETUS_MODE: worker\n";
    syncRemoteStacks("worker-marker", [remoteSnapshot({
      name: "cetus",
      projectName: "custom",
      dir: "/opt/stacks/custom",
      compose: markerCompose,
    })]);
    const row = testDb.select().from(schema.stack).where(eq(schema.stack.hostId, "worker-marker")).get()!;
    expect(row.cetusRole).toBe("worker");

    expect(reclassifyHostStacks("worker-marker")).toBe(0);
    expect(getStackRow(row.id)?.cetusRole).toBe("worker");
    expect(findWorkerCetusStackRow("worker-marker")?.id).toBe(row.id);

    const changed = [remoteSnapshot({
      name: "cetus",
      projectName: "custom",
      dir: "/opt/stacks/custom",
      compose: "services:\n  cetus:\n    image: registry.example/cetus:custom\n",
    })];
    syncRemoteStacks("worker-marker", changed);
    expect(getStackRow(row.id)?.cetusRole).toBeNull();

    testDb.update(schema.stack).set({ cetusRole: "worker" }).where(eq(schema.stack.id, row.id)).run();
    expect(reclassifyHostStacks("worker-marker", changed)).toBe(1);
    expect(getStackRow(row.id)?.cetusRole).toBeNull();
  });

  test("hello reclassification preserves container-ID-only matches without services", () => {
    const containerId = workerDescriptor.containerId!;
    const cases = [
      { hostId: "worker-cid-full", descriptor: workerDescriptor },
      {
        hostId: "worker-cid-only",
        descriptor: {
          role: "worker" as const,
          containerId,
          projectName: null,
          service: null,
          workingDir: null,
          imageRef: null,
        },
      },
    ];
    for (const item of cases) {
      insertHost({ id: item.hostId, info: { cetusStack: item.descriptor } });
      syncRemoteStacks(item.hostId, [remoteSnapshot({
        name: "renamed",
        projectName: "other-project",
        dir: "/srv/other-project",
        compose: "services:\n  app:\n    image: nginx:alpine\n",
        services: [remoteService({ containerId, state: "exited", status: "Exited" })],
      })]);
      const row = testDb.select().from(schema.stack).where(eq(schema.stack.hostId, item.hostId)).get()!;
      expect(row.cetusRole).toBe("worker");
      expect(reclassifyHostStacks(item.hostId)).toBe(0);
      expect(getStackRow(row.id)?.cetusRole).toBe("worker");
    }
  });

  test("duplicate projectName with one container-ID match classifies only that stack", async () => {
    insertHost({ id: "worker-dup-cid", info: { cetusStack: workerDescriptor } });
    const duplicate = remoteSnapshot({
      name: "cetus",
      projectName: "cetus",
      dir: "/opt/stacks/cetus",
      services: [remoteService({ containerId: null, state: "exited", status: "Exited" })],
      compose: "services:\n  app:\n    image: nginx:alpine\n",
    });
    const real = remoteSnapshot({
      name: "runtime",
      projectName: "cetus",
      dir: "/srv/runtime",
      services: [remoteService({ containerId: workerDescriptor.containerId })],
      compose: "services:\n  cetus:\n    image: registry.example/custom/cetus:nightly\n",
    });
    syncRemoteStacks("worker-dup-cid", [duplicate, real]);
    const rows = testDb.select().from(schema.stack).where(eq(schema.stack.hostId, "worker-dup-cid")).all();
    expect(rows.find((row) => row.name === "runtime")?.cetusRole).toBe("worker");
    expect(rows.find((row) => row.name === "cetus")?.cetusRole).toBeNull();
    expect(findWorkerCetusStackRow("worker-dup-cid")?.name).toBe("runtime");
    const visible = (await listStacks("worker-dup-cid")).map((stack) => stack.name);
    expect(visible).toEqual(["cetus"]);

    syncRemoteStacks("worker-dup-cid", [real]);
    expect(findWorkerCetusStackRow("worker-dup-cid")?.name).toBe("runtime");
    expect(testDb.select().from(schema.stack).where(eq(schema.stack.hostId, "worker-dup-cid")).all().map((row) => row.name)).toEqual(["runtime"]);
    expect(getStackRow(rows.find((row) => row.name === "runtime")!.id)?.cetusRole).toBe("worker");
  });

  test("duplicate projectName stacks sharing a container ID classify the exact workingDir candidate", () => {
    const descriptor = {
      ...workerDescriptor,
      workingDir: "/opt/stacks/renamed",
    };
    insertHost({ id: "worker-dup-cid-dir", info: { cetusStack: descriptor } });
    const copy = remoteSnapshot({
      name: "cetus",
      projectName: "cetus",
      dir: "/opt/stacks/cetus",
      services: [remoteService({ name: "cetus", containerId: workerDescriptor.containerId })],
      compose: "services:\n  cetus:\n    image: registry.example/custom/cetus:nightly\n",
    });
    const real = remoteSnapshot({
      name: "renamed",
      projectName: "cetus",
      dir: "/opt/stacks/renamed",
      services: [remoteService({ name: "cetus", containerId: workerDescriptor.containerId })],
      compose: "services:\n  cetus:\n    image: registry.example/custom/cetus:nightly\n",
    });

    for (const snapshots of [[copy, real], [real, copy]]) {
      syncRemoteStacks("worker-dup-cid-dir", snapshots);
      const rows = testDb.select().from(schema.stack).where(eq(schema.stack.hostId, "worker-dup-cid-dir")).all();
      expect(rows.find((row) => row.name === "renamed")?.cetusRole).toBe("worker");
      expect(rows.find((row) => row.name === "cetus")?.cetusRole).toBeNull();
      expect(findWorkerCetusStackRow("worker-dup-cid-dir")?.name).toBe("renamed");
    }
  });

  test("duplicate projectName ties classify the best name or directory candidate", () => {
    insertHost({
      id: "worker-dup-name",
      info: { cetusStack: { ...workerDescriptor, workingDir: "/srv/self-dir" } },
    });
    const namedDuplicate = remoteSnapshot({
      name: "copy",
      projectName: "cetus",
      dir: "/opt/stacks/copy",
      services: [remoteService({ containerId: null, state: "exited", status: "Exited" })],
      compose: "services:\n  app:\n    image: nginx:alpine\n",
    });
    const namedReal = remoteSnapshot({
      name: "cetus",
      projectName: "cetus",
      dir: "/opt/stacks/real",
      services: [remoteService({ containerId: null, state: "exited", status: "Exited" })],
      compose: "services:\n  app:\n    image: nginx:alpine\n",
    });
    syncRemoteStacks("worker-dup-name", [namedDuplicate, namedReal]);
    const namedRows = testDb.select().from(schema.stack).where(eq(schema.stack.hostId, "worker-dup-name")).all();
    expect(namedRows.find((row) => row.name === "cetus")?.cetusRole).toBe("worker");
    expect(namedRows.find((row) => row.name === "copy")?.cetusRole).toBeNull();
    expect(findWorkerCetusStackRow("worker-dup-name")?.name).toBe("cetus");

    insertHost({
      id: "worker-dup-dir",
      info: {
        cetusStack: {
          ...workerDescriptor,
          projectName: "project",
          workingDir: "/opt/stacks/target",
        },
      },
    });
    const dirDuplicate = remoteSnapshot({
      name: "project",
      projectName: "project",
      dir: "/opt/stacks/copy",
      services: [remoteService({ containerId: null, state: "exited", status: "Exited" })],
      compose: "services:\n  app:\n    image: nginx:alpine\n",
    });
    const dirReal = remoteSnapshot({
      name: "renamed",
      projectName: "project",
      dir: "/opt/stacks/target",
      services: [remoteService({ containerId: null, state: "exited", status: "Exited" })],
      compose: "services:\n  app:\n    image: nginx:alpine\n",
    });
    syncRemoteStacks("worker-dup-dir", [dirDuplicate, dirReal]);
    const dirRows = testDb.select().from(schema.stack).where(eq(schema.stack.hostId, "worker-dup-dir")).all();
    expect(dirRows.find((row) => row.name === "renamed")?.cetusRole).toBe("worker");
    expect(dirRows.find((row) => row.name === "project")?.cetusRole).toBeNull();
    expect(findWorkerCetusStackRow("worker-dup-dir")?.name).toBe("renamed");

    syncRemoteStacks("worker-dup-dir", [dirReal]);
    expect(findWorkerCetusStackRow("worker-dup-dir")?.name).toBe("renamed");
    expect(testDb.select().from(schema.stack).where(eq(schema.stack.hostId, "worker-dup-dir")).all().map((row) => row.name)).toEqual(["renamed"]);
  });

  test("renamed worker stacks are hidden from lists, sweeps, queues, group lifecycle, and lifecycle tasks", async () => {
    insertHost({ id: "worker-2", info: { cetusStack: workerDescriptor }, groupId: null });
    insertStack({ id: "worker-cetus", hostId: "worker-2", name: "cetus", projectName: "cetus", cetusRole: "worker", displayName: "Cetus Worker" });
    insertStack({ id: "media", hostId: "worker-2", name: "media", projectName: "media", cetusRole: null, displayName: "Media" });

    const visible = (await listStacks()).map((stack) => stack.name);
    expect(visible).not.toContain("cetus");
    expect(visible).toContain("media");

    insertHost({ id: "host-local", kind: "local", info: {} });
    insertStack({ id: "manager-cetus", hostId: "host-local", name: "cetus", projectName: "cetus", cetusRole: "manager", displayName: "Cetus Manager" });

    const workerRow = getStackRow("worker-cetus")!;
    expect(isUpdateSweepEligible(workerRow)).toBe(false);
    expect(isUpdateSweepEligible(getStackRow("media")!)).toBe(true);
    expect(isUpdateSweepEligible({
      id: "manager-cetus",
      status: "running",
      name: "cetus",
      projectName: "cetus",
      cetusRole: "manager",
    })).toBe(true);

    const enqueued = enqueueUpdateQueue({
      stacks: [{ stackId: "worker-cetus", config: {
        healthCheck: true,
        rollback: true,
        healthGraceSeconds: 90,
        respectUpdateLabels: true,
        excludeServices: [],
      } }],
      actorName: "Test",
      trigger: "bulk",
    });
    expect(enqueued.ids).toEqual([]);
    expect(enqueued.skipped).toEqual(["worker-cetus"]);
    expect(findWorkerCetusStackRow("worker-2")?.id).toBe("worker-cetus");

    expect(isCetusLifecycleStack(workerRow)).toBe(true);
    expect(isCetusLifecycleStack(getStackRow("manager-cetus")!)).toBe(true);
    expect(isCetusLifecycleStack(getStackRow("media")!)).toBe(false);

    const hosts = [
      { id: "worker-2", name: "worker-2", kind: "worker" as const, status: "online", groupId: null },
      { id: "host-local", name: "core", kind: "local" as const, status: "online", groupId: null },
    ];
    const targetStacks = testDb.select().from(schema.stack).all().map((row) => ({
      id: row.id,
      hostId: row.hostId,
      name: row.name,
      projectName: row.projectName,
      cetusRole: row.cetusRole,
      displayName: row.displayName ?? row.name,
      status: row.status,
    }));
    const lifecycleViews = buildTaskTargetViews({
      task: {
        action: "restart",
        targetMode: "all",
        excludeStackIds: [],
        updateOptions: null,
      },
      savedTargets: [],
      stacks: targetStacks,
      hosts,
    });
    expect(lifecycleViews.map((view) => view.stackId)).toEqual(["media"]);
    const updateViews = buildTaskTargetViews({
      task: {
        action: "update",
        targetMode: "all",
        excludeStackIds: [],
        updateOptions: {
          onlyWhenUpdateAvailable: true,
          healthCheck: true,
          rollback: true,
          healthGraceSeconds: 90,
          respectUpdateLabels: true,
          excludeServices: [],
        },
      },
      savedTargets: [],
      stacks: targetStacks,
      hosts,
    });
    expect(updateViews.map((view) => view.stackId).sort()).toEqual(["manager-cetus", "media", "worker-cetus"]);

    expect(() => validateTaskInput({
      name: "Stop worker",
      action: "restart",
      enabled: true,
      targetMode: "selected",
      targets: [{ stackId: "worker-cetus" }],
      excludeStackIds: [],
      schedule: { kind: "cron", timezone: "UTC", cron: "0 4 * * *" },
    }, {
      lookupStack: (id) => getStackRow(id),
    })).toThrow("Lifecycle tasks cannot target the Cetus manager or a Cetus worker stack.");
  });

  test("local manager identity protects and routes the renamed manager stack", () => {
    process.env.CETUS_SELF_PROJECT = "cetus";
    insertHost({ id: "host-local", kind: "local", info: {} });
    const dir = path.join(stacksDir, "cetus");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "compose.yaml"), "services:\n  cetus:\n    image: ghcr.io/zbejas/cetus:latest\n");
    insertStack({
      id: "manager-stack",
      hostId: "host-local",
      name: "cetus",
      projectName: "cetus",
      dir,
    });
    expect(reclassifyHostStacks("host-local")).toBe(1);
    const managerRow = getStackRow("manager-stack")!;
    expect(managerRow.cetusRole).toBe("manager");
    expect(isSelfUpdateTarget(managerRow)).toBe(true);
    expect(isCetusLifecycleStack(managerRow)).toBe(true);
    expect(isUpdateSweepEligible(managerRow)).toBe(true);

    testDb.update(schema.stack).set({
      name: "unrelated",
      projectName: "unrelated",
      dir: path.join(stacksDir, "unrelated"),
    }).where(eq(schema.stack.id, "manager-stack")).run();
    const unrelatedDir = path.join(stacksDir, "unrelated");
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(path.join(unrelatedDir, "compose.yaml"), "services:\n  app:\n    image: ghcr.io/zbejas/cetus:latest\n");
    expect(reclassifyHostStacks("host-local")).toBe(1);
    const unrelated = getStackRow("manager-stack")!;
    expect(unrelated.cetusRole).toBeNull();
    expect(isSelfUpdateTarget(unrelated)).toBe(false);
    expect(isCetusLifecycleStack(unrelated)).toBe(false);
  });

  test("lifecycle protection honors self workingDir when CETUS_SELF_PROJECT names another project", async () => {
    process.env.CETUS_SELF_PROJECT = "another-project";
    await initializeSelfInfo();
    insertHost({ id: "host-local", kind: "local", info: {} });
    insertStack({
      id: "manager-by-dir",
      hostId: "host-local",
      name: "renamed-manager",
      projectName: "other-project",
      dir: selfContainerInfo.workingDir,
      cetusRole: null,
    });
    insertStack({
      id: "normal-local",
      hostId: "host-local",
      name: "arrs",
      projectName: "arrs",
      dir: "/opt/stacks/arrs",
      cetusRole: null,
    });
    const managerRow = getStackRow("manager-by-dir")!;
    expect(isSelfUpdateTarget(managerRow)).toBe(true);
    expect(isCetusLifecycleStack(managerRow)).toBe(true);
    expect(isCetusLifecycleStack(getStackRow("normal-local")!)).toBe(false);

    const resolution = resolveTaskTargetsDetailed({
      action: "restart",
      targetMode: "all",
      excludeStackIds: [],
      updateOptions: null,
    }, []);
    expect(resolution.targets.map((view) => view.stackId)).toEqual(["normal-local"]);

    expect(() => validateTaskInput({
      name: "Restart manager",
      action: "restart",
      enabled: true,
      targetMode: "selected",
      targets: [{ stackId: "custom-manager" }],
      excludeStackIds: [],
      schedule: { kind: "cron", timezone: "UTC", cron: "0 4 * * *" },
    }, {
      lookupStack: (id) => id === "custom-manager"
        ? {
            id,
            hostId: "host-local",
            name: "renamed-manager",
            projectName: "other-project",
            dir: selfContainerInfo.workingDir,
          }
        : getStackRow(id),
    })).toThrow("Lifecycle tasks cannot target the Cetus manager or a Cetus worker stack.");
  });

  test("task preview and warnings match lifecycle protection for workingDir-classified manager stacks", async () => {
    await initializeSelfInfo();
    insertHost({ id: "host-local", kind: "local", info: {} });
    insertStack({
      id: "manager-by-dir",
      hostId: "host-local",
      name: "renamed-manager",
      projectName: "other-project",
      dir: selfContainerInfo.workingDir,
      cetusRole: null,
    });
    insertStack({
      id: "normal-local",
      hostId: "host-local",
      name: "arrs",
      projectName: "arrs",
      dir: "/opt/stacks/arrs",
      cetusRole: null,
    });
    const managerRow = getStackRow("manager-by-dir")!;
    expect(isCetusLifecycleStack(managerRow)).toBe(true);
    const resolution = resolveTaskTargetsDetailed({
      action: "restart",
      targetMode: "all",
      excludeStackIds: [],
      updateOptions: null,
    }, []);
    expect(resolution.targets.map((view) => view.stackId)).toEqual(["normal-local"]);
    expect(resolution.warnings).toContain("1 Cetus stack excluded from all-stack tasks.");
  });
});
