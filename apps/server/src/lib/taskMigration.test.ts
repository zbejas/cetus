import { describe, expect, test } from "bun:test";
import type { LegacyStack, TaskMigrationStore } from "./taskMigration.ts";
import { runTaskMigration } from "./taskMigration.ts";
import type { NormalizedTaskInput } from "./taskConfig.ts";

class MemoryStore implements TaskMigrationStore {
  settings = new Map<string, string>();
  tasks: Array<{ input: NormalizedTaskInput; createdBy: string; nextRunAt: string | null }> = [];
  names: string[] = [];
  stacks: LegacyStack[];

  constructor(stacks: LegacyStack[] = []) {
    this.stacks = stacks;
  }

  getSetting(key: string) {
    return this.settings.get(key) ?? null;
  }

  setSetting(key: string, value: string) {
    this.settings.set(key, value);
  }

  listTaskNames() {
    return [...this.names, ...this.tasks.map((task) => task.input.name)];
  }

  listStacks() {
    return this.stacks;
  }

  insertTask(input: NormalizedTaskInput, createdBy: string, nextRunAt: string | null) {
    this.tasks.push({ input, createdBy, nextRunAt });
  }
}

function stack(id: string, name: string, autoUpdate?: Record<string, unknown>): LegacyStack {
  return {
    id,
    name,
    displayName: name,
    metadata: autoUpdate ? { autoUpdate } : {},
  };
}

const now = new Date("2026-01-01T00:00:00.000Z");

