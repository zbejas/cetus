import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Actor } from "@shared/types.ts";
import type {
  TaskRunStatus,
  TaskRunTargetView,
  TaskRunView,
  TaskTargetStatus,
  TaskTargetView,
  TaskUpdateOptions,
} from "@shared/tasks.ts";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { readAutoUpdateCooldown } from "./autoUpdateState.ts";
import { registryForImage } from "./rateLimit.ts";
import { isCetusWorkerStackName } from "./cetusWorker.ts";
import { getHostRow } from "./hosts.ts";
import { onOperationFinished } from "./operationEvents.ts";
import {
  getOperation,
  startAutoUpdateOperation,
  startComposeOperation,
  type UpdateRunConfig,
} from "./operations.ts";
import { getTaskOwnerAccess } from "./security.ts";
import { isCetusLifecycleTarget } from "./selfInfo.ts";
import { getServicesForStack, getStackRow, invalidateStackCache } from "./stacks.ts";
import { isoOrNull, savedGroupIdsFromRows, savedTargetsFromRows, taskUpdateOptionsFromRow } from "./taskConfig.ts";
import { resolveTaskTargetsDetailed } from "./taskTargets.ts";
import { computeTaskNextRun, type TaskScheduleSource } from "./taskSchedule.ts";
import { markUpdateApplied, pendingUpdateServices, readUpdateCheck } from "./updateCheckState.ts";

type TaskRow = typeof schema.task.$inferSelect;
type TaskRunRow = typeof schema.taskRun.$inferSelect;
type TaskRunTargetRow = typeof schema.taskRunTarget.$inferSelect;

export const SCHEDULER_ACTOR: Actor = {
  type: "user",
  id: "system",
  name: "Scheduler",
  role: "admin",
  scopes: ["*"],
};

const TERMINAL_TARGET_STATUSES: TaskTargetStatus[] = ["success", "failed", "skipped", "interrupted"];
const UPDATE_TIMEOUT_MS = 60 * 60 * 1_000;
const LIFECYCLE_TIMEOUT_MS = 15 * 60 * 1_000;

export function taskRunConcurrency() {
  const configured = Number(process.env.CETUS_TASK_CONCURRENCY ?? 2);
  if (!Number.isFinite(configured)) return 2;
  return Math.max(1, Math.min(8, Math.floor(configured)));
}

let activeUpdateTargets = 0;
const updateWaiters: Array<() => void> = [];

async function withUpdateSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeUpdateTargets >= taskRunConcurrency()) {
    await new Promise<void>((resolve) => updateWaiters.push(resolve));
  } else {
    activeUpdateTargets += 1;
  }
  try {
    return await run();
  } finally {
    activeUpdateTargets = Math.max(0, activeUpdateTargets - 1);
    const next = updateWaiters.shift();
    if (next) {
      activeUpdateTargets += 1;
      next();
    }
  }
}

function uniqueServices(services: string[] | undefined): string[] | undefined {
  if (!services) return undefined;
  const names = Array.from(new Set(services.map((name) => name.trim()).filter(Boolean)));
  return names.length > 0 ? names : undefined;
}

export function aggregateTaskRunStatus(statuses: TaskTargetStatus[]): TaskRunStatus {
  const terminal = statuses.map((status) => TERMINAL_TARGET_STATUSES.includes(status) ? status : "interrupted");
  const failed = terminal.filter((status) => status === "failed").length;
  const succeeded = terminal.filter((status) => status === "success").length;
  const skipped = terminal.filter((status) => status === "skipped").length;
  const interrupted = terminal.filter((status) => status === "interrupted").length;
  if (failed > 0) return succeeded > 0 ? "partial" : "failed";
  if (interrupted > 0) return "interrupted";
  if (succeeded > 0) return skipped > 0 ? "partial" : "success";
  return "skipped";
}

