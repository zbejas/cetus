import fs from "node:fs";
import path from "node:path";
import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { db, runDatabaseMaintenance } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { isCetusWorkerStack } from "./cetusWorker.ts";
import { cronMatches, isValidCron } from "./cron.ts";
import { checkStacksForUpdates, readUpdateCheck } from "./updateCheckState.ts";
import { createBackup, listBackups } from "./backups.ts";
import { refreshManagerRegistryConfig } from "./registries.ts";
import { pruneUpdateQueue } from "./updateQueue.ts";
import { pruneStackSnapshotHistory } from "./stacks.ts";
import { config } from "../config.ts";

let checksStarted = false;
let backupsStarted = false;
let backupTicking = false;
let retentionStarted = false;

export function isUpdateSweepEligible(row: {
  id: string;
  status: string;
  name: string;
  projectName: string;
  cetusRole?: "manager" | "worker" | null;
}, now = Date.now()) {
  if (row.status === "updating") return false;
  if (isCetusWorkerStack(row)) return false;
  const cached = readUpdateCheck(row.id);
  return !cached || new Date(cached.checkedAt).getTime() < now - 60 * 60 * 1_000;
}

async function runUpdateCheckSweep() {
  try {
    refreshManagerRegistryConfig();
    const rows = db.select().from(schema.stack).all().filter((row) => isUpdateSweepEligible(row));
    if (!rows.length) return;
    const outcomes = await checkStacksForUpdates(rows);
    const checked = outcomes.filter((outcome) => outcome.result).length;
    const failed = outcomes.filter((outcome) => !outcome.result);
    const available = outcomes.filter((outcome) => outcome.result?.available).length;
    console.log(`[cetus] update check: ${checked}/${rows.length} stacks checked, ${failed.length} failed, ${available} with updates`);
    if (failed.length > 0) {
      const sample = failed.slice(0, 5)
        .map((outcome) => `${outcome.stackName}: ${outcome.error ?? "unknown error"}`)
        .join("; ");
      const more = failed.length > 5 ? `; ${failed.length - 5} more` : "";
      console.warn(`[cetus] update check failed for ${failed.length} stack(s): ${sample}${more}`);
    }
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

function pruneOperations(now: number) {
  const cutoff = new Date(now - config.operationRetentionDays * 24 * 60 * 60 * 1_000);
  const expired = db.select({ id: schema.operation.id }).from(schema.operation)
    .where(and(
      lt(schema.operation.startedAt, cutoff),
      inArray(schema.operation.status, ["success", "failed", "cancelled"]),
    ))
    .all();
  if (expired.length > 0) {
    db.delete(schema.operation)
      .where(inArray(schema.operation.id, expired.map((row) => row.id)))
      .run();
  }

  const operationsDir = config.operationsDir;
  for (const row of expired) {
    try {
      fs.rmSync(path.join(operationsDir, `${row.id}.log`), { force: true });
    } catch {
      // Leave a log that cannot be removed for the next retention pass.
    }
  }

  const remainingIds = new Set(
    db.select({ id: schema.operation.id }).from(schema.operation).all().map((row) => row.id),
  );
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(operationsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoffMs = cutoff.getTime();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const isSelfUpdate = name.startsWith("self-update-")
      && (name.endsWith(".log") || name.endsWith(".json"));
    const isOperationLog = name.endsWith(".log") && !name.startsWith("self-update-");
    if (!isSelfUpdate && !isOperationLog) continue;
    if (isOperationLog && remainingIds.has(name.slice(0, -".log".length))) continue;
    const fullPath = path.join(operationsDir, name);
    try {
      if (fs.statSync(fullPath).mtimeMs >= cutoffMs) continue;
      fs.rmSync(fullPath, { force: true });
    } catch {
      // Leave a file that cannot be removed for the next retention pass.
    }
  }
}

function pruneAuthRecords(now: number) {
  const nowDate = new Date(now);
  db.delete(schema.session).where(lt(schema.session.expiresAt, nowDate)).run();
  db.delete(schema.verification).where(lt(schema.verification.expiresAt, nowDate)).run();
}

function pruneSnapshotHistory(stacks: Array<typeof schema.stack.$inferSelect>) {
  const localHostIds = new Set(
    db.select({ id: schema.host.id, kind: schema.host.kind }).from(schema.host).all()
      .filter((host) => host.kind === "local")
      .map((host) => host.id),
  );
  for (const row of stacks) {
    if (!localHostIds.has(row.hostId)) continue;
    try {
      pruneStackSnapshotHistory(row);
    } catch (error) {
      console.warn(`[cetus] snapshot retention failed for stack ${row.name}`, error);
    }
  }
}

function pruneOrphanStackSettings(stacks: Array<typeof schema.stack.$inferSelect>) {
  const stackById = new Map(stacks.map((row) => [row.id, row]));
  const prefixes = ["updatecheck:", "autoupdate.next:"];
  const orphanKeys = db.select({ key: schema.setting.key }).from(schema.setting).all()
    .map((row) => row.key)
    .filter((key) => {
      const prefix = prefixes.find((candidate) => key.startsWith(candidate));
      if (!prefix) return false;
      const stack = stackById.get(key.slice(prefix.length));
      return !stack || isCetusWorkerStack(stack);
    });
  for (let index = 0; index < orphanKeys.length; index += 500) {
    db.delete(schema.setting)
      .where(inArray(schema.setting.key, orphanKeys.slice(index, index + 500)))
      .run();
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
  pruneOperations(now);
  pruneAuthRecords(now);
  const stacks = db.select().from(schema.stack).all();
  pruneSnapshotHistory(stacks);
  pruneOrphanStackSettings(stacks);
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
