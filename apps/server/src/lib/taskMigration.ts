import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { normalizeTaskUpdateOptions } from "@shared/tasks.ts";
import type { TaskMigrationReport } from "@shared/tasks.ts";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { isValidCron } from "./cron.ts";
import { recordAudit } from "./security.ts";
import { readMetadata } from "./stacks.ts";
import { isValidTimezone } from "./taskConfig.ts";
import type { NormalizedTaskInput, NormalizedTaskTarget } from "./taskConfig.ts";
import { computeTaskNextRun } from "./taskSchedule.ts";

const GLOBAL_SETTING_KEY = "settings.autoUpdate";
const MIGRATED_AT_KEY = "tasks.migratedAt";
const MIGRATION_REPORT_KEY = "tasks.migrationReport";
const DEFAULT_CRON = "0 4 * * *";
const SERVER_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export interface LegacyAutoUpdateConfig {
  enabled?: boolean;
  cron?: string;
  timezone?: string;
  services?: string[];
  excludeServices?: string[];
  healthCheck?: boolean;
  rollback?: boolean;
  healthGraceSeconds?: number;
}

export interface LegacyStack {
  id: string;
  name: string;
  displayName: string;
  metadata: unknown;
}

export interface PlannedMigrationTask {
  input: NormalizedTaskInput;
  createdBy: string;
  nextRunAt: string | null;
}

export interface TaskMigrationPlan {
  tasks: PlannedMigrationTask[];
  skipped: string[];
}

export interface TaskMigrationStore {
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
  listTaskNames(): string[];
  listStacks(): LegacyStack[];
  insertTask(input: NormalizedTaskInput, createdBy: string, nextRunAt: string | null): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return isRecord(value) ? value : null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function legacyConfig(value: unknown): LegacyAutoUpdateConfig | null {
  const object = parseJsonObject(value);
  return object ? object as LegacyAutoUpdateConfig : null;
}

function legacyOverride(metadata: unknown): LegacyAutoUpdateConfig | null {
  const object = parseJsonObject(metadata);
  if (!object) return null;
  return isRecord(object.autoUpdate) ? object.autoUpdate as LegacyAutoUpdateConfig : null;
}

function names(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(
    value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean),
  ));
}

function booleanOr(value: unknown, fallback: boolean) {
  return typeof value === "boolean" ? value : fallback;
}

function graceOr(value: unknown, fallback = 90) {
  const grace = Number(value);
  return Number.isFinite(grace) ? grace : fallback;
}

export function uniqueTaskName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let index = 2;
  while (used.has(`${base} (${index})`)) index += 1;
  const name = `${base} (${index})`;
  used.add(name);
  return name;
}

function cronFor(config: LegacyAutoUpdateConfig, defaultTimezone: string) {
  const cron = (typeof config.cron === "string" ? config.cron.trim() : "") || DEFAULT_CRON;
  const timezone = (typeof config.timezone === "string" ? config.timezone.trim() : "") || defaultTimezone;
  return {
    cron,
    timezone,
    valid: isValidCron(cron) && isValidTimezone(timezone),
  };
}

function updateOptions(config: LegacyAutoUpdateConfig, includeExcludeServices: boolean) {
  return normalizeTaskUpdateOptions({
    onlyWhenUpdateAvailable: true,
    healthCheck: booleanOr(config.healthCheck, true),
    rollback: booleanOr(config.rollback, true),
    healthGraceSeconds: Math.max(10, Math.min(600, graceOr(config.healthGraceSeconds))),
    respectUpdateLabels: true,
    excludeServices: includeExcludeServices ? names(config.excludeServices) : [],
  });
}

function schedule(cron: string, timezone: string) {
  return {
    kind: "cron" as const,
    timezone,
    onceAt: null,
    intervalMinutes: null,
    cron,
  };
}

