import { and, eq, lte } from "drizzle-orm";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { computeTaskNextRun } from "./taskSchedule.ts";
import {
  recordMissedTaskRun,
  recoverInterruptedTaskRuns,
  startScheduledTaskRun,
} from "./taskRunner.ts";

type TaskRow = typeof schema.task.$inferSelect;

let started = false;
let ticking = false;
const OVERDUE_GRACE_MS = 90_000;
const DUPLICATE_GUARD_MS = 60_000;

function scheduleSource(task: TaskRow) {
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

function setNextRun(task: TaskRow, nextRunAt: string | null) {
  db.update(schema.task).set({
    nextRunAt: nextRunAt ? new Date(nextRunAt) : null,
  }).where(eq(schema.task.id, task.id)).run();
}

function runningRun(taskId: string) {
  return db.select({ id: schema.taskRun.id }).from(schema.taskRun).where(and(
    eq(schema.taskRun.taskId, taskId),
    eq(schema.taskRun.status, "running"),
  )).get() ?? null;
}

export function refreshMissingTaskNextRuns() {
  const tasks = db.select().from(schema.task).all();
  for (const task of tasks) {
    if (!task.enabled) {
      if (task.nextRunAt) setNextRun(task, null);
      continue;
    }
    if (task.nextRunAt) continue;
    setNextRun(task, computeTaskNextRun(scheduleSource(task)));
  }
}

export function catchUpMissedTasks(now: Date = new Date()) {
  const onceTasks = db.select().from(schema.task).where(and(
    eq(schema.task.enabled, true),
    eq(schema.task.scheduleKind, "once"),
  )).all();
  for (const task of onceTasks) {
    if (task.completedAt || !task.onceAt) continue;
    if (task.onceAt.getTime() > now.getTime()) continue;
    if (runningRun(task.id)) continue;
    try {
      startScheduledTaskRun(task, task.onceAt);
    } catch (error) {
      console.error(`[cetus] task catch-up failed for ${task.name}`, error);
    }
  }

  const recurring = db.select().from(schema.task).where(eq(schema.task.enabled, true)).all()
    .filter((task) => task.scheduleKind !== "once")
    .filter((task) => task.nextRunAt && task.nextRunAt.getTime() <= now.getTime() - OVERDUE_GRACE_MS);
  for (const task of recurring) {
    if (runningRun(task.id)) continue;
    try {
      recordMissedTaskRun(task, task.nextRunAt, now);
      setNextRun(task, computeTaskNextRun(scheduleSource(task), now));
    } catch (error) {
      console.error(`[cetus] task catch-up failed for ${task.name}`, error);
    }
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = new Date();
    const due = db.select().from(schema.task).where(and(
      eq(schema.task.enabled, true),
      lte(schema.task.nextRunAt, now),
    )).all();
    for (const task of due) {
      try {
        if (runningRun(task.id)) {
          setNextRun(task, new Date(now.getTime() + DUPLICATE_GUARD_MS).toISOString());
          continue;
        }
        if (task.lastRunAt && now.getTime() - task.lastRunAt.getTime() < DUPLICATE_GUARD_MS) {
          setNextRun(task, computeTaskNextRun(scheduleSource(task), now));
          continue;
        }
        startScheduledTaskRun(task, task.nextRunAt);
      } catch (error) {
        console.error(`[cetus] task start failed for ${task.name}`, error);
      }
    }
  } catch (error) {
    console.error("[cetus] task scheduler tick failed", error);
  } finally {
    ticking = false;
  }
}

export function startTaskScheduler() {
  if (started) return;
  started = true;
  try {
    recoverInterruptedTaskRuns();
  } catch (error) {
    console.error("[cetus] task run recovery failed", error);
  }
  try {
    catchUpMissedTasks();
  } catch (error) {
    console.error("[cetus] task catch-up failed", error);
  }
  try {
    refreshMissingTaskNextRuns();
  } catch (error) {
    console.error("[cetus] task next-run refresh failed", error);
  }
  setInterval(() => {
    void tick();
  }, 15_000);
}
