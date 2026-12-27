export const TASK_ACTIONS = ["update", "start", "stop", "restart", "down"] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];

export const TASK_ACTION_LABELS: Record<TaskAction, string> = {
  update: "Update images",
  start: "Start",
  stop: "Stop",
  restart: "Restart",
  down: "Stop and remove",
};

export type TaskTargetMode = "all" | "selected" | "group";
export type TaskTrigger = "schedule" | "manual";
export type TaskScheduleKind = "once" | "interval" | "cron";

export type TaskRunStatus =
  | "running"
  | "success"
  | "partial"
  | "failed"
  | "skipped"
  | "missed"
  | "interrupted";

export type TaskTargetStatus = "queued" | "running" | "success" | "failed" | "skipped" | "interrupted";

export interface TaskSchedule {
  kind: TaskScheduleKind;
  timezone: string;
  onceAt: string | null;
  intervalMinutes: number | null;
  cron: string | null;
}

export interface TaskUpdateOptions {
  onlyWhenUpdateAvailable: boolean;
  healthCheck: boolean;
  rollback: boolean;
  healthGraceSeconds: number;
  respectUpdateLabels: boolean;
  excludeServices: string[];
}

export interface TaskTargetInput {
  stackId: string;
  stackName?: string;
  services?: string[];
  excludeServices?: string[];
}

export interface TaskInput {
  name: string;
  description?: string;
  action: TaskAction;
  enabled: boolean;
  targetMode: TaskTargetMode;
  targets: TaskTargetInput[];
  excludeStackIds: string[];
  groupIds?: string[];
  includeUngrouped?: boolean;
  schedule: TaskSchedule;
  updateOptions?: TaskUpdateOptions;
  acknowledged?: boolean;
  expectedUpdatedAt?: string;
}

export interface TaskTargetView {
  stackId: string;
  stackName: string;
  displayName: string;
  hostId: string;
  hostName: string;
  hostKind: "local" | "worker";
  stackStatus: string;
  services: string[];
  excludedServices: string[];
  available: boolean;
  reason: string | null;
}

export interface TaskSummary {
  id: string;
  name: string;
  description: string;
  action: TaskAction;
  enabled: boolean;
  targetMode: TaskTargetMode;
  targetCount: number;
  targetPreview: string[];
  excludeCount: number;
  schedule: TaskSchedule;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: TaskRunStatus | null;
  running: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  completedAt: string | null;
}

export interface TaskDetail extends TaskSummary {
  targets: TaskTargetInput[];
  excludeStackIds: string[];
  groupIds: string[];
  includeUngrouped: boolean;
  updateOptions: TaskUpdateOptions | null;
  resolvedTargets: TaskTargetView[];
  warnings: string[];
}

export interface TaskPreview {
  targets: TaskTargetView[];
  nextRuns: string[];
  warnings: string[];
}

export interface TaskRunTargetView {
  id: string;
  stackId: string | null;
  stackName: string;
  hostId: string | null;
  hostName: string;
  services: string[];
  operationId: string | null;
  status: TaskTargetStatus;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TaskRunView {
  id: string;
  taskId: string | null;
  taskName: string;
  trigger: TaskTrigger;
  status: TaskRunStatus;
  scheduledFor: string | null;
  startedAt: string;
  finishedAt: string | null;
  actorName: string;
  summary: string;
  error: string | null;
  targets: TaskRunTargetView[];
}

export interface TaskMigrationReport {
  imported: number;
  skipped: string[];
  at: string;
}

export interface TaskListResponse {
  tasks: TaskSummary[];
  migration: TaskMigrationReport | null;
}

export const DEFAULT_TASK_UPDATE_OPTIONS: TaskUpdateOptions = {
  onlyWhenUpdateAvailable: true,
  healthCheck: true,
  rollback: true,
  healthGraceSeconds: 90,
  respectUpdateLabels: true,
  excludeServices: [],
};

export function normalizeTaskUpdateOptions(
  input: Partial<TaskUpdateOptions> | null | undefined,
): TaskUpdateOptions {
  const value = input ?? {};
  const grace = Number(value.healthGraceSeconds);
  return {
    onlyWhenUpdateAvailable: typeof value.onlyWhenUpdateAvailable === "boolean"
      ? value.onlyWhenUpdateAvailable
      : DEFAULT_TASK_UPDATE_OPTIONS.onlyWhenUpdateAvailable,
    healthCheck: typeof value.healthCheck === "boolean"
      ? value.healthCheck
      : DEFAULT_TASK_UPDATE_OPTIONS.healthCheck,
    rollback: typeof value.rollback === "boolean"
      ? value.rollback
      : DEFAULT_TASK_UPDATE_OPTIONS.rollback,
    healthGraceSeconds: Number.isFinite(grace)
      ? grace
      : DEFAULT_TASK_UPDATE_OPTIONS.healthGraceSeconds,
    respectUpdateLabels: typeof value.respectUpdateLabels === "boolean"
      ? value.respectUpdateLabels
      : DEFAULT_TASK_UPDATE_OPTIONS.respectUpdateLabels,
    excludeServices: Array.isArray(value.excludeServices)
      ? Array.from(new Set(value.excludeServices.map(String).map((name) => name.trim()).filter(Boolean)))
      : [],
  };
}
