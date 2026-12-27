import { afterAll, beforeEach, describe, expect, test, mock } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { Actor } from "@shared/types.ts";
import { ApiError } from "./errors.ts";
import * as schema from "../db/schema.ts";
import { CREATE_SQL } from "../db/sql.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cetus-host-groups-test-"));
const originalDataDir = process.env.CETUS_DATA_DIR;
const originalDbPath = process.env.CETUS_DB_PATH;
const originalAuthSecret = process.env.CETUS_AUTH_SECRET;
const originalStacksDir = process.env.CETUS_STACKS_DIR;
process.env.CETUS_DATA_DIR = dataDir;
process.env.CETUS_DB_PATH = path.join(dataDir, "cetus.db");
process.env.CETUS_AUTH_SECRET = "test-secret";
process.env.CETUS_STACKS_DIR = path.join(dataDir, "stacks");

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
  createHostGroup,
  deleteHostGroup,
  getHostGroupRow,
  hostGroupImpact,
  hostIdsForGroup,
  listHostGroups,
  reorderHostGroups,
  setHostGroup,
  updateHostGroup,
  validateGroupIds,
} = await import("./hostGroups.ts");
const {
  actorCanTarget,
  createApiKey,
  filterAuditForAccess,
  filterHostsForAccess,
  filterStacksForAccess,
  getActorAccess,
  getTaskOwnerAccess,
  getUserGrantSummary,
  setUserGrants,
} = await import("./security.ts");
const {
  buildDockerConfigForHost,
  createRegistryCredential,
  listRegistryCredentials,
  updateRegistryCredential,
} = await import("./registries.ts");
const {
  getUserPalette,
  getUserUiPreferences,
  setUserPalette,
  setUserUiPreferences,
} = await import("./preferences.ts");
const { getHostRow, hostRowToSummary } = await import("./hosts.ts");

function clearDb() {
  for (const table of [
    schema.taskRunTarget,
    schema.taskRun,
    schema.taskTarget,
    schema.taskGroup,
    schema.task,
    schema.updateQueue,
    schema.operation,
    schema.auditLog,
    schema.snapshot,
    schema.stack,
    schema.hostCredential,
    schema.host,
    schema.hostGroup,
    schema.registryCredential,
    schema.apiKey,
    schema.userGrant,
    schema.userPreference,
    schema.user,
    schema.setting,
  ]) {
    testDb.delete(table).run();
  }
}

function insertHost(
  id: string,
  options: { groupId?: string | null; status?: "online" | "offline" | "degraded"; kind?: "local" | "worker"; name?: string } = {},
) {
  testDb.insert(schema.host).values({
    id,
    name: options.name ?? id,
    slug: id,
    kind: options.kind ?? "worker",
    status: options.status ?? "online",
    groupId: options.groupId ?? null,
    info: "{}",
    labels: "{}",
    lastSeenAt: new Date(),
    createdAt: new Date(),
  }).run();
}

function insertStack(id: string, hostId: string, options: { name?: string; status?: "running" | "stopped" | "partial" } = {}) {
  testDb.insert(schema.stack).values({
    id,
    hostId,
    name: options.name ?? id,
    dir: `/tmp/${id}`,
    projectName: id,
    status: options.status ?? "running",
    displayName: options.name ?? id,
    updatedAt: new Date(),
  }).run();
}

function insertUser(id: string, role: "admin" | "operator" | "viewer" = "viewer") {
  testDb.insert(schema.user).values({
    id,
    name: id,
    email: `${id}@example.test`,
    role,
    createdAt: new Date(),
    updatedAt: new Date(),
  }).run();
}

function insertTask(id: string, createdById?: string | null) {
  testDb.insert(schema.task).values({
    id,
    name: id,
    action: "stop",
    enabled: true,
    targetMode: "group",
    scheduleKind: "cron",
    timezone: "UTC",
    cron: "0 4 * * *",
    createdBy: "tester",
    createdById: createdById ?? null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }).run();
}

function keyActor(id: string, scopes: string[] = ["stacks:read"]): Actor {
  return { type: "key", id, keyId: id, name: id, role: "key", scopes };
}

beforeEach(() => {
  clearDb();
});

