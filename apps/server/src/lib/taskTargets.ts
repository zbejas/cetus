import type { TaskAction, TaskTargetInput, TaskTargetMode, TaskTargetView, TaskUpdateOptions } from "@shared/tasks.ts";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import type { CetusRole } from "./cetusWorker.ts";
import type { ActorAccess } from "./security.ts";
import { isCetusLifecycleStack } from "./selfInfo.ts";
import { readMetadata } from "./stacks.ts";
import type { TaskKeyRestrictions } from "./taskConfig.ts";

export interface TaskTargetStack {
  id: string;
  hostId: string;
  name: string;
  projectName: string;
  dir?: string | null;
  cetusRole?: CetusRole | null;
  displayName: string;
  status: string;
}

export interface TaskTargetHost {
  id: string;
  name: string;
  kind: "local" | "worker";
  status: string;
  groupId: string | null;
}

export interface TaskTargetTask {
  action: TaskAction;
  targetMode: TaskTargetMode;
  excludeStackIds: string[];
  groupIds?: string[];
  includeUngrouped?: boolean;
  updateOptions: TaskUpdateOptions | null;
}

export interface BuildTaskTargetViewsInput {
  task: TaskTargetTask;
  savedTargets: TaskTargetInput[];
  stacks: TaskTargetStack[];
  hosts: TaskTargetHost[];
  access?: ActorAccess;
  restrictions?: TaskKeyRestrictions | ActorAccess;
  isCetusLifecycle?: (stack: TaskTargetStack) => boolean;
}

export interface TaskTargetResolution {
  targets: TaskTargetView[];
  warnings: string[];
}

function defaultIsCetusLifecycle(stack: TaskTargetStack) {
  return isCetusLifecycleStack({
    hostId: stack.hostId,
    name: stack.name,
    projectName: stack.projectName,
    dir: stack.dir,
    cetusRole: stack.cetusRole,
  });
}

function normalizeNames(value: string[] | undefined): string[] {
  return Array.from(new Set((value ?? []).map((entry) => entry.trim()).filter(Boolean)));
}

function normalizeAccess(
  value: ActorAccess | TaskKeyRestrictions | undefined,
): ActorAccess | undefined {
  if (!value) return undefined;
  if ("kind" in value) return value;
  const hostIds = Array.isArray(value.hostIds) ? value.hostIds : [];
  const stackIds = Array.isArray(value.stackIds) ? value.stackIds : [];
  const hostRestricted = hostIds.length > 0;
  const stackRestricted = stackIds.length > 0;
  return {
    kind: "key",
    restricted: hostRestricted || stackRestricted,
    hostRestricted,
    stackRestricted,
    allowedHostIds: hostIds,
    allowedStackIds: stackIds,
  };
}

function stackAllowedForAccess(stack: TaskTargetStack, access: ActorAccess | undefined) {
  if (!access || !access.restricted) return true;
  if (access.kind === "key") {
    if (access.hostRestricted && !access.allowedHostIds.includes(stack.hostId)) return false;
    if (access.stackRestricted && !access.allowedStackIds.includes(stack.id)) return false;
    return true;
  }
  if (access.kind === "user") return access.allowedStackIds.includes(stack.id);
  return true;
}

function hostFor(hosts: TaskTargetHost[], hostId: string): TaskTargetHost | null {
  return hosts.find((host) => host.id === hostId) ?? null;
}

function unavailableReason(
  task: TaskTargetTask,
  stack: TaskTargetStack | null,
  host: TaskTargetHost | null,
  access: ActorAccess | undefined,
  isCetusLifecycle: (stack: TaskTargetStack) => boolean,
): string | null {
  if (!stack) return "Stack is no longer indexed.";
  if (task.action !== "update" && isCetusLifecycle(stack)) {
    return "Cetus lifecycle stacks cannot run lifecycle tasks.";
  }
  if (host?.kind === "worker" && host.status !== "online") return "Worker is offline.";
  if (!stackAllowedForAccess(stack, access)) {
    if (access?.kind === "key") return "This key is restricted to other hosts or stacks.";
    if (access?.kind === "user") return "This task is outside your access.";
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

function groupTargetHostIds(
  task: TaskTargetTask,
  hosts: Array<{ id: string; groupId: string | null }>,
): Set<string> {
  const groupIds = new Set(task.groupIds ?? []);
  const includeUngrouped = task.includeUngrouped === true;
  return new Set(
    hosts
      .filter((host) => {
        const groupId = host.groupId ?? null;
        if (groupId === null) return includeUngrouped;
        return groupIds.has(groupId);
      })
      .map((host) => host.id),
  );
}

function sortViews(stacks: TaskTargetStack[]) {
  return stacks
    .slice()
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id));
}

