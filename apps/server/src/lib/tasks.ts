import crypto from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { Actor } from "@shared/types.ts";
import type {
  TaskDetail,
  TaskListResponse,
  TaskPreview,
  TaskRunView,
  TaskSummary,
} from "@shared/tasks.ts";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { ApiError } from "./errors.ts";
import { getActorAccess, getTaskOwnerAccess, recordAudit, type ActorAccess } from "./security.ts";
import { getStackRow } from "./stacks.ts";
import {
  isoOrNull,
  savedTargetsFromRows,
  taskDetailFromRow,
  taskSummaryFromRow,
  taskUpdateOptionsFromRow,
  validateTaskInput,
  type NormalizedTaskInput,
} from "./taskConfig.ts";
import { readTaskMigrationReport } from "./taskMigration.ts";
import { resolveTaskTargetsDetailed } from "./taskTargets.ts";
import { computeTaskNextRun, nextTaskRuns } from "./taskSchedule.ts";
import { startTaskRun, taskRunToView } from "./taskRunner.ts";

type TaskRow = typeof schema.task.$inferSelect;
type TaskTargetRow = typeof schema.taskTarget.$inferSelect;

function parseIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function stackAllowedForAccess(stack: { id: string; hostId: string }, access: ActorAccess) {
  if (!access.restricted) return true;
  if (access.kind === "key") {
    if (access.hostRestricted && !access.allowedHostIds.includes(stack.hostId)) return false;
    if (access.stackRestricted && !access.allowedStackIds.includes(stack.id)) return false;
    return true;
  }
  if (access.kind === "user") return access.allowedStackIds.includes(stack.id);
  return true;
}

function taskTargetRows(taskId: string): TaskTargetRow[] {
  return db.select().from(schema.taskTarget)
    .where(eq(schema.taskTarget.taskId, taskId))
    .orderBy(asc(schema.taskTarget.position))
    .all();
}

function taskGroupRows(taskId: string): string[] {
  return db.select({ groupId: schema.taskGroup.groupId }).from(schema.taskGroup)
    .where(eq(schema.taskGroup.taskId, taskId))
    .orderBy(asc(schema.taskGroup.position))
    .all()
    .map((row) => row.groupId);
}

function taskTargetTask(row: TaskRow, groupIds = taskGroupRows(row.id)) {
  return {
    action: row.action,
    targetMode: row.targetMode,
    excludeStackIds: parseIds(row.excludeStackIds),
    groupIds,
    includeUngrouped: Boolean(row.includeUngrouped),
    updateOptions: taskUpdateOptionsFromRow(row),
  };
}

function ownerAccessForRow(row: TaskRow): ActorAccess {
  return getTaskOwnerAccess(row.createdById);
}

function resolveTask(row: TaskRow) {
  const saved = savedTargetsFromRows(taskTargetRows(row.id));
  const groupIds = taskGroupRows(row.id);
  return {
    saved,
    groupIds,
    ...resolveTaskTargetsDetailed(taskTargetTask(row, groupIds), saved, ownerAccessForRow(row)),
  };
}

function taskVisible(row: TaskRow, access: ActorAccess, actor: Actor): boolean {
  if (!access.restricted) return true;
  if (access.kind === "key") {
    if (row.targetMode !== "selected") return false;
    const targets = taskTargetRows(row.id);
    if (targets.length === 0) return false;
    return targets.every((target) => {
      const stack = target.stackId ? getStackRow(target.stackId) : null;
      return Boolean(stack && stackAllowedForAccess(stack, access));
    });
  }
  if (access.kind === "user") {
    if (row.createdById && row.createdById === actor.id) return true;
    if (row.targetMode !== "selected") return false;
    const targets = taskTargetRows(row.id);
    if (targets.length === 0) return false;
    return targets.every((target) => {
      const stack = target.stackId ? getStackRow(target.stackId) : null;
      return Boolean(stack && access.allowedStackIds.includes(stack.id));
    });
  }
  return false;
}

function taskOrThrow(id: string, actor: Actor): { row: TaskRow; access: ActorAccess } {
  const row = db.select().from(schema.task).where(eq(schema.task.id, id)).get();
  const access = getActorAccess(actor);
  if (!row || !taskVisible(row, access, actor)) {
    throw new ApiError(404, "task_not_found", "Task not found.");
  }
  return { row, access };
}

function runningTaskRun(taskId: string) {
  return db.select({ id: schema.taskRun.id }).from(schema.taskRun).where(and(
    eq(schema.taskRun.taskId, taskId),
    eq(schema.taskRun.status, "running"),
  )).get() ?? null;
}

