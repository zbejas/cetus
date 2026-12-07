import type { TaskAction, TaskTargetInput, TaskTargetMode, TaskTargetView, TaskUpdateOptions } from "@shared/tasks.ts";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { isCetusWorkerStackName } from "./cetusWorker.ts";
import { isCetusLifecycleTarget } from "./selfInfo.ts";
import { readMetadata } from "./stacks.ts";
import type { TaskKeyRestrictions } from "./taskConfig.ts";

export interface TaskTargetStack {
  id: string;
  hostId: string;
  name: string;
  projectName: string;
  displayName: string;
  status: string;
}

export interface TaskTargetHost {
  id: string;
  name: string;
  kind: "local" | "worker";
  status: string;
}

export interface TaskTargetTask {
  action: TaskAction;
  targetMode: TaskTargetMode;
  excludeStackIds: string[];
  updateOptions: TaskUpdateOptions | null;
}

export interface BuildTaskTargetViewsInput {
  task: TaskTargetTask;
  savedTargets: TaskTargetInput[];
  stacks: TaskTargetStack[];
  hosts: TaskTargetHost[];
  restrictions?: TaskKeyRestrictions;
  isCetusLifecycle?: (stack: TaskTargetStack) => boolean;
}

export interface TaskTargetResolution {
  targets: TaskTargetView[];
  warnings: string[];
}

function defaultIsCetusLifecycle(stack: TaskTargetStack) {
  return isCetusWorkerStackName(stack.name, stack.projectName)
    || isCetusLifecycleTarget({ hostId: stack.hostId, projectName: stack.projectName });
}

function normalizeNames(value: string[] | undefined): string[] {
  return Array.from(new Set((value ?? []).map((entry) => entry.trim()).filter(Boolean)));
}

function isRestricted(restrictions: TaskKeyRestrictions | undefined) {
  return Boolean(restrictions && (restrictions.hostIds.length > 0 || restrictions.stackIds.length > 0));
}

function stackAllowed(stack: TaskTargetStack, restrictions: TaskKeyRestrictions) {
  if (restrictions.hostIds.length > 0 && !restrictions.hostIds.includes(stack.hostId)) return false;
  if (restrictions.stackIds.length > 0 && !restrictions.stackIds.includes(stack.id)) return false;
  return true;
}

function hostFor(stacks: TaskTargetHost[], hostId: string): TaskTargetHost | null {
  return stacks.find((host) => host.id === hostId) ?? null;
}

function unavailableReason(
  task: TaskTargetTask,
  stack: TaskTargetStack | null,
  host: TaskTargetHost | null,
  restrictions: TaskKeyRestrictions | undefined,
  isCetusLifecycle: (stack: TaskTargetStack) => boolean,
): string | null {
  if (!stack) return "Stack is no longer indexed.";
  if (task.action !== "update" && isCetusLifecycle(stack)) {
    return "Cetus lifecycle stacks cannot run lifecycle tasks.";
  }
  if (host?.kind === "worker" && host.status !== "online") return "Worker is offline.";
  if (isRestricted(restrictions) && restrictions && !stackAllowed(stack, restrictions)) {
    return "This key is restricted to other hosts or stacks.";
  }
  return null;
}

function viewFor(
  task: TaskTargetTask,
  stack: TaskTargetStack,
  host: TaskTargetHost | null,
  saved: TaskTargetInput | null,
  reason: string | null,
): TaskTargetView {
  const targetExcluded = normalizeNames(saved?.excludeServices);
  const taskExcluded = task.action === "update" ? normalizeNames(task.updateOptions?.excludeServices) : [];
  return {
    stackId: stack.id,
    stackName: stack.name,
    displayName: stack.displayName,
    hostId: stack.hostId,
    hostName: host?.name ?? "Unknown host",
    hostKind: host?.kind ?? "local",
    stackStatus: stack.status,
    services: task.action === "down" ? [] : normalizeNames(saved?.services),
    excludedServices: task.action === "down"
      ? []
      : Array.from(new Set([...targetExcluded, ...taskExcluded])),
    available: reason === null,
    reason,
  };
}