export function taskRunSummary(statuses: TaskTargetStatus[]): string {
  const failed = statuses.filter((status) => status === "failed").length;
  const succeeded = statuses.filter((status) => status === "success").length;
  const skipped = statuses.filter((status) => status === "skipped").length;
  const interrupted = statuses.filter((status) => status === "interrupted").length;
  const parts = [
    succeeded ? `${succeeded} succeeded` : "",
    failed ? `${failed} failed` : "",
    skipped ? `${skipped} skipped` : "",
    interrupted ? `${interrupted} interrupted` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "No targets resolved.";
}

export function taskComposeArgs(action: string, services: string[] = []): string[] {
  const names = Array.from(new Set(services.map((name) => name.trim()).filter(Boolean)));
  switch (action) {
    case "start":
      return ["up", "-d", ...names];
    case "stop":
      return ["stop", ...names];
    case "restart":
      return ["restart", ...names];
    case "down":
      return ["down", "--remove-orphans"];
    default:
      throw new Error(`Unsupported lifecycle action: ${action}`);
  }
}

export function resolveLifecycleServices(all: string[], included: string[], excluded: string[]) {
  if (included.length === 0 && excluded.length === 0) {
    return { services: [] as string[], error: null as string | null };
  }
  const include = new Set(included.map((name) => name.trim()).filter(Boolean));
  const exclude = new Set(excluded.map((name) => name.trim()).filter(Boolean));
  const services = Array.from(new Set(
    all
      .map((name) => name.trim())
      .filter(Boolean)
      .filter((name) => include.size === 0 || include.has(name))
      .filter((name) => !exclude.has(name)),
  ));
  if (services.length === 0) {
    return { services, error: "No matching services are indexed for this stack." };
  }
  return { services, error: null };
}

function parseIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function parseServices(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function updateConfig(
  options: TaskUpdateOptions,
  services: string[] | undefined,
  excludeServices: string[],
  respectLabels: boolean,
): UpdateRunConfig {
  return {
    services: uniqueServices(services),
    excludeServices: Array.from(new Set(excludeServices.map((name) => name.trim()).filter(Boolean))),
    healthCheck: options.healthCheck,
    rollback: options.rollback,
    healthGraceSeconds: options.healthGraceSeconds,
    respectUpdateLabels: respectLabels,
  };
}

function targetStatusFromOperation(status: string): TaskTargetStatus {
  if (status === "success") return "success";
  if (status === "failed") return "failed";
  if (status === "cancelled") return "interrupted";
  return "interrupted";
}

function operationTerminalStatus(operationId: string): string | null {
  const operation = getOperation(operationId);
  if (!operation) return null;
  if (operation.status === "queued" || operation.status === "running") return null;
  return operation.status;
}

function waitForOperation(operationId: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => boolean) | null = null;
    let finish: (status: string) => void = () => {};
    const settle = (status: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unsubscribe?.();
      finish(status);
    };
    finish = resolve;
    unsubscribe = onOperationFinished((id, status) => {
      if (id === operationId) settle(status);
    });
    const immediate = operationTerminalStatus(operationId);
    if (immediate) {
      settle(immediate);
      return;
    }
    timer = setTimeout(() => settle("timeout"), timeoutMs);
    timer.unref?.();
    const afterAttach = operationTerminalStatus(operationId);
    if (afterAttach) settle(afterAttach);
  });
}

function markTarget(
  id: string,
  update: Partial<typeof schema.taskRunTarget.$inferInsert>,
) {
  db.update(schema.taskRunTarget).set(update).where(eq(schema.taskRunTarget.id, id)).run();
}

function skipTarget(id: string, reason: string) {
  markTarget(id, {
    status: "skipped",
    error: reason,
    finishedAt: new Date(),
  });
}

