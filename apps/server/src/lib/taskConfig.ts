import {
  DEFAULT_TASK_UPDATE_OPTIONS,
  TASK_ACTIONS,
  normalizeTaskUpdateOptions,
} from "@shared/tasks.ts";
import type {
  TaskAction,
  TaskDetail,
  TaskRunStatus,
  TaskSchedule,
  TaskScheduleKind,
  TaskSummary,
  TaskTargetInput,
  TaskTargetMode,
  TaskUpdateOptions,
} from "@shared/tasks.ts";
import * as schema from "../db/schema.ts";
import { isValidCron } from "./cron.ts";
import { ApiError } from "./errors.ts";
import { isCetusWorkerStackName } from "./cetusWorker.ts";
import { getStackRow } from "./stacks.ts";
import { isCetusLifecycleTarget } from "./selfInfo.ts";

type TaskRow = typeof schema.task.$inferSelect;

const SERVER_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const TASK_RUN_STATUSES: TaskRunStatus[] = ["running", "success", "partial", "failed", "skipped", "missed", "interrupted"];
const TASK_SCHEDULE_KINDS: TaskScheduleKind[] = ["once", "interval", "cron"];
const TASK_TARGET_MODES: TaskTargetMode[] = ["all", "selected"];

export interface TaskKeyRestrictions {
  hostIds: string[];
  stackIds: string[];
}

export interface TaskStackRef {
  id: string;
  hostId: string;
  name: string;
  projectName: string;
  displayName?: string | null;
}

export interface NormalizedTaskTarget {
  stackId: string;
  stackName: string;
  services: string[];
  excludeServices: string[];
}

export interface NormalizedTaskInput {
  name: string;
  description: string;
  action: TaskAction;
  enabled: boolean;
  targetMode: TaskTargetMode;
  targets: NormalizedTaskTarget[];
  excludeStackIds: string[];
  schedule: TaskSchedule;
  updateOptions: TaskUpdateOptions | null;
}

export interface TaskValidationOptions {
  restrictions?: TaskKeyRestrictions;
  lookupStack?: (id: string) => TaskStackRef | null;
}

function fail(code: string, message: string): never {
  throw new ApiError(422, code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value.trim() : null;
}

export function normalizeServiceNames(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail("task_services_invalid", "Services must be a list.");
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") fail("task_services_invalid", "Service names must be strings.");
    if (entry.trim()) names.push(entry.trim());
  }
  return Array.from(new Set(names));
}

function normalizeIdList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail("task_exclude_invalid", "Excluded stacks must be a list.");
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") fail("task_exclude_invalid", "Excluded stack ids must be strings.");
    if (entry.trim()) ids.push(entry.trim());
  }
  return Array.from(new Set(ids));
}

function normalizeTimezone(value: unknown): string {
  const timezone = text(value) || SERVER_TIMEZONE;
  if (!isValidTimezone(timezone)) {
    fail("task_timezone_invalid", `Unknown timezone: ${timezone}`);
  }
  return timezone;
}

export function isValidTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function normalizeSchedule(raw: unknown): TaskSchedule {
  if (!isRecord(raw)) fail("task_schedule_invalid", "A schedule is required.");
  const kind = String(raw.kind ?? "") as TaskScheduleKind;
  if (!TASK_SCHEDULE_KINDS.includes(kind)) {
    fail("task_schedule_kind_invalid", "Schedule kind must be once, interval, or cron.");
  }
  const timezone = normalizeTimezone(raw.timezone);

  if (kind === "once") {
    const onceRaw = text(raw.onceAt);
    if (!onceRaw) fail("task_once_at_invalid", "A one-time task needs a run time.");
    const onceAt = new Date(onceRaw);
    if (Number.isNaN(onceAt.getTime())) {
      fail("task_once_at_invalid", "The one-time run time must be a valid date.");
    }
    return {
      kind,
      timezone,
      onceAt: onceAt.toISOString(),
      intervalMinutes: null,
      cron: null,
    };
  }

  if (kind === "interval") {
    const interval = Number(raw.intervalMinutes);
    if (!Number.isInteger(interval) || interval < 1 || interval > 43_200) {
      fail("task_interval_invalid", "Interval minutes must be a whole number between 1 and 43200 (30 days).");
    }
    return {
      kind,
      timezone,
      onceAt: null,
      intervalMinutes: interval,
      cron: null,
    };
  }

  const cron = text(raw.cron);
  if (!cron || !isValidCron(cron)) {
    fail("task_cron_invalid", "Cron must be a valid five-field expression.");
  }
  return {
    kind,
    timezone,
    onceAt: null,
    intervalMinutes: null,
    cron,
  };
}