export function buildTaskTargetViews(input: BuildTaskTargetViewsInput): TaskTargetView[] {
  const isCetusLifecycle = input.isCetusLifecycle ?? defaultIsCetusLifecycle;
  const access = normalizeAccess(input.access ?? input.restrictions);
  const excluded = new Set(input.task.excludeStackIds ?? []);

  if (input.task.targetMode === "all") {
    if (access?.kind === "key" && access.restricted) return [];
    let stacks = input.stacks
      .filter((stack) => !excluded.has(stack.id))
      .filter((stack) => input.task.action === "update" || !isCetusLifecycle(stack));
    if (access?.kind === "user" && access.restricted) {
      stacks = stacks.filter((stack) => stackAllowedForAccess(stack, access));
    }
    return sortViews(stacks).map((stack) => {
      const host = hostFor(input.hosts, stack.hostId);
      return viewFor(
        input.task,
        stack,
        host,
        null,
        unavailableReason(input.task, stack, host, access, isCetusLifecycle),
      );
    });
  }

  if (input.task.targetMode === "group") {
    if (access?.kind === "key" && access.restricted) return [];
    const targetHostIds = groupTargetHostIds(input.task, input.hosts);
    let stacks = input.stacks
      .filter((stack) => targetHostIds.has(stack.hostId))
      .filter((stack) => !excluded.has(stack.id))
      .filter((stack) => input.task.action === "update" || !isCetusLifecycle(stack));
    if (access?.kind === "user" && access.restricted) {
      stacks = stacks.filter((stack) => stackAllowedForAccess(stack, access));
    }
    return sortViews(stacks).map((stack) => {
      const host = hostFor(input.hosts, stack.hostId);
      return viewFor(
        input.task,
        stack,
        host,
        null,
        unavailableReason(input.task, stack, host, access, isCetusLifecycle),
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
      unavailableReason(input.task, stack, host, access, isCetusLifecycle),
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
  if (task.targetMode === "group" && omittedCetus > 0) {
    warnings.push(`${countLabel(omittedCetus, "Cetus stack")} excluded from group tasks.`);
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
    dir: row.dir,
    cetusRole: row.cetusRole ?? null,
    displayName: row.displayName || readMetadata(row).displayName || row.name,
    status: row.status,
  };
}

export function resolveTaskTargetsDetailed(
  task: TaskTargetTask,
  targets: TaskTargetInput[],
  accessInput?: ActorAccess | TaskKeyRestrictions,
): TaskTargetResolution {
  const access = normalizeAccess(accessInput);
  const stackList = stackRows();
  const hostList = hostRows().map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    groupId: row.groupId ?? null,
  }));
  const stacks = stackList.map(toTargetStack);
  const views = buildTaskTargetViews({
    task,
    savedTargets: targets,
    stacks,
    hosts: hostList,
    access,
  });
  let omitted = 0;
  if (task.action !== "update") {
    const excluded = new Set(task.excludeStackIds ?? []);
    if (task.targetMode === "all") {
      omitted = stacks.filter((stack) => !excluded.has(stack.id) && defaultIsCetusLifecycle(stack)).length;
    } else if (task.targetMode === "group") {
      const targetHostIds = groupTargetHostIds(task, hostList);
      omitted = stacks.filter((stack) =>
        targetHostIds.has(stack.hostId)
        && !excluded.has(stack.id)
        && defaultIsCetusLifecycle(stack)
      ).length;
    }
  }
  return {
    targets: views,
    warnings: taskTargetWarnings(task, views, omitted),
  };
}

export function resolveTaskTargets(
  task: TaskTargetTask,
  targets: TaskTargetInput[],
  access?: ActorAccess | TaskKeyRestrictions,
): TaskTargetView[] {
  return resolveTaskTargetsDetailed(task, targets, access).targets;
}