async function processTarget(
  run: TaskRunRow,
  task: TaskRow,
  targetRow: TaskRunTargetRow,
  view: TaskTargetView,
  actor: Actor,
): Promise<void> {
  const stack = targetRow.stackId ? getStackRow(targetRow.stackId) : null;
  if (!stack) {
    skipTarget(targetRow.id, "Stack is no longer indexed.");
    return;
  }
  const host = getHostRow(stack.hostId);
  if (host?.kind === "worker" && host.status !== "online") {
    skipTarget(targetRow.id, "Worker is offline.");
    return;
  }
  if (task.action !== "update" && (isCetusLifecycleTarget(stack) || isCetusWorkerStackName(stack.name, stack.projectName))) {
    skipTarget(targetRow.id, "Cetus lifecycle stacks cannot run lifecycle tasks.");
    return;
  }
  let services = view.services;
  if (task.action === "down" && services.length > 0) {
    skipTarget(targetRow.id, "Down tasks cannot target individual services.");
    return;
  }
  const lifecycleServiceRules = task.action !== "update" && task.action !== "down"
    && (view.services.length > 0 || view.excludedServices.length > 0);
  if (lifecycleServiceRules) {
    let stackServices: string[];
    try {
      stackServices = (await getServicesForStack(stack)).map((service) => service.name);
    } catch (error) {
      skipTarget(targetRow.id, `Stack services could not be read: ${error instanceof Error ? error.message : "unknown error"}`);
      return;
    }
    const resolved = resolveLifecycleServices(stackServices, view.services, view.excludedServices);
    if (resolved.error) {
      skipTarget(targetRow.id, resolved.error);
      return;
    }
    markTarget(targetRow.id, { services: JSON.stringify(resolved.services) });
    services = resolved.services;
  }
  const running = db.select().from(schema.operation).where(and(
    eq(schema.operation.stackId, stack.id),
    eq(schema.operation.status, "running"),
  )).get();
  if (running) {
    skipTarget(targetRow.id, "Another operation is already running for this stack.");
    return;
  }

  let config: UpdateRunConfig | null = null;
  let appliedServices: string[] | undefined = services.length > 0 ? services : undefined;
  if (task.action === "update") {
    const registries = (readUpdateCheck(stack.id)?.services ?? [])
      .map((service) => registryForImage(service.image));
    const cooldown = readAutoUpdateCooldown({ hostId: stack.hostId, registries });
    if (cooldown) {
      skipTarget(targetRow.id, `Updates are paused until ${cooldown} after a registry rate limit.`);
      return;
    }
    const options = taskUpdateOptionsFromRow(task) ?? {
      onlyWhenUpdateAvailable: true,
      healthCheck: true,
      rollback: true,
      healthGraceSeconds: 90,
      respectUpdateLabels: true,
      excludeServices: [],
    };
    const excludeServices = view.excludedServices;
    const respectLabels = run.trigger === "schedule" && options.respectUpdateLabels;
    if (options.onlyWhenUpdateAvailable) {
      const pending = pendingUpdateServices(stack.id, {
        services: appliedServices,
        excludeServices,
      }, { respectLabels });
      if (pending && pending.length === 0) {
        skipTarget(targetRow.id, "No image updates are available.");
        return;
      }
      if (pending?.length) appliedServices = pending;
    }
    config = updateConfig(options, appliedServices, excludeServices, respectLabels);
  }

  markTarget(targetRow.id, { status: "running", startedAt: new Date(), error: null });
  let operationId: string;
  try {
    if (task.action === "update" && config) {
      const operation = startAutoUpdateOperation(stack.id, actor, undefined, {
        config,
        trigger: run.trigger,
        taskRunId: run.id,
      });
      operationId = operation.id;
    } else {
      const operation = startComposeOperation({
        type: task.action,
        stackId: stack.id,
        args: taskComposeArgs(task.action, services),
        actor,
        deployed: task.action === "start",
        auditAction: `task.${task.action}`,
      });
      operationId = operation.id;
    }
  } catch (error) {
    markTarget(targetRow.id, {
      status: "failed",
      error: error instanceof Error ? error.message : "The operation could not start.",
      finishedAt: new Date(),
    });
    return;
  }

  markTarget(targetRow.id, { operationId, status: "running" });
  const timeout = task.action === "update" ? UPDATE_TIMEOUT_MS : LIFECYCLE_TIMEOUT_MS;
  const operationStatus = await waitForOperation(operationId, timeout);
  if (operationStatus === "timeout") {
    markTarget(targetRow.id, {
      status: "interrupted",
      error: `Operation did not finish within ${Math.round(timeout / 60_000)} minutes.`,
      finishedAt: new Date(),
    });
    return;
  }
  const status = targetStatusFromOperation(operationStatus);
  markTarget(targetRow.id, {
    status,
    error: status === "success" ? null : status === "interrupted" ? "The operation was cancelled." : "The operation failed.",
    finishedAt: new Date(),
  });
  if (task.action === "update" && status === "success") {
    markUpdateApplied(stack.id, uniqueServices(appliedServices), config?.excludeServices);
  }
  invalidateStackCache(stack.id);
}