function normalizeUpdateOptions(raw: unknown, action: TaskAction): TaskUpdateOptions | null {
  if (action !== "update") return null;
  if (raw === undefined || raw === null) return { ...DEFAULT_TASK_UPDATE_OPTIONS };
  if (!isRecord(raw)) fail("task_update_options_invalid", "Update options must be an object.");
  if (raw.healthGraceSeconds !== undefined) {
    const grace = Number(raw.healthGraceSeconds);
    if (!Number.isFinite(grace) || grace < 10 || grace > 600) {
      fail("task_grace_invalid", "Health grace must be between 10 and 600 seconds.");
    }
  }
  if (raw.excludeServices !== undefined && raw.excludeServices !== null) {
    if (!Array.isArray(raw.excludeServices)) {
      fail("task_services_invalid", "Excluded services must be a list.");
    }
    if (raw.excludeServices.some((entry) => typeof entry !== "string")) {
      fail("task_services_invalid", "Service names must be strings.");
    }
  }
  const options = normalizeTaskUpdateOptions(raw as Partial<TaskUpdateOptions>);
  if (options.healthGraceSeconds < 10 || options.healthGraceSeconds > 600) {
    fail("task_grace_invalid", "Health grace must be between 10 and 600 seconds.");
  }
  return options;
}

function restricted(restrictions: TaskKeyRestrictions | undefined) {
  return Boolean(restrictions && (restrictions.hostIds.length > 0 || restrictions.stackIds.length > 0));
}

function stackAllowed(stack: TaskStackRef, restrictions: TaskKeyRestrictions) {
  if (restrictions.hostIds.length > 0 && !restrictions.hostIds.includes(stack.hostId)) return false;
  if (restrictions.stackIds.length > 0 && !restrictions.stackIds.includes(stack.id)) return false;
  return true;
}

function isLifecycleAction(action: TaskAction) {
  return action === "start" || action === "stop" || action === "restart" || action === "down";
}

export function validateTaskInput(input: unknown, options: TaskValidationOptions = {}): NormalizedTaskInput {
  if (!isRecord(input)) fail("task_invalid", "Task body must be a JSON object.");
  const lookupStack = options.lookupStack ?? ((id: string) => getStackRow(id));

  const name = text(input.name);
  if (!name) fail("task_name_invalid", "Task name is required.");
  if (name.length > 120) fail("task_name_invalid", "Task name must be 120 characters or fewer.");

  const descriptionRaw = input.description;
  if (descriptionRaw !== undefined && descriptionRaw !== null && typeof descriptionRaw !== "string") {
    fail("task_description_invalid", "Description must be text.");
  }
  const description = typeof descriptionRaw === "string" ? descriptionRaw.trim() : "";
  if (description.length > 500) fail("task_description_invalid", "Description must be 500 characters or fewer.");

  const action = String(input.action ?? "") as TaskAction;
  if (!TASK_ACTIONS.includes(action)) {
    fail("task_action_invalid", "Action must be update, start, stop, restart, or down.");
  }

  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    fail("task_enabled_invalid", "Enabled must be true or false.");
  }

  const targetMode = String(input.targetMode ?? "") as TaskTargetMode;
  if (!TASK_TARGET_MODES.includes(targetMode)) {
    fail("task_target_mode_invalid", "Target mode must be all or selected.");
  }

  const rawTargets = input.targets === undefined || input.targets === null ? [] : input.targets;
  if (!Array.isArray(rawTargets)) fail("task_targets_invalid", "Targets must be a list.");
  const targets: NormalizedTaskTarget[] = [];
  const seenStacks = new Set<string>();
  for (const rawTarget of rawTargets) {
    if (!isRecord(rawTarget)) fail("task_targets_invalid", "Every target must be an object.");
    const stackId = text(rawTarget.stackId);
    if (!stackId) fail("task_targets_invalid", "Every target needs a stack id.");
    if (seenStacks.has(stackId)) {
      fail("task_target_duplicate", "A stack can only be targeted once.");
    }
    const stack = lookupStack(stackId);
    if (!stack) fail("task_stack_not_found", "A targeted stack no longer exists.");
    seenStacks.add(stackId);
    if (isLifecycleAction(action) && (isCetusLifecycleTarget(stack) || isCetusWorkerStackName(stack.name, stack.projectName))) {
      fail("task_cetus_target_forbidden", "Lifecycle tasks cannot target the Cetus manager or a Cetus worker stack.");
    }
    if (rawTarget.services !== undefined && !Array.isArray(rawTarget.services)) {
      fail("task_services_invalid", "Target services must be a list.");
    }
    if (rawTarget.excludeServices !== undefined && !Array.isArray(rawTarget.excludeServices)) {
      fail("task_services_invalid", "Excluded target services must be a list.");
    }
    targets.push({
      stackId,
      stackName: stack.displayName || stack.name,
      services: normalizeServiceNames(rawTarget.services),
      excludeServices: normalizeServiceNames(rawTarget.excludeServices),
    });
  }

  if (targetMode === "all") {
    if (targets.length > 0) fail("task_targets_invalid", "All-stack tasks cannot list individual targets.");
    if (restricted(options.restrictions)) {
      throw new ApiError(403, "target_forbidden", "A host- or stack-restricted key cannot create or see all-stack tasks.");
    }
  } else if (targets.length === 0) {
    fail("task_targets_invalid", "Select at least one stack for this task.");
  }

  if (targetMode === "selected" && options.restrictions && restricted(options.restrictions)) {
    for (const target of targets) {
      const stack = lookupStack(target.stackId);
      if (!stack || !stackAllowed(stack, options.restrictions)) {
        throw new ApiError(403, "target_forbidden", "This key is restricted to other hosts or stacks.");
      }
    }
  }

  if (action === "down") {
    if (targetMode !== "selected") {
      fail("task_down_targets_invalid", "Down tasks must target specific stacks.");
    }
    if (targets.some((target) => target.services.length > 0 || target.excludeServices.length > 0)) {
      fail("task_down_services_invalid", "Down tasks cannot target individual services.");
    }
  }

  const schedule = normalizeSchedule(input.schedule);
  if (input.excludeStackIds !== undefined && input.excludeStackIds !== null && !Array.isArray(input.excludeStackIds)) {
    fail("task_exclude_invalid", "Excluded stacks must be a list.");
  }
  const excludeStackIds = targetMode === "all" ? normalizeIdList(input.excludeStackIds) : [];
  const updateOptions = normalizeUpdateOptions(input.updateOptions, action);

  return {
    name,
    description,
    action,
    enabled: typeof input.enabled === "boolean" ? input.enabled : true,
    targetMode,
    targets,
    excludeStackIds,
    schedule,
    updateOptions,
  };
}

