import crypto from "node:crypto";
import { eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { auth } from "../auth.ts";
import { config } from "../config.ts";
import { ROLE_SCOPES, hasScope } from "@shared/scopes.ts";
import type { Actor, ApiKeySummary, Role, SessionUser, UserGrantSummary } from "@shared/types.ts";
import { ApiError } from "./errors.ts";
import { validateGroupIds } from "./hostGroups.ts";

type UserRow = typeof schema.user.$inferSelect;

export interface ActorAccess {
  kind: "unrestricted" | "key" | "user";
  restricted: boolean;
  hostRestricted: boolean;
  stackRestricted: boolean;
  allowedHostIds: string[];
  allowedStackIds: string[];
}

export interface UserGrantInput {
  hostIds?: string[];
  stackIds?: string[];
  groupIds?: string[];
}

export function toSessionUser(user: UserRow): SessionUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: (user.role ?? "viewer") as Role,
    image: user.image,
  };
}

export async function getSessionUser(request: Request): Promise<SessionUser | null> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user) return null;
  const row = session.user as unknown as UserRow;
  return toSessionUser(row);
}

function parseJsonArray(value: string | null | undefined): string[] {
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

function uniqueIds(ids: string[]): string[] {
  const unique: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (id && !unique.includes(id)) unique.push(id);
  }
  return unique;
}

function unrestrictedAccess(): ActorAccess {
  return {
    kind: "unrestricted",
    restricted: false,
    hostRestricted: false,
    stackRestricted: false,
    allowedHostIds: [],
    allowedStackIds: [],
  };
}

function expandGroupHostIds(groupIds: string[]): string[] {
  const ids = uniqueIds(groupIds);
  if (ids.length === 0) return [];
  return db.select({ id: schema.host.id }).from(schema.host)
    .where(inArray(schema.host.groupId, ids))
    .all()
    .map((row) => row.id);
}

function resolveKeyAccess(actor: Actor): ActorAccess {
  const row = db.select().from(schema.apiKey).where(eq(schema.apiKey.id, actor.keyId ?? actor.id)).get();
  if (!row) {
    return {
      kind: "key",
      restricted: false,
      hostRestricted: false,
      stackRestricted: false,
      allowedHostIds: [],
      allowedStackIds: [],
    };
  }
  const explicitHostIds = parseJsonArray(row.hostIds);
  const explicitStackIds = parseJsonArray(row.stackIds);
  const groupIds = parseJsonArray(row.groupIds);
  const allowedHostIds = uniqueIds([...explicitHostIds, ...expandGroupHostIds(groupIds)]);
  const allowedStackIds = uniqueIds(explicitStackIds);
  const hostRestricted = explicitHostIds.length > 0 || groupIds.length > 0;
  const stackRestricted = allowedStackIds.length > 0;
  return {
    kind: "key",
    restricted: hostRestricted || stackRestricted,
    hostRestricted,
    stackRestricted,
    allowedHostIds,
    allowedStackIds,
  };
}

function resolveGrantAccess(userId: string): ActorAccess {
  const row = db.select().from(schema.userGrant).where(eq(schema.userGrant.userId, userId)).get();
  if (!row) return unrestrictedAccess();
  const hostIds = parseJsonArray(row.hostIds);
  const stackIds = parseJsonArray(row.stackIds);
  const groupIds = parseJsonArray(row.groupIds);
  if (hostIds.length === 0 && stackIds.length === 0 && groupIds.length === 0) {
    return unrestrictedAccess();
  }
  const allowedHostIds = uniqueIds([...hostIds, ...expandGroupHostIds(groupIds)]);
  const allowedStackIds = new Set(stackIds);
  if (allowedHostIds.length > 0) {
    const stacks = db.select({ id: schema.stack.id }).from(schema.stack)
      .where(inArray(schema.stack.hostId, allowedHostIds))
      .all();
    for (const stack of stacks) allowedStackIds.add(stack.id);
  }
  return {
    kind: "user",
    restricted: true,
    hostRestricted: true,
    stackRestricted: true,
    allowedHostIds,
    allowedStackIds: [...allowedStackIds],
  };
}

