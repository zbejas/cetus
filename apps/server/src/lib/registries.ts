import crypto from "node:crypto";
import path from "node:path";
import { eq } from "drizzle-orm";
import { DEFAULT_GROUP_COLOR, isGroupColor, type GroupColor } from "@shared/hostGroups.ts";
import type { RegistryCredentialInput, RegistryCredentialSummary } from "@shared/types.ts";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { config } from "../config.ts";
import { ApiError } from "./errors.ts";
import { openSecret, sealSecret } from "./secrets.ts";
import { LOCAL_HOST_ID } from "./hosts.ts";
import { listRemoteHosts, sendToWorker } from "./remote.ts";
import { clearRemoteDigestCache } from "./updateCheck.ts";
import { mergeDockerConfig, readAmbientDockerConfig, writeDockerConfig } from "./dockerConfig.ts";

type RegistryRow = typeof schema.registryCredential.$inferSelect;

export interface NormalizedRegistry {
  label: string;
  key: string;
}

export function normalizeRegistry(input: string): NormalizedRegistry {
  const raw = input.trim();
  if (!raw) throw new ApiError(422, "registry_invalid", "Registry is required.");
  const lower = raw.toLowerCase().replace(/\/+$/, "");
  const hostOnly = lower.replace(/^https?:\/\//, "");
  if (
    hostOnly === "docker.io"
    || hostOnly === "index.docker.io"
    || hostOnly === "registry-1.docker.io"
    || lower === "https://index.docker.io/v1"
    || lower === "http://index.docker.io/v1"
  ) {
    return { label: "docker.io", key: "https://index.docker.io/v1/" };
  }
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (url.username || url.password) throw new Error("credentials");
    if (url.pathname !== "/" || url.search || url.hash) throw new Error("path");
    const host = url.host.toLowerCase();
    if (!host || host.includes(" ")) throw new Error("host");
    return { label: host, key: host };
  } catch {
    throw new ApiError(
      422,
      "registry_invalid",
      "Registry must be a hostname such as ghcr.io or registry.example.com:5000.",
    );
  }
}

function parseIdList(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const unique: string[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "string") continue;
      const id = entry.trim();
      if (id && !unique.includes(id)) unique.push(id);
    }
    return unique;
  } catch {
    return [];
  }
}

function hostRows() {
  return db.select().from(schema.host).all();
}

function groupRows() {
  return db.select().from(schema.hostGroup).all();
}

function validateHostIds(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw new ApiError(422, "registry_hosts_invalid", "Hosts must be a list.");
  }
  const unique: string[] = [];
  for (const entry of input) {
    if (typeof entry !== "string") {
      throw new ApiError(422, "registry_hosts_invalid", "Host ids must be strings.");
    }
    const id = entry.trim();
    if (id && !unique.includes(id)) unique.push(id);
  }
  const known = new Set(hostRows().map((host) => host.id));
  const missing = unique.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new ApiError(422, "registry_host_unknown", "One or more selected hosts no longer exist.");
  }
  return unique;
}

function validateGroupIds(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw new ApiError(422, "group_unknown", "Groups must be a list.");
  }
  const unique: string[] = [];
  for (const entry of input) {
    if (typeof entry !== "string") {
      throw new ApiError(422, "group_unknown", "Group ids must be strings.");
    }
    const id = entry.trim();
    if (id && !unique.includes(id)) unique.push(id);
  }
  const known = new Set(groupRows().map((group) => group.id));
  const missing = unique.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new ApiError(422, "group_unknown", "One or more selected host groups no longer exist.");
  }
  return unique;
}

function effectiveHostIds(hostIds: string[], groupIds: string[], hosts = hostRows()): string[] {
  const groupSet = new Set(groupIds);
  const ids = new Set(hostIds);
  for (const host of hosts) {
    if (host.groupId && groupSet.has(host.groupId)) ids.add(host.id);
  }
  return [...ids];
}

function validateHostOverlap(registryKey: string, hostIds: string[], excludeId?: string) {
  const hosts = new Map(hostRows().map((host) => [host.id, host.name]));
  for (const row of db.select().from(schema.registryCredential).all()) {
    if (!row.enabled || row.id === excludeId) continue;
    if (normalizeRegistry(row.registry).key !== registryKey) continue;
    const existing = effectiveHostIds(parseIdList(row.hostIds), parseIdList(row.groupIds));
    const overlap = existing.filter((id) => hostIds.includes(id));
    if (overlap.length > 0) {
      const names = overlap.map((id) => hosts.get(id) ?? id).join(", ");
      throw new ApiError(
        422,
        "registry_host_conflict",
        `Another enabled credential for this registry already targets: ${names}.`,
      );
    }
  }
}