function missingView(
  task: TaskTargetTask,
  saved: TaskTargetInput,
  host: TaskTargetHost | null,
): TaskTargetView {
  const targetExcluded = normalizeNames(saved.excludeServices);
  const taskExcluded = task.action === "update" ? normalizeNames(task.updateOptions?.excludeServices) : [];
  return {
    stackId: saved.stackId,
    stackName: saved.stackName || saved.stackId || "Removed stack",
    displayName: saved.stackName || saved.stackId || "Removed stack",
    hostId: host?.id ?? "",
    hostName: host?.name ?? "Unknown host",
    hostKind: host?.kind ?? "local",
    stackStatus: "unknown",
    services: task.action === "down" ? [] : normalizeNames(saved.services),
    excludedServices: task.action === "down"
      ? []
      : Array.from(new Set([...targetExcluded, ...taskExcluded])),
    available: false,
    reason: "Stack is no longer indexed.",
  };
}

export function buildTaskTargetViews(input: BuildTaskTargetViewsInput): TaskTargetView[] {
  const isCetusLifecycle = input.isCetusLifecycle ?? defaultIsCetusLifecycle;
  if (input.task.targetMode === "all") {
    if (isRestricted(input.restrictions)) return [];
    const excluded = new Set(input.task.excludeStackIds);
    return input.stacks
      .filter((stack) => !excluded.has(stack.id))
      .filter((stack) => input.task.action === "update" || !isCetusLifecycle(stack))
      .slice()
      .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id))
      .map((stack) => {
        const host = hostFor(input.hosts, stack.hostId);
        return viewFor(
          input.task,
          stack,
          host,
          null,
          unavailableReason(input.task, stack, host, input.restrictions, isCetusLifecycle),
        );
      });
  }

  const byId = new Map(input.stacks.map((stack) => [stack.id, stack]));
  const hostsById = new Map(input.hosts.map((host) => [host.id, host]));
  return input.savedTargets.map((saved) => {
    const stack = byId.get(saved.stackId) ?? null;
    const host = stack ? hostsById.get(stack.hostId) ?? null : null;
    if (!stack) return missingView(input.task, saved, host);
    return viewFor(
      input.task,
      stack,
      host,
      saved,
      unavailableReason(input.task, stack, host, input.restrictions, isCetusLifecycle),
    );
  });
}

function countLabel(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function taskTargetWarnings(
  task: TaskTargetTask,
  views: TaskTargetView[],
  omittedCetus: number,
): string[] {
  const warnings: string[] = [];
  if (task.targetMode === "all" && omittedCetus > 0) {
    warnings.push(`${countLabel(omittedCetus, "Cetus stack")} excluded from all-stack tasks.`);
  }
  if (views.length === 0) {
    warnings.push("No stacks match this task.");
  }
  for (const view of views) {
    if (view.available || !view.reason) continue;
    warnings.push(`${view.displayName}: ${view.reason}`);
  }
  return Array.from(new Set(warnings));
}

function stackRows(): typeof schema.stack.$inferSelect[] {
  return db.select().from(schema.stack).all();
}

function hostRows(): typeof schema.host.$inferSelect[] {
  return db.select().from(schema.host).all();
}

function toTargetStack(row: typeof schema.stack.$inferSelect): TaskTargetStack {
  return {
    id: row.id,
    hostId: row.hostId,
    name: row.name,
    projectName: row.projectName,
    displayName: row.displayName || readMetadata(row).displayName || row.name,
    status: row.status,
  };
}

export function resolveTaskTargetsDetailed(
  task: TaskTargetTask,
  targets: TaskTargetInput[],
  restrictions?: TaskKeyRestrictions,
): TaskTargetResolution {
  const stackList = stackRows();
  const hostList = hostRows().map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    status: row.status,
  }));
  const stacks = stackList.map(toTargetStack);
  const views = buildTaskTargetViews({
    task,
    savedTargets: targets,
    stacks,
    hosts: hostList,
    restrictions,
  });
  const omitted = task.targetMode === "all" && task.action !== "update"
    ? stacks.filter((stack) => !task.excludeStackIds.includes(stack.id) && defaultIsCetusLifecycle(stack)).length
    : 0;
  return {
    targets: views,
    warnings: taskTargetWarnings(task, views, omitted),
  };
}

export function resolveTaskTargets(
  task: TaskTargetTask,
  targets: TaskTargetInput[],
  restrictions?: TaskKeyRestrictions,
): TaskTargetView[] {
  return resolveTaskTargetsDetailed(task, targets, restrictions).targets;
}