export function getActorAccess(actor: Actor): ActorAccess {
  if (actor.type === "key") return resolveKeyAccess(actor);
  if (actor.role === "admin") return unrestrictedAccess();
  return resolveGrantAccess(actor.id);
}

export function filterHostsForAccess<T extends { id: string }>(access: ActorAccess, hosts: T[]): T[] {
  if (access.kind === "key") {
    if (!access.hostRestricted) return hosts;
    return hosts.filter((host) => access.allowedHostIds.includes(host.id));
  }
  if (access.kind === "user" && access.restricted) {
    return hosts.filter((host) => access.allowedHostIds.includes(host.id));
  }
  return hosts;
}

export function filterStacksForAccess<T extends { id: string; hostId: string }>(
  access: ActorAccess,
  stacks: T[],
): T[] {
  if (access.kind === "key") {
    if (!access.restricted) return stacks;
    return stacks.filter((stack) => {
      if (access.hostRestricted && !access.allowedHostIds.includes(stack.hostId)) return false;
      if (access.stackRestricted && !access.allowedStackIds.includes(stack.id)) return false;
      return true;
    });
  }
  if (access.kind === "user" && access.restricted) {
    return stacks.filter((stack) => access.allowedStackIds.includes(stack.id));
  }
  return stacks;
}

export function filterAuditForAccess<T extends { hostId: string | null; stackId: string | null }>(
  access: ActorAccess,
  entries: T[],
): T[] {
  if (access.kind === "key") {
    if (!access.restricted) return entries;
    return entries.filter((entry) => {
      if (access.hostRestricted && entry.hostId && !access.allowedHostIds.includes(entry.hostId)) return false;
      if (access.stackRestricted && entry.stackId && !access.allowedStackIds.includes(entry.stackId)) return false;
      return true;
    });
  }
  if (access.kind === "user" && access.restricted) {
    return entries.filter((entry) => {
      if (entry.hostId && access.allowedHostIds.includes(entry.hostId)) return true;
      if (entry.stackId && access.allowedStackIds.includes(entry.stackId)) return true;
      return false;
    });
  }
  return entries;
}

export function getTaskOwnerAccess(createdById: string | null | undefined): ActorAccess {
  if (!createdById) return unrestrictedAccess();
  const owner = db.select().from(schema.user).where(eq(schema.user.id, createdById)).get();
  if (!owner) {
    return {
      kind: "user",
      restricted: true,
      hostRestricted: true,
      stackRestricted: true,
      allowedHostIds: [],
      allowedStackIds: [],
    };
  }
  if (owner.role === "admin") return unrestrictedAccess();
  return resolveGrantAccess(owner.id);
}