export function taskScheduleFromRow(row: TaskRow): TaskSchedule {
  return {
    kind: row.scheduleKind,
    timezone: row.timezone,
    onceAt: isoOrNull(row.onceAt),
    intervalMinutes: row.intervalMinutes ?? null,
    cron: row.cron ?? null,
  };
}

export function taskUpdateOptionsFromRow(row: TaskRow): TaskUpdateOptions | null {
  if (row.action !== "update") return null;
  try {
    return normalizeTaskUpdateOptions(JSON.parse(row.updateOptions) as Partial<TaskUpdateOptions>);
  } catch {
    return { ...DEFAULT_TASK_UPDATE_OPTIONS };
  }
}

function parseStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function savedTargetsFromRows(rows: Array<typeof schema.taskTarget.$inferSelect>): NormalizedTaskTarget[] {
  return rows
    .slice()
    .sort((a, b) => a.position - b.position)
    .map((row) => ({
      stackId: row.stackId ?? "",
      stackName: row.stackName || row.stackId || "Removed stack",
      services: parseStringArray(row.services),
      excludeServices: parseStringArray(row.excludeServices),
    }));
}

function lastStatus(value: string | null): TaskRunStatus | null {
  return value && TASK_RUN_STATUSES.includes(value as TaskRunStatus) ? value as TaskRunStatus : null;
}

export function isoOrNull(value: Date | string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function taskSummaryFromRow(
  row: TaskRow,
  resolvedTargets: Array<{ displayName: string }>,
  running = false,
): TaskSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    action: row.action,
    enabled: row.enabled,
    targetMode: row.targetMode,
    targetCount: resolvedTargets.length,
    targetPreview: resolvedTargets.slice(0, 3).map((target) => target.displayName),
    excludeCount: parseStringArray(row.excludeStackIds).length,
    schedule: taskScheduleFromRow(row),
    nextRunAt: isoOrNull(row.nextRunAt),
    lastRunAt: isoOrNull(row.lastRunAt),
    lastStatus: lastStatus(row.lastStatus),
    running,
    createdAt: isoOrNull(row.createdAt) ?? new Date(0).toISOString(),
    updatedAt: isoOrNull(row.updatedAt) ?? new Date(0).toISOString(),
    createdBy: row.createdBy,
    completedAt: isoOrNull(row.completedAt),
  };
}

export function taskDetailFromRow(
  row: TaskRow,
  savedTargets: NormalizedTaskTarget[],
  resolvedTargets: TaskDetail["resolvedTargets"],
  warnings: string[],
  running = false,
): TaskDetail {
  return {
    ...taskSummaryFromRow(row, resolvedTargets, running),
    targets: savedTargets.map((target) => ({
      stackId: target.stackId,
      stackName: target.stackName,
      services: target.services,
      excludeServices: target.excludeServices,
    } satisfies TaskTargetInput)),
    excludeStackIds: parseStringArray(row.excludeStackIds),
    updateOptions: taskUpdateOptionsFromRow(row),
    resolvedTargets,
    warnings,
  };
}
