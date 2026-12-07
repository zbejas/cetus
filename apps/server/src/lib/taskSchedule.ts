import type { TaskScheduleKind } from "@shared/tasks.ts";
import { nextCronDate } from "./cron.ts";

export interface TaskScheduleSource {
  scheduleKind: TaskScheduleKind;
  timezone: string;
  onceAt: Date | string | null;
  intervalMinutes: number | null;
  cron: string | null;
  enabled?: boolean;
  completedAt?: Date | string | null;
}

function parseDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function minuteMs(minutes: number) {
  return Math.max(1, Math.floor(minutes)) * 60_000;
}

export function computeTaskNextRun(task: TaskScheduleSource, from: Date = new Date()): string | null {
  if (task.enabled === false) return null;
  if (task.scheduleKind === "once") {
    if (task.completedAt) return null;
    return parseDate(task.onceAt)?.toISOString() ?? null;
  }
  if (task.scheduleKind === "interval") {
    if (!task.intervalMinutes || task.intervalMinutes < 1) return null;
    return new Date(from.getTime() + minuteMs(task.intervalMinutes)).toISOString();
  }
  if (!task.cron) return null;
  return nextCronDate(task.cron, task.timezone || "UTC", from);
}

export function nextTaskRuns(task: TaskScheduleSource, from: Date = new Date(), count = 3): string[] {
  const limit = Math.max(0, Math.min(Math.floor(count), 50));
  if (limit === 0) return [];
  if (task.enabled === false) return [];

  if (task.scheduleKind === "once") {
    if (task.completedAt) return [];
    const onceAt = parseDate(task.onceAt);
    return onceAt ? [onceAt.toISOString()] : [];
  }

  if (task.scheduleKind === "interval") {
    if (!task.intervalMinutes || task.intervalMinutes < 1) return [];
    return Array.from({ length: limit }, (_, index) =>
      new Date(from.getTime() + minuteMs(task.intervalMinutes!) * (index + 1)).toISOString(),
    );
  }

  if (!task.cron) return [];
  const runs: string[] = [];
  let cursor = from;
  for (let index = 0; index < limit; index += 1) {
    const next = nextCronDate(task.cron, task.timezone || "UTC", cursor);
    if (!next) break;
    runs.push(next);
    cursor = new Date(next);
  }
  return runs;
}