function nextRun(task: NormalizedTaskInput, now: Date) {
  return computeTaskNextRun({
    scheduleKind: task.schedule.kind,
    timezone: task.schedule.timezone,
    onceAt: task.schedule.onceAt,
    intervalMinutes: task.schedule.intervalMinutes,
    cron: task.schedule.cron,
    enabled: task.enabled,
    completedAt: null,
  }, now);
}

export function planTaskMigration(
  globalRaw: unknown,
  stacks: LegacyStack[],
  now: Date = new Date(),
  existingNames: string[] = [],
): TaskMigrationPlan {
  const skipped: string[] = [];
  const tasks: PlannedMigrationTask[] = [];
  const used = new Set(existingNames);
  const global = legacyConfig(globalRaw) ?? {};

  const overrides = new Map<string, LegacyAutoUpdateConfig>();
  for (const stack of stacks) {
    const override = legacyOverride(stack.metadata);
    if (override) overrides.set(stack.id, override);
  }

  if (global.enabled === true) {
    const resolved = cronFor(global, SERVER_TIMEZONE);
    if (!resolved.valid) {
      skipped.push("global: invalid cron or timezone");
    } else {
      const services = names(global.services);
      if (services.length > 0) {
        skipped.push("global service allowlist was not migrated");
      }
      const input: NormalizedTaskInput = {
        name: uniqueTaskName("Fleet auto-update", used),
        description: "Migrated from the former fleet auto-update schedule.",
        action: "update",
        enabled: true,
        targetMode: "all",
        targets: [],
        excludeStackIds: stacks.filter((stack) => overrides.has(stack.id)).map((stack) => stack.id),
        groupIds: [],
        includeUngrouped: false,
        schedule: schedule(resolved.cron, resolved.timezone),
        updateOptions: updateOptions(global, true),
      };
      tasks.push({
        input,
        createdBy: "migration",
        nextRunAt: nextRun(input, now),
      });
    }
  }

  for (const stack of stacks) {
    const override = overrides.get(stack.id);
    if (!override || override.enabled !== true) continue;
    const resolved = cronFor(override, SERVER_TIMEZONE);
    if (!resolved.valid) {
      skipped.push(`${stack.displayName}: invalid cron or timezone`);
      continue;
    }
    const target: NormalizedTaskTarget = {
      stackId: stack.id,
      stackName: stack.displayName,
      services: names(override.services),
      excludeServices: names(override.excludeServices),
    };
    const input: NormalizedTaskInput = {
      name: uniqueTaskName(`Auto-update ${stack.displayName}`, used),
      description: "Migrated from a stack auto-update override.",
      action: "update",
      enabled: true,
      targetMode: "selected",
      targets: [target],
      excludeStackIds: [],
      groupIds: [],
      includeUngrouped: false,
      schedule: schedule(resolved.cron, resolved.timezone),
      updateOptions: updateOptions(override, false),
    };
    tasks.push({
      input,
      createdBy: "migration",
      nextRunAt: nextRun(input, now),
    });
  }

  return { tasks, skipped };
}

function parseReport(raw: string | null): TaskMigrationReport | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<TaskMigrationReport>;
    if (typeof parsed.imported === "number" && Array.isArray(parsed.skipped) && typeof parsed.at === "string") {
      return {
        imported: parsed.imported,
        skipped: parsed.skipped.map(String),
        at: parsed.at,
      };
    }
  } catch {
    // Fall through to null.
  }
  return null;
}

export function runTaskMigration(store: TaskMigrationStore, now: Date = new Date()): TaskMigrationReport {
  const marker = store.getSetting(MIGRATED_AT_KEY);
  if (marker) {
    return parseReport(store.getSetting(MIGRATION_REPORT_KEY)) ?? {
      imported: 0,
      skipped: [],
      at: marker,
    };
  }

  const plan = planTaskMigration(
    store.getSetting(GLOBAL_SETTING_KEY),
    store.listStacks(),
    now,
    store.listTaskNames(),
  );
  for (const task of plan.tasks) {
    store.insertTask(task.input, task.createdBy, task.nextRunAt);
  }

  const report: TaskMigrationReport = {
    imported: plan.tasks.length,
    skipped: plan.skipped,
    at: now.toISOString(),
  };
  store.setSetting(MIGRATION_REPORT_KEY, JSON.stringify(report));
  store.setSetting(MIGRATED_AT_KEY, report.at);
  return report;
}