function summaryFor(row: RegistryRow): RegistryCredentialSummary {
  const hostIds = parseIdList(row.hostIds);
  const groupIds = parseIdList(row.groupIds);
  const hosts = new Map(hostRows().map((host) => [host.id, host]));
  const groups = new Map(groupRows().map((group) => [group.id, group]));
  const effective = effectiveHostIds(hostIds, groupIds);
  return {
    id: row.id,
    registry: row.registry,
    registryKey: normalizeRegistry(row.registry).key,
    username: row.username,
    hostIds,
    groupIds,
    groups: groupIds.flatMap((id) => {
      const group = groups.get(id);
      if (!group) return [];
      const color: GroupColor = isGroupColor(group.color) ? group.color : DEFAULT_GROUP_COLOR;
      return [{ id: group.id, name: group.name, color }];
    }),
    hosts: effective
      .flatMap((id) => {
        const host = hosts.get(id);
        return host ? [{ id: host.id, name: host.name, kind: host.kind }] : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    enabled: row.enabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function getRow(id: string) {
  return db.select().from(schema.registryCredential).where(eq(schema.registryCredential.id, id)).get() ?? null;
}

export function listRegistryCredentials(): RegistryCredentialSummary[] {
  return db.select().from(schema.registryCredential).all()
    .sort((a, b) => a.registry.localeCompare(b.registry) || a.username.localeCompare(b.username))
    .map(summaryFor);
}

export function buildDockerConfigForHost(hostId: string): { auths: Record<string, { auth: string }> } {
  const auths: Record<string, { auth: string }> = {};
  const targetHost = db.select().from(schema.host).where(eq(schema.host.id, hostId)).get();
  for (const row of db.select().from(schema.registryCredential).all()) {
    if (!row.enabled) continue;
    const hostIds = parseIdList(row.hostIds);
    const groupIds = parseIdList(row.groupIds);
    const matches = hostIds.includes(hostId)
      || Boolean(targetHost?.groupId && groupIds.includes(targetHost.groupId));
    if (!matches) continue;
    const secret = openSecret(row.secret);
    if (!secret) continue;
    const registry = normalizeRegistry(row.registry);
    auths[registry.key] = {
      auth: Buffer.from(`${row.username}:${secret}`, "utf8").toString("base64"),
    };
  }
  return { auths };
}

export function dockerConfigJsonForHost(hostId: string) {
  return `${JSON.stringify(buildDockerConfigForHost(hostId), null, 2)}\n`;
}

export function applyManagerRegistryConfig() {
  const dir = path.join(config.dataDir, "docker");
  const managed = buildDockerConfigForHost(LOCAL_HOST_ID);
  writeDockerConfig(dir, mergeDockerConfig(readAmbientDockerConfig(dir), managed));
}

export function refreshManagerRegistryConfig() {
  try {
    applyManagerRegistryConfig();
  } catch (error) {
    console.error("[cetus] could not refresh the Docker registry config", error);
  }
}

export function sendRegistryAuthToWorker(hostId: string) {
  return sendToWorker(hostId, {
    type: "registry.auth",
    config: buildDockerConfigForHost(hostId),
  });
}

export function applyRegistryCredentialChange() {
  applyManagerRegistryConfig();
  for (const worker of listRemoteHosts()) {
    sendRegistryAuthToWorker(worker.hostId);
  }
  clearRemoteDigestCache();
}

export function createRegistryCredential(
  input: RegistryCredentialInput,
): RegistryCredentialSummary {
  const registry = normalizeRegistry(input.registry);
  const username = String(input.username ?? "").trim();
  const secret = String(input.secret ?? "").trim();
  if (!username) {
    throw new ApiError(422, "registry_username_required", "Username is required.");
  }
  if (!secret) {
    throw new ApiError(422, "registry_secret_required", "Password or access token is required.");
  }
  const hostIds = validateHostIds(input.hostIds ?? []);
  const groupIds = validateGroupIds(input.groupIds ?? []);
  if (hostIds.length === 0 && groupIds.length === 0) {
    throw new ApiError(422, "registry_hosts_required", "Select at least one host or group for this registry credential.");
  }
  validateHostOverlap(registry.key, effectiveHostIds(hostIds, groupIds));
  const now = new Date();
  const id = crypto.randomUUID();
  db.insert(schema.registryCredential).values({
    id,
    registry: registry.label,
    username,
    secret: sealSecret(secret),
    hostIds: JSON.stringify(hostIds),
    groupIds: JSON.stringify(groupIds),
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
  }).run();
  applyRegistryCredentialChange();
  return summaryFor(getRow(id)!);
}

export function updateRegistryCredential(
  id: string,
  input: Partial<RegistryCredentialInput>,
): RegistryCredentialSummary {
  const row = getRow(id);
  if (!row) throw new ApiError(404, "registry_not_found", "Registry credential not found.");
  const registry = input.registry === undefined ? normalizeRegistry(row.registry) : normalizeRegistry(input.registry);
  const username = input.username === undefined ? row.username : String(input.username).trim();
  if (!username) {
    throw new ApiError(422, "registry_username_required", "Username is required.");
  }
  const hostIds = input.hostIds === undefined ? parseIdList(row.hostIds) : validateHostIds(input.hostIds);
  const groupIds = input.groupIds === undefined ? parseIdList(row.groupIds) : validateGroupIds(input.groupIds);
  if (hostIds.length === 0 && groupIds.length === 0) {
    throw new ApiError(422, "registry_hosts_required", "Select at least one host or group for this registry credential.");
  }
  const enabled = input.enabled ?? row.enabled;
  if (enabled) validateHostOverlap(registry.key, effectiveHostIds(hostIds, groupIds), id);
  let secret = row.secret;
  if (input.secret !== undefined) {
    const next = String(input.secret).trim();
    if (!next) {
      throw new ApiError(422, "registry_secret_required", "Password or access token cannot be empty.");
    }
    secret = sealSecret(next);
  }
  db.update(schema.registryCredential).set({
    registry: registry.label,
    username,
    secret,
    hostIds: JSON.stringify(hostIds),
    groupIds: JSON.stringify(groupIds),
    enabled,
    updatedAt: new Date(),
  }).where(eq(schema.registryCredential.id, id)).run();
  applyRegistryCredentialChange();
  return summaryFor(getRow(id)!);
}

export function deleteRegistryCredential(id: string) {
  const row = getRow(id);
  if (!row) throw new ApiError(404, "registry_not_found", "Registry credential not found.");
  const summary = summaryFor(row);
  db.delete(schema.registryCredential).where(eq(schema.registryCredential.id, id)).run();
  applyRegistryCredentialChange();
  return summary;
}