function runningTaskIds() {
  return new Set(db.select({ taskId: schema.taskRun.taskId }).from(schema.taskRun)
    .where(eq(schema.taskRun.status, "running"))
    .all()
    .map((row) => row.taskId)
    .filter((taskId): taskId is string => Boolean(taskId)));
}

function scheduleSourceFromInput(input: NormalizedTaskInput, completedAt: Date | null = null) {
  return {
    scheduleKind: input.schedule.kind,
    timezone: input.schedule.timezone,
    onceAt: input.schedule.onceAt,
    intervalMinutes: input.schedule.intervalMinutes,
    cron: input.schedule.cron,
    enabled: input.enabled,
    completedAt,
  };
}

function assertOnceEnableAllowed(
  row: TaskRow,
  enabled: boolean,
  scheduleKind: TaskRow["scheduleKind"],
  onceAt: Date | string | null,
) {
  if (!enabled || row.scheduleKind !== "once" || !row.completedAt || scheduleKind !== "once") return;
  const time = onceAt instanceof Date ? onceAt : onceAt ? new Date(onceAt) : null;
  if (!time || Number.isNaN(time.getTime()) || time.getTime() <= Date.now()) {
    throw new ApiError(409, "task_once_at_required", "Set a new run time before re-enabling this completed task.");
  }
}

function writeTargets(
  tx: Pick<typeof db, "delete" | "insert">,
  taskId: string,
  targets: NormalizedTaskInput["targets"],
  groupIds: string[],
) {
  tx.delete(schema.taskTarget).where(eq(schema.taskTarget.taskId, taskId)).run();
  targets.forEach((target, position) => {
    tx.insert(schema.taskTarget).values({
      id: crypto.randomUUID(),
      taskId,
      stackId: target.stackId,
      stackName: target.stackName,
      services: JSON.stringify(target.services),
      excludeServices: JSON.stringify(target.excludeServices),
      position,
    }).run();
  });
  tx.delete(schema.taskGroup).where(eq(schema.taskGroup.taskId, taskId)).run();
  groupIds.forEach((groupId, position) => {
    tx.insert(schema.taskGroup).values({
      id: crypto.randomUUID(),
      taskId,
      groupId,
      position,
    }).run();
  });
}

function insertTask(input: NormalizedTaskInput, actor: Actor) {
  const id = crypto.randomUUID();
  const now = new Date();
  const nextRunAt = computeTaskNextRun(scheduleSourceFromInput(input));
  db.transaction((tx) => {
    tx.insert(schema.task).values({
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
      createdBy: actor.name,
      createdById: actor.type === "user" ? actor.id : null,
      createdAt: now,
      updatedAt: now,
    }).run();
    writeTargets(tx, id, input.targets, input.groupIds);
  });
  return id;
}

function taskDetail(id: string): TaskDetail {
  const row = db.select().from(schema.task).where(eq(schema.task.id, id)).get();
  if (!row) throw new ApiError(404, "task_not_found", "Task not found.");
  const resolved = resolveTask(row);
  return taskDetailFromRow(
    row,
    resolved.saved,
    resolved.targets,
    resolved.warnings,
    Boolean(runningTaskRun(id)),
    resolved.groupIds,
  );
}

export function listTasks(actor: Actor): TaskListResponse {
  const access = getActorAccess(actor);
  const rows = db.select().from(schema.task).orderBy(asc(schema.task.createdAt)).all()
    .filter((row) => taskVisible(row, access, actor));
  const running = runningTaskIds();
  const tasks = rows.map((row) => {
    const resolved = resolveTask(row);
    return taskSummaryFromRow(row, resolved.targets, running.has(row.id));
  });
  return {
    tasks,
    migration: access.restricted ? null : readTaskMigrationReport(),
  };
}

export function getTaskDetail(id: string, actor: Actor): TaskDetail {
  taskOrThrow(id, actor);
  return taskDetail(id);
}

function assertDownAcknowledged(input: unknown, normalized: NormalizedTaskInput) {
  if (normalized.action !== "down") return;
  const acknowledged = typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>).acknowledged
    : null;
  if (acknowledged !== true) {
    throw new ApiError(422, "task_down_unacknowledged", "Acknowledge the down action before saving.");
  }
}

function assertOnceTimeInFuture(normalized: NormalizedTaskInput) {
  if (!normalized.enabled || normalized.schedule.kind !== "once" || !normalized.schedule.onceAt) return;
  const time = new Date(normalized.schedule.onceAt);
  if (Number.isNaN(time.getTime()) || time.getTime() <= Date.now()) {
    throw new ApiError(422, "task_once_at_invalid", "Choose a future run time for this once task.");
  }
}