export function extractApiKey(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (authHeader?.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  return request.headers.get("x-api-key");
}

export function hashApiKey(secret: string) {
  return crypto.createHash("sha256").update(secret).digest("hex");
}

export function verifyApiKey(raw: string): { actor: Actor; hostIds: string[]; stackIds: string[] } | null {
  if (!raw.startsWith("cetus_")) return null;
  const rest = raw.slice("cetus_".length);
  const dot = rest.indexOf(".");
  if (dot < 1) return null;
  const prefix = rest.slice(0, dot);
  const secret = rest.slice(dot + 1);
  if (!prefix || !secret) return null;

  const row = db.select().from(schema.apiKey).where(eq(schema.apiKey.prefix, prefix)).get();
  if (!row) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return null;

  const expected = Buffer.from(row.hash);
  const actual = Buffer.from(hashApiKey(secret));
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;

  db.update(schema.apiKey).set({ lastUsedAt: new Date() }).where(eq(schema.apiKey.id, row.id)).run();

  return {
    actor: {
      type: "key",
      id: row.id,
      name: row.name,
      role: "key",
      scopes: parseJsonArray(row.scopes),
      keyId: row.id,
    },
    hostIds: parseJsonArray(row.hostIds),
    stackIds: parseJsonArray(row.stackIds),
  };
}

export async function getActor(request: Request): Promise<Actor | null> {
  const raw = extractApiKey(request);
  if (raw) {
    const verified = verifyApiKey(raw);
    return verified?.actor ?? null;
  }

  const user = await getSessionUser(request);
  if (user) {
    return {
      type: "user",
      id: user.id,
      name: user.name,
      role: user.role,
      scopes: ROLE_SCOPES[user.role] ?? ROLE_SCOPES.viewer,
    };
  }

  return null;
}

export function requireActor(actor: Actor | null): Actor {
  if (!actor) throw new ApiError(401, "unauthorized", "Sign in or provide an API key.");
  return actor;
}

export function requireScope(actor: Actor, scope: string) {
  if (!hasScope(actor.scopes, scope)) {
    throw new ApiError(403, "forbidden", `Missing scope: ${scope}`);
  }
}

export function requireAnyScope(actor: Actor, scopes: string[]) {
  if (!scopes.some((scope) => hasScope(actor.scopes, scope))) {
    throw new ApiError(403, "forbidden", `Missing one of: ${scopes.join(", ")}`);
  }
}

export function actorCanTarget(
  actor: Actor,
  targets: { hostId?: string | null; stackId?: string | null },
  access?: ActorAccess,
): boolean {
  const resolved = access ?? getActorAccess(actor);
  if (!resolved.restricted) return true;
  if (resolved.kind === "key") {
    if (resolved.hostRestricted) {
      if (!targets.hostId || !resolved.allowedHostIds.includes(targets.hostId)) return false;
    }
    if (resolved.stackRestricted) {
      if (!targets.stackId || !resolved.allowedStackIds.includes(targets.stackId)) return false;
    }
    return true;
  }
  if (resolved.kind === "user") {
    if (targets.stackId) return resolved.allowedStackIds.includes(targets.stackId);
    if (targets.hostId) return resolved.allowedHostIds.includes(targets.hostId);
    return false;
  }
  return true;
}

export function createApiKey(input: {
  name: string;
  scopes: string[];
  hostIds?: string[];
  stackIds?: string[];
  groupIds?: string[];
  createdBy: string;
  expiresAt?: Date | null;
}): { summary: ApiKeySummary; secret: string } {
  const prefix = crypto.randomBytes(6).toString("base64url");
  const secret = crypto.randomBytes(24).toString("base64url");
  const id = crypto.randomUUID();
  const now = new Date();
  const fullSecret = `cetus_${prefix}.${secret}`;
  const hostIds = uniqueIds(input.hostIds ?? []);
  const stackIds = uniqueIds(input.stackIds ?? []);
  const groupIds = validateGroupIds(input.groupIds ?? [], "group_unknown");

  db.insert(schema.apiKey).values({
    id,
    name: input.name,
    prefix,
    hash: hashApiKey(secret),
    scopes: JSON.stringify(input.scopes),
    hostIds: JSON.stringify(hostIds),
    stackIds: JSON.stringify(stackIds),
    groupIds: JSON.stringify(groupIds),
    createdBy: input.createdBy,
    createdAt: now,
    expiresAt: input.expiresAt ?? null,
  }).run();

  return {
    summary: {
      id,
      name: input.name,
      prefix,
      scopes: input.scopes,
      hostIds,
      stackIds,
      groupIds,
      createdBy: input.createdBy,
      createdAt: now.toISOString(),
      lastUsedAt: null,
      expiresAt: input.expiresAt?.toISOString() ?? null,
      revokedAt: null,
    },
    secret: fullSecret,
  };
}

export function listApiKeys(): ApiKeySummary[] {
  return db.select().from(schema.apiKey).all().map((row) => ({
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: parseJsonArray(row.scopes),
    hostIds: parseJsonArray(row.hostIds),
    stackIds: parseJsonArray(row.stackIds),
    groupIds: parseJsonArray(row.groupIds),
    createdBy: row.createdBy ?? "",
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  }));
}

export function getUserGrantSummary(userId: string): UserGrantSummary {
  const row = db.select().from(schema.userGrant).where(eq(schema.userGrant.userId, userId)).get();
  if (!row) return { hostIds: [], stackIds: [], groupIds: [], restricted: false };
  const hostIds = parseJsonArray(row.hostIds);
  const stackIds = parseJsonArray(row.stackIds);
  const groupIds = parseJsonArray(row.groupIds);
  return {
    hostIds,
    stackIds,
    groupIds,
    restricted: hostIds.length > 0 || stackIds.length > 0 || groupIds.length > 0,
  };
}

function normalizeGrantIds(value: unknown, code: string, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ApiError(422, code, `${label} must be a list.`);
  }
  const unique: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new ApiError(422, code, `${label} must be strings.`);
    const id = entry.trim();
    if (id && !unique.includes(id)) unique.push(id);
  }
  return unique;
}

