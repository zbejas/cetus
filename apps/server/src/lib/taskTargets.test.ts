import { describe, expect, test } from "bun:test";
import { DEFAULT_TASK_UPDATE_OPTIONS } from "@shared/tasks.ts";
import type { ActorAccess } from "./security.ts";
import type { TaskTargetHost, TaskTargetStack } from "./taskTargets.ts";
import { buildTaskTargetViews, taskTargetWarnings } from "./taskTargets.ts";

const hosts: TaskTargetHost[] = [
  { id: "host-local", name: "core", kind: "local", status: "online", groupId: null },
  { id: "host-worker", name: "lxc-media", kind: "worker", status: "online", groupId: "group-media" },
];

const stacks: TaskTargetStack[] = [
  { id: "a", hostId: "host-local", name: "arrs", projectName: "arrs", displayName: "Arrs", status: "running" },
  { id: "b", hostId: "host-worker", name: "media", projectName: "media", displayName: "Media", status: "stopped" },
  { id: "cetus-worker", hostId: "host-worker", name: "cetus-worker", projectName: "cetus-worker", displayName: "Cetus Worker", status: "running" },
  { id: "excluded", hostId: "host-local", name: "spare", projectName: "spare", displayName: "Spare", status: "unknown" },
];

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

function task(overrides: Partial<Parameters<typeof buildTaskTargetViews>[0]["task"]> = {}) {
  return {
    action: "update" as const,
    targetMode: "all" as const,
    excludeStackIds: [] as string[],
    updateOptions: { ...DEFAULT_TASK_UPDATE_OPTIONS, excludeServices: ["gluetun"] },
    ...overrides,
  };
}

