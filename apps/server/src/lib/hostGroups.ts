import crypto from "node:crypto";
import { eq, isNull } from "drizzle-orm";
import { DEFAULT_GROUP_COLOR, isGroupColor, type GroupColor } from "@shared/hostGroups.ts";
import type { HostGroupImpact, HostGroupInput, HostGroupSummary, HostSummary } from "@shared/types.ts";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { ApiError } from "./errors.ts";
import { getHostRow, getHostSummary, hostGroupFields } from "./hosts.ts";
import { applyRegistryCredentialChange } from "./registries.ts";
import type { ActorAccess } from "./security.ts";

type HostGroupRow = typeof schema.hostGroup.$inferSelect;

export { hostGroupFields };

function parseIdList(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return Array.from(new Set(
      parsed
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter(Boolean),
    ));
  } catch {
    return [];
  }
}

function normalizeName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ApiError(422, "group_name_invalid", "Group name is required.");
  }
  const name = value.trim();
  if (name.length < 1 || name.length > 80) {
    throw new ApiError(422, "group_name_invalid", "Group name must be between 1 and 80 characters.");
  }
  return name;
}

function normalizeColor(value: unknown): GroupColor {
  if (!isGroupColor(value)) {
    throw new ApiError(422, "group_color_invalid", "Unknown group color.");
  }
  return value;
}

function normalizePosition(value: unknown): number {
  const position = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(position) || position < 0) {
    throw new ApiError(422, "group_position_invalid", "Position must be a non-negative whole number.");
  }
  return position;
}

function assertUniqueName(name: string, excludeId?: string) {
  const lower = name.toLowerCase();
  const duplicate = db.select().from(schema.hostGroup).all()
    .find((row) => row.id !== excludeId && row.name.toLowerCase() === lower);
  if (duplicate) {
    throw new ApiError(409, "group_name_exists", "A host group with that name already exists.");
  }
}

function isHostVisible(access: ActorAccess | undefined, hostId: string) {
  if (!access || !access.hostRestricted) return true;
  return access.allowedHostIds.includes(hostId);
}

function isStackVisible(
  access: ActorAccess | undefined,
  stack: { id: string; hostId: string },
) {
  if (!access || !access.restricted) return true;
  if (access.kind === "user") {
    return access.stackRestricted ? access.allowedStackIds.includes(stack.id) : true;
  }
  if (access.hostRestricted && !access.allowedHostIds.includes(stack.hostId)) return false;
  if (access.stackRestricted && !access.allowedStackIds.includes(stack.id)) return false;
  return true;
}