function assertTaskVersion(input: unknown, row: TaskRow) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return;
  const expected = (input as Record<string, unknown>).expectedUpdatedAt;
  if (typeof expected !== "string" || !expected) return;
  if (isoOrNull(row.updatedAt) !== expected) {
    throw new ApiError(409, "task_conflict", "This task changed while you were editing. Reload it before saving.");
  }
}

export function createTask(input: unknown, actor: Actor, request?: Request): TaskDetail {
  const access = getActorAccess(actor);
  const normalized = validateTaskInput(input, { access });
  assertDownAcknowledged(input, normalized);
  assertOnceTimeInFuture(normalized);
  const id = insertTask(normalized, actor);
  recordAudit({
    actor,
    action: "task.create",
    resourceType: "task",
    resourceId: id,
    metadata: {
      name: normalized.name,
      action: normalized.action,
      targetMode: normalized.targetMode,
      groupCount: normalized.groupIds.length,
      includeUngrouped: normalized.includeUngrouped,
      scheduleKind: normalized.schedule.kind,
      enabled: normalized.enabled,
    },
    request,
  });
  return taskDetail(id);
}

export function updateTask(id: string, input: unknown, actor: Actor, request?: Request): TaskDetail {
  const { row, access } = taskOrThrow(id, actor);
  assertTaskVersion(input, row);
  if (runningTaskRun(id)) {
    throw new ApiError(409, "task_running", "Wait for the running task to finish before editing it.");
  }
  const normalized = validateTaskInput(input, { access });
  assertDownAcknowledged(input, normalized);
  assertOnceEnableAllowed(row, normalized.enabled, normalized.schedule.kind, normalized.schedule.onceAt);
  if (!row.completedAt) assertOnceTimeInFuture(normalized);
  const scheduleChanged = row.scheduleKind !== normalized.schedule.kind
    || row.timezone !== normalized.schedule.timezone
    || (isoOrNull(row.onceAt) ?? null) !== normalized.schedule.onceAt
    || (row.intervalMinutes ?? null) !== normalized.schedule.intervalMinutes
    || (row.cron ?? null) !== normalized.schedule.cron;
  const completedAt = scheduleChanged || (normalized.enabled && !row.enabled) ? null : row.completedAt;
  const nextRunAt = !normalized.enabled
    ? null
    : scheduleChanged || !row.enabled || !row.nextRunAt
      ? computeTaskNextRun(scheduleSourceFromInput(normalized, completedAt))
      : (isoOrNull(row.nextRunAt) ?? computeTaskNextRun(scheduleSourceFromInput(normalized, completedAt)));
  const now = new Date();
  db.transaction((tx) => {
    tx.update(schema.task).set({
      name: normalized.name,
      description: normalized.description,
      action: normalized.action,
      enabled: normalized.enabled,
      targetMode: normalized.targetMode,
      excludeStackIds: JSON.stringify(normalized.excludeStackIds),
      includeUngrouped: normalized.includeUngrouped,
      scheduleKind: normalized.schedule.kind,
      timezone: normalized.schedule.timezone,
      onceAt: normalized.schedule.onceAt ? new Date(normalized.schedule.onceAt) : null,
      intervalMinutes: normalized.schedule.intervalMinutes,
      cron: normalized.schedule.cron,
      updateOptions: JSON.stringify(normalized.updateOptions ?? {}),
      nextRunAt: nextRunAt ? new Date(nextRunAt) : null,
      completedAt,
      updatedAt: now,
    }).where(eq(schema.task.id, id)).run();
    writeTargets(tx, id, normalized.targets, normalized.groupIds);
  });
  recordAudit({
    actor,
    action: "task.update",
    resourceType: "task",
    resourceId: id,
    metadata: {
      name: normalized.name,
      action: normalized.action,
      targetMode: normalized.targetMode,
      groupCount: normalized.groupIds.length,
      includeUngrouped: normalized.includeUngrouped,
      scheduleKind: normalized.schedule.kind,
      enabled: normalized.enabled,
    },
    request,
  });
  return taskDetail(id);
}

export function setTaskEnabled(id: string, enabled: boolean, actor: Actor, request?: Request): TaskDetail {
  const { row } = taskOrThrow(id, actor);
  assertOnceEnableAllowed(row, enabled, row.scheduleKind, row.onceAt);
  const completedAt = enabled && row.scheduleKind === "once" ? null : row.completedAt;
  const nextRunAt = computeTaskNextRun({
    scheduleKind: row.scheduleKind,
    timezone: row.timezone,
    onceAt: row.onceAt,
    intervalMinutes: row.intervalMinutes,
    cron: row.cron,
    enabled,
    completedAt,
  });
  db.update(schema.task).set({
    enabled,
    completedAt,
    nextRunAt: nextRunAt ? new Date(nextRunAt) : null,
    updatedAt: new Date(),
  }).where(eq(schema.task.id, id)).run();
  recordAudit({
    actor,
    action: "task.enabled",
    resourceType: "task",
    resourceId: id,
    metadata: { name: row.name, enabled },
    request,
  });
  return taskDetail(id);
}

