import { desc, eq, inArray, lt } from "drizzle-orm";
import { db, runDatabaseMaintenance } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { isCetusWorkerStackName } from "./cetusWorker.ts";
import { cronMatches, isValidCron } from "./cron.ts";
import { checkStacksForUpdates, readUpdateCheck } from "./updateCheckState.ts";
import { createBackup, listBackups } from "./backups.ts";
import { refreshManagerRegistryConfig } from "./registries.ts";
import { pruneUpdateQueue } from "./updateQueue.ts";
import { config } from "../config.ts";

let checksStarted = false;
let backupsStarted = false;
let backupTicking = false;
let retentionStarted = false;

async function runUpdateCheckSweep() {
  try {
    refreshManagerRegistryConfig();
    const cutoff = Date.now() - 60 * 60 * 1_000;
    const rows = db.select().from(schema.stack).all().filter((row) => {
      if (row.status === "updating") return false;
      if (isCetusWorkerStackName(row.name, row.projectName)) return false;
      const cached = readUpdateCheck(row.id);
      return !cached || new Date(cached.checkedAt).getTime() < cutoff;
    });
    if (!rows.length) return;
    const outcomes = await checkStacksForUpdates(rows);
    const checked = outcomes.filter((outcome) => outcome.result).length;
    const available = outcomes.filter((outcome) => outcome.result?.available).length;
    console.log(`[cetus] update check: ${checked}/${rows.length} stacks checked, ${available} with updates`);
  } catch (error) {
    console.error("[cetus] update check sweep failed", error);
  }
}

export function startUpdateCheckScheduler() {
  if (checksStarted) return;
  checksStarted = true;
  if (!config.updateCheckEnabled) {
    console.log("[cetus] registry update checks are disabled");
    return;
  }
  setTimeout(() => {
    void runUpdateCheckSweep();
  }, 15_000);
  setInterval(() => {
    void runUpdateCheckSweep();
  }, 6 * 60 * 60 * 1_000);
}

async function runBackupTick() {
  if (!config.backupEnabled || backupTicking) return;
  if (!isValidCron(config.backupCron)) return;
  const now = new Date();
  if (!cronMatches(config.backupCron, now, config.backupTimezone)) return;
  const recent = listBackups().find((backup) =>
    backup.actorName === "scheduler" &&
    backup.status === "complete" &&
    now.getTime() - new Date(backup.createdAt).getTime() < 50 * 60 * 1_000
  );
  if (recent) return;
  backupTicking = true;
  try {
    const backup = await createBackup({ actorName: "scheduler", reason: "scheduled" });
    console.log(`[cetus] scheduled backup complete: ${backup.filename} (${backup.size} bytes)`);
  } catch (error) {
    console.error("[cetus] scheduled backup failed", error);
  } finally {
    backupTicking = false;
  }
}

function pruneTaskRuns() {
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000);
  db.delete(schema.taskRun).where(lt(schema.taskRun.startedAt, cutoff)).run();

  const taskIds = db.select({ taskId: schema.taskRun.taskId }).from(schema.taskRun).all()
    .map((row) => row.taskId)
    .filter((taskId): taskId is string => Boolean(taskId));
  for (const taskId of new Set(taskIds)) {
    const stale = db.select({ id: schema.taskRun.id }).from(schema.taskRun)
      .where(eq(schema.taskRun.taskId, taskId))
      .orderBy(desc(schema.taskRun.startedAt))
      .all()
      .slice(200);
    if (stale.length > 0) {
      db.delete(schema.taskRun).where(inArray(schema.taskRun.id, stale.map((row) => row.id))).run();
    }
  }
}

function pruneExpiredRecords() {
  const now = Date.now();
  const auditCutoff = new Date(now - config.auditRetentionDays * 24 * 60 * 60 * 1_000);
  const deliveryCutoff = new Date(now - config.notificationRetentionDays * 24 * 60 * 60 * 1_000);
  db.delete(schema.auditLog).where(lt(schema.auditLog.createdAt, auditCutoff)).run();
  db.delete(schema.notificationDelivery)
    .where(lt(schema.notificationDelivery.createdAt, deliveryCutoff))
    .run();
  pruneUpdateQueue();
  pruneTaskRuns();
  runDatabaseMaintenance();
}

export function startRetentionScheduler() {
  if (retentionStarted) return;
  retentionStarted = true;
  setTimeout(pruneExpiredRecords, 30_000);
  setInterval(pruneExpiredRecords, 24 * 60 * 60 * 1_000);
}

export function startBackupScheduler() {
  if (backupsStarted) return;
  backupsStarted = true;
  if (!config.backupEnabled) {
    console.log("[cetus] scheduled backups are disabled");
    return;
  }
  if (!isValidCron(config.backupCron)) {
    console.warn(`[cetus] backup cron "${config.backupCron}" is invalid; scheduled backups are idle`);
    return;
  }
  console.log(`[cetus] scheduled backups: ${config.backupCron} (${config.backupTimezone}), keeping ${config.backupKeep}`);
  setTimeout(() => {
    void runBackupTick();
  }, 20_000);
  setInterval(() => {
    void runBackupTick();
  }, 60_000);
}