async function runWithConcurrency<T>(items: T[], limit: number, run: (item: T) => Promise<void>) {
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      await run(items[index]);
    }
  });
  await Promise.all(workers);
}

function scheduleSource(task: TaskRow): TaskScheduleSource {
  return {
    scheduleKind: task.scheduleKind,
    timezone: task.timezone,
    onceAt: task.onceAt,
    intervalMinutes: task.intervalMinutes,
    cron: task.cron,
    enabled: task.enabled,
    completedAt: task.completedAt,
  };
}

function updateTaskAfterRun(task: TaskRow, status: TaskRunStatus, finishedAt: Date) {
  const current = db.select().from(schema.task).where(eq(schema.task.id, task.id)).get() ?? task;
  const base = {
    lastRunAt: finishedAt,
    lastStatus: status,
  };
  if (current.scheduleKind === "once") {
    if (status === "interrupted") {
      const next = current.enabled ? computeTaskNextRun(scheduleSource(current), finishedAt) : null;
      db.update(schema.task).set({
        ...base,
        nextRunAt: next ? new Date(next) : null,
      }).where(eq(schema.task.id, current.id)).run();
      return;
    }
    db.update(schema.task).set({
      ...base,
      enabled: false,
      completedAt: finishedAt,
      nextRunAt: null,
    }).where(eq(schema.task.id, current.id)).run();
    return;
  }

  const next = current.enabled
    ? computeTaskNextRun(scheduleSource(current), finishedAt)
    : null;
  db.update(schema.task).set({
    ...base,
    nextRunAt: next ? new Date(next) : null,
  }).where(eq(schema.task.id, current.id)).run();
}

function finalizeRun(
  run: TaskRunRow,
  task: TaskRow | null,
  statuses: TaskTargetStatus[],
  finishedAt: Date,
  forcedStatus?: TaskRunStatus,
  forcedError?: string | null,
): TaskRunStatus {
  const status = forcedStatus ?? aggregateTaskRunStatus(statuses);
  const targets = db.select().from(schema.taskRunTarget).where(eq(schema.taskRunTarget.runId, run.id)).all();
  const failure = targets.find((target) => target.status === "failed" || target.status === "interrupted");
  const error = forcedError
    ?? (status === "failed" || status === "partial" || status === "interrupted" ? failure?.error ?? null : null);
  db.update(schema.taskRun).set({
    status,
    summary: taskRunSummary(statuses),
    error,
    finishedAt,
  }).where(eq(schema.taskRun.id, run.id)).run();
  if (task) updateTaskAfterRun(task, status, finishedAt);
  return status;
}

export function createTaskRun(
  task: TaskRow,
  input: { trigger: "schedule" | "manual"; actorName: string; scheduledFor?: Date | null },
): TaskRunRow {
  const id = crypto.randomUUID();
  const now = new Date();
  db.insert(schema.taskRun).values({
    id,
    taskId: task.id,
    taskName: task.name,
    trigger: input.trigger,
    status: "running",
    scheduledFor: input.scheduledFor ?? null,
    startedAt: now,
    actorName: input.actorName,
    summary: "",
  }).run();
  return db.select().from(schema.taskRun).where(eq(schema.taskRun.id, id)).get()!;
}