export function deleteTask(id: string, actor: Actor, request?: Request) {
  const { row } = taskOrThrow(id, actor);
  if (runningTaskRun(id)) {
    throw new ApiError(409, "task_running", "Wait for the running task to finish before deleting it.");
  }
  db.delete(schema.task).where(eq(schema.task.id, id)).run();
  recordAudit({
    actor,
    action: "task.delete",
    resourceType: "task",
    resourceId: id,
    metadata: { name: row.name },
    request,
  });
  return { ok: true };
}

export function runTaskNow(id: string, actor: Actor, request?: Request, confirm?: boolean) {
  const { row } = taskOrThrow(id, actor);
  if (runningTaskRun(id)) {
    throw new ApiError(409, "task_running", "This task is already running.");
  }
  if (row.action === "down" && confirm !== true) {
    throw new ApiError(422, "confirm_required", "Pass confirm: true to run a down task.");
  }
  const run = startTaskRun(row, { trigger: "manual", actor, scheduledFor: null });
  recordAudit({
    actor,
    action: "task.run",
    resourceType: "task",
    resourceId: id,
    metadata: {
      name: row.name,
      runId: run.id,
      trigger: "manual",
      action: row.action,
    },
    request,
  });
  return run;
}

export function previewTask(input: unknown, actor: Actor): TaskPreview {
  const access = getActorAccess(actor);
  const normalized = validateTaskInput(input, { access });
  const resolution = resolveTaskTargetsDetailed({
    action: normalized.action,
    targetMode: normalized.targetMode,
    excludeStackIds: normalized.excludeStackIds,
    groupIds: normalized.groupIds,
    includeUngrouped: normalized.includeUngrouped,
    updateOptions: normalized.updateOptions,
  }, normalized.targets, access);
  const nextRuns = nextTaskRuns(scheduleSourceFromInput(normalized), new Date(), 3);
  const warnings = [...resolution.warnings];
  if (!normalized.enabled) warnings.push("This task is disabled.");
  return {
    targets: resolution.targets,
    nextRuns,
    warnings: Array.from(new Set(warnings)),
  };
}

export function listTaskRuns(id: string, actor: Actor, limit = 20): TaskRunView[] {
  const { access } = taskOrThrow(id, actor);
  const capped = Math.max(1, Math.min(Math.floor(limit) || 20, 100));
  const runs = db.select().from(schema.taskRun)
    .where(eq(schema.taskRun.taskId, id))
    .orderBy(desc(schema.taskRun.startedAt))
    .limit(capped)
    .all();
  if (runs.length === 0) return [];
  const targets = db.select().from(schema.taskRunTarget)
    .where(inArray(schema.taskRunTarget.runId, runs.map((run) => run.id)))
    .all()
    .filter((target) => {
      if (!access.restricted) return true;
      const stack = target.stackId ? getStackRow(target.stackId) : null;
      return Boolean(stack && stackAllowedForAccess(stack, access));
    });
  const byRun = new Map<string, typeof targets>();
  for (const target of targets) {
    const list = byRun.get(target.runId) ?? [];
    list.push(target);
    byRun.set(target.runId, list);
  }
  return runs.map((run) => taskRunToView(run, byRun.get(run.id) ?? []));
}

export function listTasksForStack(actor: Actor, stackId: string): TaskSummary[] {
  const access = getActorAccess(actor);
  const rows = db.select().from(schema.task).orderBy(asc(schema.task.createdAt)).all()
    .filter((row) => taskVisible(row, access, actor));
  const running = runningTaskIds();
  const tasks: TaskSummary[] = [];
  for (const row of rows) {
    const resolved = resolveTask(row);
    if (!resolved.targets.some((target) => target.stackId === stackId)) continue;
    tasks.push(taskSummaryFromRow(row, resolved.targets, running.has(row.id)));
  }
  return tasks;
}

export function listDashboardTasks(actor: Actor, limit = 5): TaskSummary[] {
  const tasks = listTasks(actor).tasks.filter((task) => task.enabled);
  tasks.sort((a, b) => {
    if (a.nextRunAt && b.nextRunAt) return a.nextRunAt.localeCompare(b.nextRunAt);
    if (a.nextRunAt) return -1;
    if (b.nextRunAt) return 1;
    return a.name.localeCompare(b.name);
  });
  return tasks.slice(0, Math.max(1, Math.min(Math.floor(limit), 50)));
}