export function setUserGrants(userId: string, input: UserGrantInput): UserGrantSummary {
  const user = db.select().from(schema.user).where(eq(schema.user.id, userId)).get();
  if (!user) throw new ApiError(404, "user_not_found", "User not found.");
  const hostIds = normalizeGrantIds(input?.hostIds, "grant_host_invalid", "Host ids");
  const stackIds = normalizeGrantIds(input?.stackIds, "grant_stack_invalid", "Stack ids");
  const groupIds = validateGroupIds(input?.groupIds, "group_unknown");

  const knownHosts = new Set(db.select({ id: schema.host.id }).from(schema.host).all().map((row) => row.id));
  if (hostIds.some((id) => !knownHosts.has(id))) {
    throw new ApiError(422, "grant_host_unknown", "One or more selected hosts no longer exist.");
  }
  const knownStacks = new Set(db.select({ id: schema.stack.id }).from(schema.stack).all().map((row) => row.id));
  if (stackIds.some((id) => !knownStacks.has(id))) {
    throw new ApiError(422, "grant_stack_unknown", "One or more selected stacks no longer exist.");
  }

  if (hostIds.length === 0 && stackIds.length === 0 && groupIds.length === 0) {
    db.delete(schema.userGrant).where(eq(schema.userGrant.userId, userId)).run();
    return { hostIds: [], stackIds: [], groupIds: [], restricted: false };
  }
  const now = new Date();
  const values = {
    hostIds: JSON.stringify(hostIds),
    stackIds: JSON.stringify(stackIds),
    groupIds: JSON.stringify(groupIds),
    updatedAt: now,
  };
  db.insert(schema.userGrant).values({ userId, ...values })
    .onConflictDoUpdate({ target: schema.userGrant.userId, set: values })
    .run();
  return { hostIds, stackIds, groupIds, restricted: true };
}

export function revokeApiKey(id: string) {
  db.update(schema.apiKey).set({ revokedAt: new Date() }).where(eq(schema.apiKey.id, id)).run();
}

export function deleteInactiveApiKey(id: string) {
  const row = db.select().from(schema.apiKey).where(eq(schema.apiKey.id, id)).get();
  if (!row) return { ok: false as const, reason: "not_found" as const };
  const expired = Boolean(row.expiresAt && row.expiresAt.getTime() <= Date.now());
  if (!row.revokedAt && !expired) {
    return { ok: false as const, reason: "active" as const, name: row.name };
  }
  db.delete(schema.apiKey).where(eq(schema.apiKey.id, id)).run();
  return { ok: true as const, name: row.name, prefix: row.prefix };
}

export function pruneRevokedApiKeys() {
  const rows = db.select({ id: schema.apiKey.id }).from(schema.apiKey).where(isNotNull(schema.apiKey.revokedAt)).all();
  if (rows.length === 0) return 0;
  db.delete(schema.apiKey).where(isNotNull(schema.apiKey.revokedAt)).run();
  return rows.length;
}

export function getClientIp(request: Request) {
  if (!config.trustProxy) return null;
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim() ?? null;
  return request.headers.get("x-real-ip");
}

export function recordAudit(input: {
  actor: Actor;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  hostId?: string | null;
  stackId?: string | null;
  metadata?: Record<string, unknown>;
  request?: Request;
}) {
  db.insert(schema.auditLog).values({
    id: crypto.randomUUID(),
    actorType: input.actor.type,
    actorId: input.actor.id,
    actorName: input.actor.name,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId ?? null,
    hostId: input.hostId ?? null,
    stackId: input.stackId ?? null,
    metadata: JSON.stringify(input.metadata ?? {}),
    ip: input.request ? getClientIp(input.request) : null,
    userAgent: input.request?.headers.get("user-agent") ?? null,
    createdAt: new Date(),
  }).run();
}