function summaryFromRow(
  row: HostGroupRow,
  counts: { hostCount: number; onlineHosts: number; stackCount: number; runningStacks: number },
): HostGroupSummary {
  return {
    id: row.id,
    name: row.name,
    color: (isGroupColor(row.color) ? row.color : DEFAULT_GROUP_COLOR) as GroupColor,
    position: row.position,
    hostCount: counts.hostCount,
    onlineHosts: counts.onlineHosts,
    stackCount: counts.stackCount,
    runningStacks: counts.runningStacks,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function summarizeRows(rows: HostGroupRow[], access?: ActorAccess): HostGroupSummary[] {
  const hosts = db.select({
    id: schema.host.id,
    groupId: schema.host.groupId,
    status: schema.host.status,
  }).from(schema.host).all();
  const stacks = db.select({
    id: schema.stack.id,
    hostId: schema.stack.hostId,
    status: schema.stack.status,
  }).from(schema.stack).all();
  const groupIdByHost = new Map(hosts.map((host) => [host.id, host.groupId]));
  const visibleHosts = hosts.filter((host) => isHostVisible(access, host.id));
  const visibleStacks = stacks.filter((stack) => isStackVisible(access, stack));

  return rows.map((row) => {
    const groupHosts = visibleHosts.filter((host) => host.groupId === row.id);
    const groupStacks = visibleStacks.filter((stack) => groupIdByHost.get(stack.hostId) === row.id);
    return summaryFromRow(row, {
      hostCount: groupHosts.length,
      onlineHosts: groupHosts.filter((host) => host.status === "online").length,
      stackCount: groupStacks.length,
      runningStacks: groupStacks.filter((stack) => stack.status === "running").length,
    });
  });
}

export function sortHostGroupSummaries(groups: HostGroupSummary[]): HostGroupSummary[] {
  return groups.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
}

export function listHostGroups(viewerAccess?: ActorAccess): HostGroupSummary[] {
  const rows = db.select().from(schema.hostGroup).all()
    .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
  const summaries = summarizeRows(rows, viewerAccess);
  const visible = viewerAccess?.restricted
    ? summaries.filter((group) => group.hostCount > 0 || group.stackCount > 0)
    : summaries;
  return sortHostGroupSummaries(visible);
}

export function getHostGroupRow(id: string): HostGroupRow | null {
  if (!id) return null;
  return db.select().from(schema.hostGroup).where(eq(schema.hostGroup.id, id)).get() ?? null;
}

export function getHostGroupSummary(id: string): HostGroupSummary | null {
  const row = getHostGroupRow(id);
  if (!row) return null;
  return summarizeRows([row])[0] ?? null;
}

export function createHostGroup(input: HostGroupInput): HostGroupSummary {
  const name = normalizeName(input?.name);
  const color = input?.color === undefined ? DEFAULT_GROUP_COLOR : normalizeColor(input.color);
  assertUniqueName(name);
  const rows = db.select().from(schema.hostGroup).all();
  const maxPosition = rows.reduce((max, row) => Math.max(max, row.position), -1);
  const position = input?.position === undefined ? maxPosition + 1 : normalizePosition(input.position);
  const id = crypto.randomUUID();
  const now = new Date();
  db.insert(schema.hostGroup).values({
    id,
    name,
    color,
    position,
    createdAt: now,
    updatedAt: now,
  }).run();
  return getHostGroupSummary(id)!;
}

export function updateHostGroup(id: string, input: Partial<HostGroupInput>): HostGroupSummary {
  const row = getHostGroupRow(id);
  if (!row) throw new ApiError(404, "group_not_found", "Host group not found.");
  const name = input.name === undefined ? row.name : normalizeName(input.name);
  const color = input.color === undefined ? row.color : normalizeColor(input.color);
  const position = input.position === undefined ? row.position : normalizePosition(input.position);
  assertUniqueName(name, id);
  db.update(schema.hostGroup).set({
    name,
    color,
    position,
    updatedAt: new Date(),
  }).where(eq(schema.hostGroup.id, id)).run();
  return getHostGroupSummary(id)!;
}

export function reorderHostGroups(ids: string[]): HostGroupSummary[] {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
    throw new ApiError(422, "group_order_invalid", "Group order must be a list of group ids.");
  }
  const rows = db.select().from(schema.hostGroup).all();
  const existing = new Set(rows.map((row) => row.id));
  const requested = new Set(ids);
  if (
    ids.length !== rows.length
    || requested.size !== ids.length
    || ids.some((id) => !existing.has(id))
  ) {
    throw new ApiError(422, "group_order_invalid", "Group order must include every host group exactly once.");
  }
  const now = new Date();
  db.transaction((tx) => {
    ids.forEach((id, index) => {
      tx.update(schema.hostGroup)
        .set({ position: index, updatedAt: now })
        .where(eq(schema.hostGroup.id, id))
        .run();
    });
  });
  return listHostGroups();
}

export async function setHostGroup(hostId: string, groupId: string | null): Promise<HostSummary> {
  const host = getHostRow(hostId);
  if (!host) throw new ApiError(404, "host_not_found", "Host not found.");
  let nextGroupId: string | null = null;
  if (groupId !== null && groupId !== undefined) {
    if (typeof groupId !== "string" || !getHostGroupRow(groupId)) {
      throw new ApiError(404, "group_not_found", "Host group not found.");
    }
    nextGroupId = groupId;
  }
  if ((host.groupId ?? null) !== nextGroupId) {
    db.update(schema.host).set({ groupId: nextGroupId }).where(eq(schema.host.id, hostId)).run();
    applyRegistryCredentialChange();
  }
  const summary = await getHostSummary(hostId);
  if (!summary) throw new ApiError(404, "host_not_found", "Host not found.");
  return summary;
}

export function hostGroupImpact(groupId: string): HostGroupImpact {
  const row = getHostGroupRow(groupId);
  if (!row) throw new ApiError(404, "group_not_found", "Host group not found.");
  const hostIds = db.select({ id: schema.host.id }).from(schema.host)
    .where(eq(schema.host.groupId, groupId))
    .all()
    .map((entry) => entry.id);
  const hostIdSet = new Set(hostIds);
  const stacks = db.select({ hostId: schema.stack.hostId }).from(schema.stack).all()
    .filter((stack) => hostIdSet.has(stack.hostId)).length;
  const taskIds = new Set(
    db.select({ taskId: schema.taskGroup.taskId }).from(schema.taskGroup)
      .where(eq(schema.taskGroup.groupId, groupId))
      .all()
      .map((entry) => entry.taskId),
  );
  const keys = db.select().from(schema.apiKey).all()
    .filter((key) => parseIdList(key.groupIds).includes(groupId)).length;
  const registryCredentials = db.select().from(schema.registryCredential).all()
    .filter((credential) => parseIdList(credential.groupIds).includes(groupId)).length;
  const users = db.select().from(schema.userGrant).all()
    .filter((grant) => parseIdList(grant.groupIds).includes(groupId)).length;
  return {
    hosts: hostIds.length,
    stacks,
    tasks: taskIds.size,
    keys,
    registryCredentials,
    users,
  };
}

export function deleteHostGroup(groupId: string): { ok: true; impact: HostGroupImpact } {
  const row = getHostGroupRow(groupId);
  if (!row) throw new ApiError(404, "group_not_found", "Host group not found.");
  const impact = hostGroupImpact(groupId);
  const now = new Date();
  db.transaction((tx) => {
    tx.update(schema.host).set({ groupId: null }).where(eq(schema.host.groupId, groupId)).run();
    tx.delete(schema.taskGroup).where(eq(schema.taskGroup.groupId, groupId)).run();

    const keys = tx.select().from(schema.apiKey).all();
    for (const key of keys) {
      const ids = parseIdList(key.groupIds);
      if (!ids.includes(groupId)) continue;
      const remaining = ids.filter((id) => id !== groupId);
      const hasOtherScope = parseIdList(key.hostIds).length > 0 || parseIdList(key.stackIds).length > 0;
      const next = remaining.length === 0 && !hasOtherScope ? ids : remaining;
      tx.update(schema.apiKey)
        .set({ groupIds: JSON.stringify(next) })
        .where(eq(schema.apiKey.id, key.id))
        .run();
    }

    const credentials = tx.select().from(schema.registryCredential).all();
    for (const credential of credentials) {
      const ids = parseIdList(credential.groupIds);
      if (!ids.includes(groupId)) continue;
      tx.update(schema.registryCredential)
        .set({ groupIds: JSON.stringify(ids.filter((id) => id !== groupId)) })
        .where(eq(schema.registryCredential.id, credential.id))
        .run();
    }

    const grants = tx.select().from(schema.userGrant).all();
    for (const grant of grants) {
      const ids = parseIdList(grant.groupIds);
      if (!ids.includes(groupId)) continue;
      const remaining = ids.filter((id) => id !== groupId);
      const hasOtherScope = parseIdList(grant.hostIds).length > 0 || parseIdList(grant.stackIds).length > 0;
      const next = remaining.length === 0 && !hasOtherScope ? ids : remaining;
      tx.update(schema.userGrant)
        .set({ groupIds: JSON.stringify(next), updatedAt: now })
        .where(eq(schema.userGrant.userId, grant.userId))
        .run();
    }

    tx.delete(schema.hostGroup).where(eq(schema.hostGroup.id, groupId)).run();
  });
  applyRegistryCredentialChange();
  return { ok: true, impact };
}

export function hostIdsForGroup(groupId: "ungrouped" | string): string[] | null {
  if (groupId === "ungrouped") {
    return db.select({ id: schema.host.id }).from(schema.host)
      .where(isNull(schema.host.groupId))
      .all()
      .map((row) => row.id);
  }
  if (!getHostGroupRow(groupId)) return null;
  return db.select({ id: schema.host.id }).from(schema.host)
    .where(eq(schema.host.groupId, groupId))
    .all()
    .map((row) => row.id);
}

export function validateGroupIds(
  list: unknown,
  code: "group_unknown" | "group_target_unknown" = "group_unknown",
): string[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) {
    throw new ApiError(422, code, "Group ids must be a list.");
  }
  const unique: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") {
      throw new ApiError(422, code, "Group ids must be strings.");
    }
    const id = entry.trim();
    if (id && !unique.includes(id)) unique.push(id);
  }
  if (unique.length === 0) return [];
  const known = new Set(
    db.select({ id: schema.hostGroup.id }).from(schema.hostGroup).all().map((row) => row.id),
  );
  const missing = unique.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new ApiError(422, code, "One or more selected host groups no longer exist.");
  }
  return unique;
}