function readSetting(key: string): string | null {
  return db.select().from(schema.setting).where(eq(schema.setting.key, key)).get()?.value ?? null;
}

type MigrationDb = Pick<typeof db, "select" | "insert" | "update" | "delete">;

function databaseStore(executor: MigrationDb): TaskMigrationStore {
  return {
    getSetting: (key) => executor.select().from(schema.setting).where(eq(schema.setting.key, key)).get()?.value ?? null,
    setSetting: (key, value) => {
      const now = new Date();
      executor.insert(schema.setting)
        .values({ key, value, updatedAt: now })
        .onConflictDoUpdate({
          target: schema.setting.key,
          set: { value, updatedAt: now },
        })
        .run();
    },
    listTaskNames: () => executor.select({ name: schema.task.name }).from(schema.task).all().map((row) => row.name),
    listStacks: () => executor.select().from(schema.stack).all().map((row) => ({
      id: row.id,
      name: row.name,
      displayName: row.displayName || readMetadata(row).displayName || row.name,
      metadata: readMetadata(row),
    })),
    insertTask: (input, createdBy, nextRunAt) => {
      const now = new Date();
      const id = crypto.randomUUID();
      executor.insert(schema.task).values({
        id,
        name: input.name,
        description: input.description,
        action: input.action,
        enabled: input.enabled,
        targetMode: input.targetMode,
        excludeStackIds: JSON.stringify(input.excludeStackIds),
        includeUngrouped: input.includeUngrouped,
        scheduleKind: input.schedule.kind,
        timezone: input.schedule.timezone,
        onceAt: input.schedule.onceAt ? new Date(input.schedule.onceAt) : null,
        intervalMinutes: input.schedule.intervalMinutes,
        cron: input.schedule.cron,
        updateOptions: JSON.stringify(input.updateOptions ?? {}),
        nextRunAt: nextRunAt ? new Date(nextRunAt) : null,
        createdBy,
        createdAt: now,
        updatedAt: now,
      }).run();
      input.targets.forEach((target, position) => {
        executor.insert(schema.taskTarget).values({
          id: crypto.randomUUID(),
          taskId: id,
          stackId: target.stackId,
          services: JSON.stringify(target.services),
          excludeServices: JSON.stringify(target.excludeServices),
          position,
        }).run();
      });
    },
  };
}

export function migrateAutoUpdateSchedules(): TaskMigrationReport {
  const alreadyMigrated = readSetting(MIGRATED_AT_KEY) !== null;
  const report = db.transaction((tx) => runTaskMigration(databaseStore(tx), new Date()));
  if (!alreadyMigrated) {
    recordAudit({
      actor: { type: "user", id: "system", name: "System", role: "admin", scopes: ["*"] },
      action: "task.migrate",
      resourceType: "instance",
      metadata: {
        imported: report.imported,
        skipped: report.skipped,
      },
    });
    if (report.imported > 0) {
      console.log(`[cetus] task migration imported ${report.imported} task(s)`);
    }
    for (const warning of report.skipped) {
      console.warn(`[cetus] task migration: ${warning}`);
    }
  }
  return report;
}

export function readTaskMigrationReport(): TaskMigrationReport | null {
  const marker = readSetting(MIGRATED_AT_KEY);
  if (!marker) return null;
  return parseReport(readSetting(MIGRATION_REPORT_KEY)) ?? {
    imported: 0,
    skipped: [],
    at: marker,
  };
}