export async function executeTaskRun(runId: string, actor: Actor = SCHEDULER_ACTOR): Promise<void> {
  const run = db.select().from(schema.taskRun).where(eq(schema.taskRun.id, runId)).get();
  if (!run || run.status !== "running") return;
  const task = run.taskId
    ? db.select().from(schema.task).where(eq(schema.task.id, run.taskId)).get() ?? null
    : null;
  if (!task) {
    db.update(schema.taskRun).set({
      status: "failed",
      summary: "Task no longer exists.",
      error: "Task no longer exists.",
      finishedAt: new Date(),
    }).where(eq(schema.taskRun.id, runId)).run();
    return;
  }

  try {
    const savedRows = db.select().from(schema.taskTarget)
      .where(eq(schema.taskTarget.taskId, task.id))
      .all();
    const savedTargets = savedTargetsFromRows(savedRows);
    const groupRows = db.select().from(schema.taskGroup)
      .where(eq(schema.taskGroup.taskId, task.id))
      .all();
    const groupIds = savedGroupIdsFromRows(groupRows);
    const resolution = resolveTaskTargetsDetailed({
      action: task.action,
      targetMode: task.targetMode,
      excludeStackIds: parseIds(task.excludeStackIds),
      groupIds,
      includeUngrouped: Boolean(task.includeUngrouped),
      updateOptions: taskUpdateOptionsFromRow(task),
    }, savedTargets, getTaskOwnerAccess(task.createdById));

    const targetRows: TaskRunTargetRow[] = [];
    const views = new Map<string, TaskTargetView>();
    for (const view of resolution.targets) {
      const stack = view.stackId ? getStackRow(view.stackId) : null;
      const host = stack ? getHostRow(stack.hostId) : null;
      const id = crypto.randomUUID();
      const now = new Date();
      const skipped = !view.available;
      db.insert(schema.taskRunTarget).values({
        id,
        runId: run.id,
        stackId: stack?.id ?? null,
        stackName: stack?.name ?? view.stackName,
        hostId: host?.id ?? null,
        hostName: host?.name ?? view.hostName,
        services: JSON.stringify(view.services),
        operationId: null,
        status: skipped ? "skipped" : "queued",
        error: skipped ? view.reason : null,
        startedAt: null,
        finishedAt: skipped ? now : null,
      }).run();
      targetRows.push(db.select().from(schema.taskRunTarget).where(eq(schema.taskRunTarget.id, id)).get()!);
      views.set(id, view);
    }

    const queued = targetRows.filter((target) => target.status === "queued");
    if (targetRows.length === 0) {
      finalizeRun(run, task, [], new Date());
      return;
    }
    const limit = task.action === "update" ? taskRunConcurrency() : 1;
    await runWithConcurrency(queued, limit, async (target) => {
      const view = views.get(target.id);
      if (!view) {
        skipTarget(target.id, "Target view is unavailable.");
        return;
      }
      if (task.action === "update") {
        await withUpdateSlot(() => processTarget(run, task, target, view, actor));
        return;
      }
      await processTarget(run, task, target, view, actor);
    });

    const finalTargets = db.select().from(schema.taskRunTarget)
      .where(eq(schema.taskRunTarget.runId, run.id))
      .all();
    finalizeRun(run, task, finalTargets.map((target) => target.status), new Date());
  } catch (error) {
    const message = error instanceof Error ? error.message : "The task run failed.";
    const failedAt = new Date();
    const unfinished = db.select().from(schema.taskRunTarget)
      .where(eq(schema.taskRunTarget.runId, run.id))
      .all()
      .filter((target) => target.status === "queued" || target.status === "running");
    for (const target of unfinished) {
      markTarget(target.id, {
        status: "interrupted",
        error: message,
        finishedAt: failedAt,
      });
    }
    db.update(schema.taskRun).set({
      status: "failed",
      summary: "The task run failed.",
      error: message,
      finishedAt: failedAt,
    }).where(eq(schema.taskRun.id, run.id)).run();
    if (run.taskId) {
      const current = db.select().from(schema.task).where(eq(schema.task.id, run.taskId)).get();
      if (current) updateTaskAfterRun(current, "failed", failedAt);
    }
  }
}

export function startTaskRun(
  task: TaskRow,
  input: { trigger: "schedule" | "manual"; actor: Actor; scheduledFor?: Date | null },
): TaskRunView {
  const run = createTaskRun(task, {
    trigger: input.trigger,
    actorName: input.actor.name,
    scheduledFor: input.scheduledFor,
  });
  void executeTaskRun(run.id, input.actor).catch((error) => {
    console.error("[cetus] task run failed", error);
  });
  const targets = db.select().from(schema.taskRunTarget)
    .where(eq(schema.taskRunTarget.runId, run.id))
    .all();
  return taskRunToView(run, targets);
}