describe("task migration", () => {
  test("global schedule creates one fleet task and excludes every stack with a legacy override", () => {
    const store = new MemoryStore([
      stack("a", "arrs", { enabled: true, cron: "0 3 * * *", timezone: "UTC", services: ["web"], excludeServices: ["gluetun"] }),
      stack("b", "media", { enabled: false }),
      stack("c", "notes"),
    ]);
    store.settings.set("settings.autoUpdate", JSON.stringify({
      enabled: true,
      cron: "0 4 * * *",
      timezone: "UTC",
      healthCheck: false,
      rollback: true,
      healthGraceSeconds: 45,
      excludeServices: ["db"],
    }));

    const report = runTaskMigration(store, now);
    expect(report.imported).toBe(2);
    expect(store.tasks).toHaveLength(2);

    const fleet = store.tasks[0];
    expect(fleet.input.name).toBe("Fleet auto-update");
    expect(fleet.input.targetMode).toBe("all");
    expect(fleet.input.targets).toEqual([]);
    expect(fleet.input.excludeStackIds.sort()).toEqual(["a", "b"]);
    expect(fleet.input.updateOptions).toMatchObject({
      healthCheck: false,
      rollback: true,
      healthGraceSeconds: 45,
      excludeServices: ["db"],
    });
    expect(fleet.input.schedule).toEqual({
      kind: "cron",
      timezone: "UTC",
      onceAt: null,
      intervalMinutes: null,
      cron: "0 4 * * *",
    });
    expect(fleet.nextRunAt).toBe("2026-01-01T04:00:00.000Z");
    expect(fleet.createdBy).toBe("migration");

    const custom = store.tasks[1];
    expect(custom.input.name).toBe("Auto-update arrs");
    expect(custom.input.targetMode).toBe("selected");
    expect(custom.input.targets).toEqual([{ stackId: "a", stackName: "arrs", services: ["web"], excludeServices: ["gluetun"] }]);
    expect(custom.input.schedule.cron).toBe("0 3 * * *");
    expect(custom.nextRunAt).toBe("2026-01-01T03:00:00.000Z");
  });

  test("global disabled creates only enabled custom overrides", () => {
    const store = new MemoryStore([
      stack("a", "arrs", { enabled: true, cron: "0 3 * * *", timezone: "UTC" }),
      stack("b", "media", { enabled: false }),
      stack("c", "notes"),
    ]);
    store.settings.set("settings.autoUpdate", JSON.stringify({ enabled: false, cron: "0 4 * * *", timezone: "UTC" }));

    const report = runTaskMigration(store, now);
    expect(report.imported).toBe(1);
    expect(store.tasks.map((task) => task.input.name)).toEqual(["Auto-update arrs"]);
  });

  test("invalid custom schedules are skipped and reported", () => {
    const store = new MemoryStore([
      stack("bad", "broken", { enabled: true, cron: "nope", timezone: "UTC" }),
      stack("tz", "mars", { enabled: true, cron: "0 3 * * *", timezone: "Mars/Olympus" }),
    ]);
    store.settings.set("settings.autoUpdate", JSON.stringify({
      enabled: true,
      cron: "0 4 * * *",
      timezone: "UTC",
    }));

    const report = runTaskMigration(store, now);
    expect(report.imported).toBe(1);
    expect(report.skipped).toContain("broken: invalid cron or timezone");
    expect(report.skipped).toContain("mars: invalid cron or timezone");
    expect(store.tasks[0].input.excludeStackIds.sort()).toEqual(["bad", "tz"]);
  });

  test("a global service allowlist is ignored with a warning", () => {
    const store = new MemoryStore([stack("a", "arrs")]);
    store.settings.set("settings.autoUpdate", JSON.stringify({
      enabled: true,
      cron: "0 4 * * *",
      timezone: "UTC",
      services: ["web"],
    }));
    const report = runTaskMigration(store, now);
    expect(report.skipped).toContain("global service allowlist was not migrated");
    expect(store.tasks[0].input.targets).toEqual([]);
  });

  test("an invalid global schedule is reported and no fleet task is created", () => {
    const store = new MemoryStore([stack("a", "arrs")]);
    store.settings.set("settings.autoUpdate", JSON.stringify({
      enabled: true,
      cron: "nope",
      timezone: "UTC",
    }));
    const report = runTaskMigration(store, now);
    expect(report.imported).toBe(0);
    expect(report.skipped).toContain("global: invalid cron or timezone");
  });

  test("the marker makes migration idempotent", () => {
    const storedReport = { imported: 3, skipped: ["one warning"], at: "2025-12-01T00:00:00.000Z" };
    const store = new MemoryStore([stack("a", "arrs", { enabled: true, cron: "0 3 * * *", timezone: "UTC" })]);
    store.settings.set("settings.autoUpdate", JSON.stringify({ enabled: true, cron: "0 4 * * *", timezone: "UTC" }));
    store.settings.set("tasks.migratedAt", storedReport.at);
    store.settings.set("tasks.migrationReport", JSON.stringify(storedReport));

    expect(runTaskMigration(store, now)).toEqual(storedReport);
    expect(store.tasks).toEqual([]);
  });

  test("no legacy config still writes the marker and a report", () => {
    const store = new MemoryStore([stack("a", "arrs")]);
    const report = runTaskMigration(store, now);
    expect(report).toEqual({ imported: 0, skipped: [], at: now.toISOString() });
    expect(store.tasks).toEqual([]);
    expect(store.getSetting("tasks.migratedAt")).toBe(now.toISOString());
    expect(JSON.parse(store.getSetting("tasks.migrationReport")!)).toEqual(report);
  });

  test("name collisions get a numeric suffix", () => {
    const store = new MemoryStore([stack("a", "arrs", { enabled: true, cron: "0 3 * * *", timezone: "UTC" })]);
    store.names = ["Fleet auto-update", "Auto-update arrs"];
    store.settings.set("settings.autoUpdate", JSON.stringify({ enabled: true, cron: "0 4 * * *", timezone: "UTC" }));
    runTaskMigration(store, now);
    expect(store.tasks.map((task) => task.input.name)).toEqual([
      "Fleet auto-update (2)",
      "Auto-update arrs (2)",
    ]);
  });
});