afterAll(() => {
  mock.restore();
  if (originalDataDir === undefined) delete process.env.CETUS_DATA_DIR;
  else process.env.CETUS_DATA_DIR = originalDataDir;
  if (originalDbPath === undefined) delete process.env.CETUS_DB_PATH;
  else process.env.CETUS_DB_PATH = originalDbPath;
  if (originalAuthSecret === undefined) delete process.env.CETUS_AUTH_SECRET;
  else process.env.CETUS_AUTH_SECRET = originalAuthSecret;
  if (originalStacksDir === undefined) delete process.env.CETUS_STACKS_DIR;
  else process.env.CETUS_STACKS_DIR = originalStacksDir;
});

describe("host group CRUD and ordering", () => {
  test("creates, validates, updates, and reorders groups", () => {
    const first = createHostGroup({ name: "  Media  " });
    expect(first.name).toBe("Media");
    expect(first.color).toBe("glacier");
    expect(first.position).toBe(0);
    expect(first.hostCount).toBe(0);

    const second = createHostGroup({ name: "Apps", color: "ember" });
    expect(second.position).toBe(1);
    expect(second.color).toBe("ember");

    expect(() => createHostGroup({ name: "media" })).toThrow(ApiError);
    expect(() => createHostGroup({ name: "" })).toThrow(ApiError);
    expect(() => createHostGroup({ name: "x".repeat(81) })).toThrow(ApiError);
    expect(() => createHostGroup({ name: "Bad color", color: "red" as any })).toThrow(ApiError);
    expect(() => createHostGroup({ name: "Bad position", position: -1 })).toThrow(ApiError);

    const updated = updateHostGroup(first.id, { name: "Media 2", color: "iris" });
    expect(updated.name).toBe("Media 2");
    expect(updated.color).toBe("iris");
    expect(updated.position).toBe(0);

    const reordered = reorderHostGroups([second.id, first.id]);
    expect(reordered.map((group) => group.id)).toEqual([second.id, first.id]);
    expect(reordered.map((group) => group.position)).toEqual([0, 1]);
    expect(() => reorderHostGroups([first.id])).toThrow(ApiError);
    expect(() => reorderHostGroups([first.id, first.id])).toThrow(ApiError);
  });

  test("assigns hosts, returns group fields on host summaries, and resolves group host ids", async () => {
    const group = createHostGroup({ name: "Media" });
    insertHost("host-a");
    insertHost("host-b");

    const summary = await setHostGroup("host-a", group.id);
    expect(summary.groupId).toBe(group.id);
    expect(summary.groupName).toBe("Media");
    expect(summary.groupColor).toBe("glacier");

    const row = getHostRow("host-a")!;
    expect(hostRowToSummary(row)).toMatchObject({
      groupId: group.id,
      groupName: "Media",
      groupColor: "glacier",
    });
    expect(hostIdsForGroup(group.id)).toEqual(["host-a"]);
    expect(hostIdsForGroup("ungrouped")).toEqual(["host-b"]);
    expect(hostIdsForGroup("missing-group")).toBeNull();

    await expect(setHostGroup("missing-host", group.id)).rejects.toBeInstanceOf(ApiError);
    await expect(setHostGroup("host-a", "missing-group")).rejects.toBeInstanceOf(ApiError);

    const ungrouped = await setHostGroup("host-a", null);
    expect(ungrouped.groupId).toBeNull();
    expect(ungrouped.groupName).toBeNull();
  });

  test("validates group id lists with dedupe and stable error codes", () => {
    const group = createHostGroup({ name: "Media" });
    expect(validateGroupIds([group.id, group.id])).toEqual([group.id]);

    let error: unknown = null;
    try {
      validateGroupIds(["missing"]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error("expected ApiError");
    expect(error.status).toBe(422);
    expect(error.code).toBe("group_unknown");

    error = null;
    try {
      validateGroupIds(["missing"], "group_target_unknown");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error("expected ApiError");
    expect(error.code).toBe("group_target_unknown");
  });

  test("lists groups with access-aware counts and omits empty groups for restricted viewers", () => {
    const g1 = createHostGroup({ name: "Alpha" });
    const g2 = createHostGroup({ name: "Beta" });
    const empty = createHostGroup({ name: "Empty" });
    insertHost("host-a", { groupId: g1.id, status: "online" });
    insertHost("host-b", { groupId: g2.id, status: "offline" });
    insertStack("stack-a", "host-a", { status: "running" });
    insertStack("stack-b", "host-b", { status: "stopped" });

    const all = listHostGroups();
    expect(all.map((group) => group.id)).toEqual([g1.id, g2.id, empty.id]);
    expect(all[0]).toMatchObject({ hostCount: 1, onlineHosts: 1, stackCount: 1, runningStacks: 1 });
    expect(all[1]).toMatchObject({ hostCount: 1, onlineHosts: 0, stackCount: 1, runningStacks: 0 });

    const access = {
      kind: "key" as const,
      restricted: true,
      hostRestricted: true,
      stackRestricted: false,
      allowedHostIds: ["host-a"],
      allowedStackIds: [],
    };
    const visible = listHostGroups(access);
    expect(visible.map((group) => group.id)).toEqual([g1.id]);
    expect(visible[0]).toMatchObject({ hostCount: 1, stackCount: 1 });
  });
});

describe("host group impact and deletion", () => {
  test("reports impact and strips references on delete", async () => {
    const group = createHostGroup({ name: "Delete me" });
    const keep = createHostGroup({ name: "Keep me" });
    insertHost("host-a", { groupId: group.id });
    insertHost("host-b", { groupId: keep.id });
    insertStack("stack-a", "host-a");
    insertTask("task-a");
    testDb.insert(schema.taskGroup).values({ id: "tg-1", taskId: "task-a", groupId: group.id, position: 0 }).run();
    testDb.insert(schema.taskGroup).values({ id: "tg-2", taskId: "task-a", groupId: keep.id, position: 1 }).run();
    const key = createApiKey({
      name: "key",
      scopes: ["stacks:read"],
      groupIds: [group.id, keep.id],
      createdBy: "tester",
    });
    const credential = createRegistryCredential({
      registry: "ghcr.io",
      username: "user",
      secret: "secret",
      groupIds: [group.id, keep.id],
    });
    insertUser("user-a");
    setUserGrants("user-a", { groupIds: [group.id, keep.id] });

    const impact = hostGroupImpact(group.id);
    expect(impact).toEqual({
      hosts: 1,
      stacks: 1,
      tasks: 1,
      keys: 1,
      registryCredentials: 1,
      users: 1,
    });

    const result = deleteHostGroup(group.id);
    expect(result.ok).toBe(true);
    expect(result.impact).toEqual(impact);
    expect(getHostGroupRow(group.id)).toBeNull();
    expect(getHostRow("host-a")?.groupId).toBeNull();
    expect(getHostRow("host-b")?.groupId).toBe(keep.id);

    const keyRow = testDb.select().from(schema.apiKey).all().find((row) => row.id === key.summary.id);
    expect(JSON.parse(keyRow!.groupIds)).toEqual([keep.id]);
    const registryRow = testDb.select().from(schema.registryCredential).all().find((row) => row.id === credential.id);
    expect(JSON.parse(registryRow!.groupIds)).toEqual([keep.id]);
    expect(getUserGrantSummary("user-a").groupIds).toEqual([keep.id]);

    const taskGroups = testDb.select().from(schema.taskGroup).all();
    expect(taskGroups.map((row) => row.groupId)).toEqual([keep.id]);
  });

  test("does not widen a last-scope key or user grant when the last group empties or is deleted", async () => {
    const group = createHostGroup({ name: "Only scope" });
    insertHost("host-a", { groupId: group.id });
    insertUser("user-only");
    const key = createApiKey({
      name: "only group key",
      scopes: ["stacks:read"],
      groupIds: [group.id],
      createdBy: "tester",
    });
    setUserGrants("user-only", { groupIds: [group.id] });
    const keyActorValue = keyActor(key.summary.id);
    const userActor: Actor = { type: "user", id: "user-only", name: "Only", role: "viewer", scopes: ["stacks:read"] };

    await setHostGroup("host-a", null);
    expect(getActorAccess(keyActorValue)).toMatchObject({
      restricted: true,
      hostRestricted: true,
      allowedHostIds: [],
    });
    expect(filterHostsForAccess(getActorAccess(keyActorValue), [{ id: "host-a" }])).toEqual([]);
    expect(getActorAccess(userActor)).toMatchObject({
      restricted: true,
      allowedHostIds: [],
      allowedStackIds: [],
    });

    await setHostGroup("host-a", group.id);
    deleteHostGroup(group.id);
    const keyRow = testDb.select().from(schema.apiKey).all().find((row) => row.id === key.summary.id);
    expect(JSON.parse(keyRow!.groupIds)).toEqual([group.id]);
    expect(getActorAccess(keyActorValue)).toMatchObject({ restricted: true, allowedHostIds: [] });
    expect(getUserGrantSummary("user-only").restricted).toBe(true);
    expect(getActorAccess(userActor)).toMatchObject({ restricted: true, allowedHostIds: [], allowedStackIds: [] });
  });
});

describe("unified actor access", () => {
  test("API keys expand host groups live and keep host and stack dimensions ANDed", async () => {
    const g1 = createHostGroup({ name: "Alpha" });
    const g2 = createHostGroup({ name: "Beta" });
    insertHost("host-a", { groupId: g1.id });
    insertHost("host-b", { groupId: g2.id });
    insertStack("stack-a", "host-a");
    insertStack("stack-b", "host-b");

    const groupKey = createApiKey({
      name: "group key",
      scopes: ["stacks:read"],
      groupIds: [g1.id],
      createdBy: "tester",
    });
    const groupActor = keyActor(groupKey.summary.id);
    const groupAccess = getActorAccess(groupActor);
    expect(groupAccess).toMatchObject({
      kind: "key",
      restricted: true,
      hostRestricted: true,
      stackRestricted: false,
      allowedHostIds: ["host-a"],
      allowedStackIds: [],
    });
    expect(actorCanTarget(groupActor, { hostId: "host-a", stackId: "stack-a" })).toBe(true);
    expect(actorCanTarget(groupActor, { hostId: "host-b", stackId: "stack-b" })).toBe(false);

    await setHostGroup("host-b", g1.id);
    expect(getActorAccess(groupActor).allowedHostIds).toEqual(expect.arrayContaining(["host-a", "host-b"]));

    const bothKey = createApiKey({
      name: "both key",
      scopes: ["stacks:read"],
      hostIds: ["host-a"],
      stackIds: ["stack-b"],
      createdBy: "tester",
    });
    const bothActor = keyActor(bothKey.summary.id);
    const bothAccess = getActorAccess(bothActor);
    expect(bothAccess.hostRestricted).toBe(true);
    expect(bothAccess.stackRestricted).toBe(true);
    expect(actorCanTarget(bothActor, { hostId: "host-a", stackId: "stack-a" })).toBe(false);
    expect(actorCanTarget(bothActor, { hostId: "host-b", stackId: "stack-b" })).toBe(false);
    expect(actorCanTarget(bothActor, { hostId: "host-a", stackId: "stack-b" })).toBe(true);
  });

  test("user grants build a union allow-list and admins bypass grants", () => {
    const g1 = createHostGroup({ name: "Alpha" });
    insertHost("host-a", { groupId: g1.id });
    insertHost("host-b", { groupId: null });
    insertHost("host-c", { groupId: null });
    insertStack("stack-a", "host-a");
    insertStack("stack-b", "host-b");
    insertStack("stack-c", "host-c");
    insertStack("stack-d", "host-b");

    insertUser("user-none");
    insertUser("user-grants");
    insertUser("user-admin", "admin");
    setUserGrants("user-grants", {
      hostIds: ["host-c"],
      stackIds: ["stack-b"],
      groupIds: [g1.id],
    });
    setUserGrants("user-admin", { hostIds: ["host-b"] });

    const noneActor: Actor = { type: "user", id: "user-none", name: "None", role: "viewer", scopes: ["stacks:read"] };
    expect(getActorAccess(noneActor)).toMatchObject({
      kind: "unrestricted",
      restricted: false,
      allowedHostIds: [],
      allowedStackIds: [],
    });

    const grantActor: Actor = { type: "user", id: "user-grants", name: "Grants", role: "viewer", scopes: ["stacks:read"] };
    const grantAccess = getActorAccess(grantActor);
    expect(grantAccess.kind).toBe("user");
    expect(grantAccess.restricted).toBe(true);
    expect(grantAccess.hostRestricted).toBe(true);
    expect(grantAccess.stackRestricted).toBe(true);
    expect(grantAccess.allowedHostIds.sort()).toEqual(["host-a", "host-c"]);
    expect(grantAccess.allowedStackIds.sort()).toEqual(["stack-a", "stack-b", "stack-c"]);
    expect(actorCanTarget(grantActor, { hostId: "host-a", stackId: "stack-a" })).toBe(true);
    expect(actorCanTarget(grantActor, { hostId: "host-b", stackId: "stack-b" })).toBe(true);
    expect(actorCanTarget(grantActor, { hostId: "host-b", stackId: "stack-d" })).toBe(false);
    expect(actorCanTarget(grantActor, { hostId: "host-a", stackId: null })).toBe(true);
    expect(actorCanTarget(grantActor, { hostId: "host-b", stackId: null })).toBe(false);

    const adminActor: Actor = { type: "user", id: "user-admin", name: "Admin", role: "admin", scopes: ["*"] };
    expect(getActorAccess(adminActor)).toMatchObject({ kind: "unrestricted", restricted: false });

    expect(getTaskOwnerAccess(null)).toMatchObject({ kind: "unrestricted", restricted: false });
    expect(getTaskOwnerAccess("user-admin")).toMatchObject({ kind: "unrestricted", restricted: false });
    expect(getTaskOwnerAccess("user-none")).toMatchObject({ kind: "unrestricted", restricted: false });
    const ownerAccess = getTaskOwnerAccess("user-grants");
    expect(ownerAccess).toMatchObject({ kind: "user", restricted: true });
    expect([...ownerAccess.allowedHostIds].sort()).toEqual(["host-a", "host-c"]);
    expect([...ownerAccess.allowedStackIds].sort()).toEqual(["stack-a", "stack-b", "stack-c"]);
    expect(getTaskOwnerAccess("deleted-user")).toMatchObject({
      kind: "user",
      restricted: true,
      hostRestricted: true,
      stackRestricted: true,
      allowedHostIds: [],
      allowedStackIds: [],
    });
  });

  test("filters are consistent with actor access rules", () => {
    insertHost("host-a");
    insertHost("host-b");
    insertHost("host-c");
    insertStack("stack-a", "host-a");
    insertStack("stack-b", "host-b");
    insertStack("stack-c", "host-c");
    const hosts = [{ id: "host-a" }, { id: "host-b" }, { id: "host-c" }];
    const stacks = [
      { id: "stack-a", hostId: "host-a" },
      { id: "stack-b", hostId: "host-b" },
      { id: "stack-c", hostId: "host-c" },
    ];
    const audit = [
      { id: "a1", hostId: "host-a", stackId: null },
      { id: "a2", hostId: "host-b", stackId: "stack-b" },
      { id: "a3", hostId: "host-b", stackId: null },
      { id: "a4", hostId: null, stackId: "stack-c" },
      { id: "a5", hostId: null, stackId: null },
    ];

    const keyAccess = {
      kind: "key" as const,
      restricted: true,
      hostRestricted: true,
      stackRestricted: true,
      allowedHostIds: ["host-a"],
      allowedStackIds: ["stack-a", "stack-c"],
    };
    expect(filterHostsForAccess(keyAccess, hosts).map((row) => row.id)).toEqual(["host-a"]);
    expect(filterStacksForAccess(keyAccess, stacks).map((row) => row.id)).toEqual(["stack-a"]);
    expect(filterAuditForAccess(keyAccess, audit).map((row) => row.id)).toEqual(["a1", "a4", "a5"]);

    const userAccess = {
      kind: "user" as const,
      restricted: true,
      hostRestricted: true,
      stackRestricted: true,
      allowedHostIds: ["host-a", "host-c"],
      allowedStackIds: ["stack-b", "stack-a", "stack-c"],
    };
    expect(filterHostsForAccess(userAccess, hosts).map((row) => row.id)).toEqual(["host-a", "host-c"]);
    expect(filterStacksForAccess(userAccess, stacks).map((row) => row.id)).toEqual(["stack-a", "stack-b", "stack-c"]);
    expect(filterAuditForAccess(userAccess, audit).map((row) => row.id)).toEqual(["a1", "a2", "a4"]);
  });
});

describe("registry credential groups", () => {
  test("expands group hosts, resyncs on assignment, and checks effective overlaps", async () => {
    const group = createHostGroup({ name: "Registry group" });
    const emptyGroup = createHostGroup({ name: "Empty group" });
    insertHost("host-r1", { groupId: group.id, name: "r1" });
    insertHost("host-r2", { groupId: group.id, name: "r2" });
    insertHost("host-r3", { name: "r3" });

    const credential = createRegistryCredential({
      registry: "ghcr.io",
      username: "user",
      secret: "secret",
      groupIds: [group.id],
    });
    expect(credential.hostIds).toEqual([]);
    expect(credential.groupIds).toEqual([group.id]);
    expect(credential.groups).toEqual([{ id: group.id, name: "Registry group", color: "glacier" }]);
    expect(credential.hosts.map((host) => host.id)).toEqual(["host-r1", "host-r2"]);
    expect(buildDockerConfigForHost("host-r1").auths["ghcr.io"]?.auth).toBe(Buffer.from("user:secret").toString("base64"));
    expect(buildDockerConfigForHost("host-r3").auths).toEqual({});

    await setHostGroup("host-r3", group.id);
    expect(buildDockerConfigForHost("host-r3").auths["ghcr.io"]?.auth).toBe(Buffer.from("user:secret").toString("base64"));
    const refreshed = listRegistryCredentials().find((entry) => entry.id === credential.id)!;
    expect(refreshed.hosts.map((host) => host.id)).toEqual(["host-r1", "host-r2", "host-r3"]);

    expect(() => createRegistryCredential({
      registry: "ghcr.io",
      username: "other",
      secret: "secret",
      hostIds: ["host-r1"],
    })).toThrow(ApiError);
    expect(() => createRegistryCredential({
      registry: "quay.io",
      username: "other",
      secret: "secret",
      hostIds: [],
      groupIds: [],
    })).toThrow(ApiError);

    const emptyCredential = createRegistryCredential({
      registry: "ghcr.io",
      username: "other",
      secret: "secret",
      groupIds: [emptyGroup.id],
    });
    expect(emptyCredential.hosts).toEqual([]);

    const narrowed = updateRegistryCredential(credential.id, { hostIds: ["host-r1"], groupIds: [] });
    expect(narrowed.hostIds).toEqual(["host-r1"]);
    expect(narrowed.groupIds).toEqual([]);
    expect(narrowed.hosts.map((host) => host.id)).toEqual(["host-r1"]);
    expect(buildDockerConfigForHost("host-r2").auths).toEqual({});
  });
});

describe("user UI preferences", () => {
  test("merges UI preferences and preserves them when clearing the palette", () => {
    insertUser("pref-user");
    setUserPalette("pref-user", "iris");
    expect(getUserPalette("pref-user")).toBe("iris");

    const merged = setUserUiPreferences("pref-user", {
      stacksGrouped: false,
      collapsedHostGroups: ["group-a", "group-a"],
    });
    expect(merged).toEqual({
      stacksGrouped: false,
      collapsedStackGroups: [],
      collapsedOverviewGroups: [],
      collapsedHostGroups: ["group-a"],
    });
    expect(getUserPalette("pref-user")).toBe("iris");

    const second = setUserUiPreferences("pref-user", { collapsedStackGroups: ["group-b"] });
    expect(second.stacksGrouped).toBe(false);
    expect(second.collapsedHostGroups).toEqual(["group-a"]);
    expect(second.collapsedStackGroups).toEqual(["group-b"]);
    expect(getUserUiPreferences("pref-user")).toEqual(second);

    setUserPalette("pref-user", null);
    expect(getUserPalette("pref-user")).toBeNull();
    expect(getUserUiPreferences("pref-user")).toEqual(second);

    expect(() => setUserUiPreferences("pref-user", { stacksGrouped: "yes" as any })).toThrow(ApiError);
  });
});