export function startScheduledTaskRun(task: TaskRow, scheduledFor: Date | null): TaskRunView {
  return startTaskRun(task, {
    trigger: "schedule",
    actor: SCHEDULER_ACTOR,
    scheduledFor,
  });
}

export function recordMissedTaskRun(task: TaskRow, scheduledFor: Date | null, now: Date = new Date()) {
  const id = crypto.randomUUID();
  db.insert(schema.taskRun).values({
    id,
    taskId: task.id,
    taskName: task.name,
    trigger: "schedule",
    status: "missed",
    scheduledFor,
    startedAt: now,
    finishedAt: now,
    actorName: SCHEDULER_ACTOR.name,
    summary: "Missed while the manager was offline.",
  }).run();
  db.update(schema.task).set({
    lastRunAt: now,
    lastStatus: "missed",
  }).where(eq(schema.task.id, task.id)).run();
}

export function recoverInterruptedTaskRuns() {
  const running = db.select().from(schema.taskRun).where(eq(schema.taskRun.status, "running")).all();
  for (const run of running) {
    const task = run.taskId
      ? db.select().from(schema.task).where(eq(schema.task.id, run.taskId)).get() ?? null
      : null;
    let targets = db.select().from(schema.taskRunTarget).where(eq(schema.taskRunTarget.runId, run.id)).all();
    for (const target of targets) {
      if (target.status !== "queued" && target.status !== "running") continue;
      if (!target.operationId) continue;
      const operation = getOperation(target.operationId);
      if (!operation || operation.status === "queued" || operation.status === "running") continue;
      markTarget(target.id, {
        status: targetStatusFromOperation(operation.status),
        error: operation.status === "success" ? null : "The operation finished while the manager was restarting.",
        finishedAt: operation.finishedAt ? new Date(operation.finishedAt) : new Date(),
      });
    }
    targets = db.select().from(schema.taskRunTarget).where(eq(schema.taskRunTarget.runId, run.id)).all();
    const allTerminal = targets.every((target) => TERMINAL_TARGET_STATUSES.includes(target.status));
    if (allTerminal) {
      finalizeRun(run, task, targets.map((target) => target.status), new Date());
      continue;
    }
    const now = new Date();
    for (const target of targets) {
      if (target.status !== "queued" && target.status !== "running") continue;
      markTarget(target.id, {
        status: "interrupted",
        error: "Manager restarted during the run.",
        finishedAt: now,
      });
    }
    const finalTargets = db.select().from(schema.taskRunTarget).where(eq(schema.taskRunTarget.runId, run.id)).all();
    finalizeRun(
      run,
      task,
      finalTargets.map((target) => target.status),
      now,
      "interrupted",
      "Manager restarted during the run.",
    );
  }
}

export function taskRunTargetToView(row: TaskRunTargetRow): TaskRunTargetView {
  return {
    id: row.id,
    stackId: row.stackId,
    stackName: row.stackName,
    hostId: row.hostId,
    hostName: row.hostName,
    services: parseServices(row.services),
    operationId: row.operationId,
    status: row.status,
    error: row.error,
    startedAt: isoOrNull(row.startedAt),
    finishedAt: isoOrNull(row.finishedAt),
  };
}

export function taskRunToView(run: TaskRunRow, targets: TaskRunTargetRow[]): TaskRunView {
  return {
    id: run.id,
    taskId: run.taskId,
    taskName: run.taskName,
    trigger: run.trigger,
    status: run.status,
    scheduledFor: isoOrNull(run.scheduledFor),
    startedAt: isoOrNull(run.startedAt) ?? new Date(0).toISOString(),
    finishedAt: isoOrNull(run.finishedAt),
    actorName: run.actorName,
    summary: run.summary,
    error: run.error,
    targets: targets.map(taskRunTargetToView),
  };
}