describe("task target resolution", () => {
  test("all mode update lists live stacks by display name, including Cetus", () => {
    const updateTask = task({ excludeStackIds: ["excluded"] });
    const views = buildTaskTargetViews({
      task: updateTask,
      savedTargets: [],
      stacks,
      hosts,
    });
    expect(views.map((view) => view.displayName)).toEqual(["Arrs", "Cetus Worker", "Media"]);
    expect(views.every((view) => view.available)).toBe(true);
    expect(views[0].excludedServices).toEqual(["gluetun"]);
    expect(taskTargetWarnings(updateTask, views, 0))
      .not.toContain("1 Cetus stack excluded from all-stack tasks.");
  });

  test("all mode lifecycle omits Cetus stacks", () => {
    const lifecycleTask = task({ action: "restart", excludeStackIds: ["excluded"], updateOptions: null });
    const views = buildTaskTargetViews({
      task: lifecycleTask,
      savedTargets: [],
      stacks,
      hosts,
    });
    expect(views.map((view) => view.displayName)).toEqual(["Arrs", "Media"]);
    expect(views.every((view) => view.services.length === 0)).toBe(true);
    expect(taskTargetWarnings(lifecycleTask, views, 1))
      .toContain("1 Cetus stack excluded from all-stack tasks.");
  });

  test("all mode marks offline workers unavailable", () => {
    const offlineHosts = hosts.map((host) => host.id === "host-worker" ? { ...host, status: "offline" } : host);
    const views = buildTaskTargetViews({
      task: task({ excludeStackIds: ["excluded"] }),
      savedTargets: [],
      stacks,
      hosts: offlineHosts,
    });
    const media = views.find((view) => view.stackId === "b");
    expect(media?.available).toBe(false);
    expect(media?.reason).toBe("Worker is offline.");
  });

  test("selected mode keeps saved order and merges exclusions", () => {
    const views = buildTaskTargetViews({
      task: task({ targetMode: "selected" }),
      savedTargets: [
        { stackId: "b", services: [" web ", "web", "db"], excludeServices: ["db"] },
        { stackId: "a", services: [], excludeServices: [] },
      ],
      stacks,
      hosts,
    });
    expect(views.map((view) => view.stackId)).toEqual(["b", "a"]);
    expect(views[0].services).toEqual(["web", "db"]);
    expect(views[0].excludedServices).toEqual(["db", "gluetun"]);
    expect(views[1].excludedServices).toEqual(["gluetun"]);
  });

  test("Cetus worker stacks are unavailable for lifecycle but available for update", () => {
    const lifecycle = buildTaskTargetViews({
      task: task({ action: "restart", targetMode: "selected" }),
      savedTargets: [{ stackId: "cetus-worker", services: [], excludeServices: [] }],
      stacks,
      hosts,
    });
    expect(lifecycle[0].available).toBe(false);
    expect(lifecycle[0].reason).toContain("Cetus lifecycle");

    const update = buildTaskTargetViews({
      task: task({ targetMode: "selected" }),
      savedTargets: [{ stackId: "cetus-worker", services: [], excludeServices: [] }],
      stacks,
      hosts,
    });
    expect(update[0].available).toBe(true);
    expect(update[0].reason).toBeNull();
  });

  test("offline workers and missing stacks are unavailable with a reason", () => {
    const offlineHosts = hosts.map((host) => host.id === "host-worker" ? { ...host, status: "offline" } : host);
    const views = buildTaskTargetViews({
      task: task({ targetMode: "selected" }),
      savedTargets: [
        { stackId: "b" },
        { stackId: "gone" },
      ],
      stacks,
      hosts: offlineHosts,
    });
    expect(views[0].available).toBe(false);
    expect(views[0].reason).toBe("Worker is offline.");
    expect(views[1].available).toBe(false);
    expect(views[1].reason).toBe("Stack is no longer indexed.");
    expect(views[1].stackName).toBe("gone");
    expect(taskTargetWarnings(task({ targetMode: "selected" }), views, 0))
      .toContain("Media: Worker is offline.");
  });

  test("lifecycle targets keep service rules for the runner", () => {
    const views = buildTaskTargetViews({
      task: task({ action: "stop", targetMode: "selected", updateOptions: null }),
      savedTargets: [{ stackId: "a", services: [], excludeServices: ["db"] }],
      stacks,
      hosts,
    });
    expect(views[0].services).toEqual([]);
    expect(views[0].excludedServices).toEqual(["db"]);
    expect(views[0].available).toBe(true);
  });

  test("down targets never carry service selections", () => {
    const views = buildTaskTargetViews({
      task: task({ action: "down", targetMode: "selected", updateOptions: null }),
      savedTargets: [{ stackId: "a", services: ["web"], excludeServices: ["db"] }],
      stacks,
      hosts,
    });
    expect(views[0].services).toEqual([]);
    expect(views[0].excludedServices).toEqual([]);
  });

  test("group mode resolves live group hosts and includeUngrouped", () => {
    const grouped = buildTaskTargetViews({
      task: task({ targetMode: "group", groupIds: ["group-media"] }),
      savedTargets: [],
      stacks,
      hosts,
    });
    expect(grouped.map((view) => view.displayName)).toEqual(["Cetus Worker", "Media"]);

    const ungrouped = buildTaskTargetViews({
      task: task({ targetMode: "group", groupIds: [], includeUngrouped: true }),
      savedTargets: [],
      stacks,
      hosts: hosts.map((host) => host.id === "host-local" ? { ...host, groupId: null } : host),
    });
    expect(ungrouped.map((view) => view.displayName)).toEqual(["Arrs", "Spare"]);

    const both = buildTaskTargetViews({
      task: task({ targetMode: "group", groupIds: ["group-media"], includeUngrouped: true, excludeStackIds: ["excluded"] }),
      savedTargets: [],
      stacks,
      hosts,
    });
    expect(both.map((view) => view.displayName)).toEqual(["Arrs", "Cetus Worker", "Media"]);
  });

  test("group mode applies exclusions and Cetus lifecycle exclusion", () => {
    const update = buildTaskTargetViews({
      task: task({ targetMode: "group", groupIds: ["group-media"], excludeStackIds: ["b"] }),
      savedTargets: [],
      stacks,
      hosts,
    });
    expect(update.map((view) => view.stackId)).toEqual(["cetus-worker"]);

    const lifecycleTask = task({
      action: "restart",
      targetMode: "group",
      groupIds: ["group-media"],
      updateOptions: null,
    });
    const lifecycle = buildTaskTargetViews({
      task: lifecycleTask,
      savedTargets: [],
      stacks,
      hosts,
    });
    expect(lifecycle.map((view) => view.displayName)).toEqual(["Media"]);
    expect(taskTargetWarnings(lifecycleTask, lifecycle, 1))
      .toContain("1 Cetus stack excluded from group tasks.");

    const empty = buildTaskTargetViews({
      task: task({ targetMode: "group", groupIds: [], includeUngrouped: false }),
      savedTargets: [],
      stacks,
      hosts,
    });
    expect(empty).toEqual([]);
    expect(taskTargetWarnings(task({ targetMode: "group" }), empty, 0))
      .toContain("No stacks match this task.");
  });

  test("group mode marks offline workers unavailable", () => {
    const offlineHosts = hosts.map((host) => host.id === "host-worker" ? { ...host, status: "offline" } : host);
    const views = buildTaskTargetViews({
      task: task({ targetMode: "group", groupIds: ["group-media"] }),
      savedTargets: [],
      stacks,
      hosts: offlineHosts,
    });
    expect(views).toHaveLength(2);
    expect(views.every((view) => !view.available && view.reason === "Worker is offline.")).toBe(true);
  });

  test("group mode filters restricted user stacks and hides restricted keys", () => {
    const userViews = buildTaskTargetViews({
      task: task({ targetMode: "group", groupIds: ["group-media"] }),
      savedTargets: [],
      stacks,
      hosts,
      access: userAccess(["host-worker"], ["b"]),
    });
    expect(userViews.map((view) => view.stackId)).toEqual(["b"]);

    expect(buildTaskTargetViews({
      task: task({ targetMode: "group", groupIds: ["group-media"] }),
      savedTargets: [],
      stacks,
      hosts,
      access: userAccess(["host-local"], ["a"]),
    })).toEqual([]);

    expect(buildTaskTargetViews({
      task: task({ targetMode: "group", groupIds: ["group-media"] }),
      savedTargets: [],
      stacks,
      hosts,
      access: keyAccess(["host-worker"]),
    })).toEqual([]);
  });

  test("restricted access filters all-mode stacks and marks selections unavailable", () => {
    expect(buildTaskTargetViews({
      task: task(),
      savedTargets: [],
      stacks,
      hosts,
      access: keyAccess(["host-local"]),
    })).toEqual([]);

    const userAll = buildTaskTargetViews({
      task: task({ excludeStackIds: ["excluded"] }),
      savedTargets: [],
      stacks,
      hosts,
      access: userAccess(["host-local"], ["a"]),
    });
    expect(userAll.map((view) => view.stackId)).toEqual(["a"]);

    const keyViews = buildTaskTargetViews({
      task: task({ targetMode: "selected" }),
      savedTargets: [{ stackId: "b" }],
      stacks,
      hosts,
      access: keyAccess(["host-local"]),
    });
    expect(keyViews[0].available).toBe(false);
    expect(keyViews[0].reason).toBe("This key is restricted to other hosts or stacks.");

    const userViews = buildTaskTargetViews({
      task: task({ targetMode: "selected" }),
      savedTargets: [{ stackId: "b" }],
      stacks,
      hosts,
      access: userAccess(["host-local"], ["a"]),
    });
    expect(userViews[0].available).toBe(false);
    expect(userViews[0].reason).toBe("This task is outside your access.");
  });
});
