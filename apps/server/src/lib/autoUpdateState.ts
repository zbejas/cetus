import { eq } from "drizzle-orm";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { pullRateLimitBackoffMinutes } from "./rateLimit.ts";

const LEGACY_COOLDOWN_KEY = "autoupdate.cooldown";
const COOLDOWNS_KEY = "autoupdate.cooldowns";

export interface AutoUpdateCooldownFilter {
  hostId?: string | null;
  registries?: string[];
}

export interface AutoUpdateCooldownInput {
  hostId: string;
  registries: string[];
  minutes?: number;
}

function readSetting(key: string) {
  return db.select().from(schema.setting).where(eq(schema.setting.key, key)).get()?.value ?? null;
}

function writeSetting(key: string, value: string) {
  const now = new Date();
  db.insert(schema.setting)
    .values({ key, value, updatedAt: now })
    .onConflictDoUpdate({ target: schema.setting.key, set: { value, updatedAt: now } })
    .run();
}

function deleteSetting(key: string) {
  db.delete(schema.setting).where(eq(schema.setting.key, key)).run();
}

function parseEntryKey(key: string): { hostId: string; registry: string } | null {
  const index = key.lastIndexOf("|");
  if (index <= 0 || index === key.length - 1) return null;
  return { hostId: key.slice(0, index), registry: key.slice(index + 1) };
}

function persistCooldownMap(map: Record<string, string>) {
  if (Object.keys(map).length === 0) {
    deleteSetting(COOLDOWNS_KEY);
    return;
  }
  writeSetting(COOLDOWNS_KEY, JSON.stringify(map));
}

function readActiveCooldownMap(now = Date.now()): Record<string, string> {
  const raw = readSetting(COOLDOWNS_KEY);
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    persistCooldownMap({});
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    persistCooldownMap({});
    return {};
  }
  const active: Record<string, string> = {};
  let changed = false;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") {
      changed = true;
      continue;
    }
    const entry = parseEntryKey(key);
    const at = Date.parse(value);
    if (!entry || !Number.isFinite(at) || at <= now) {
      changed = true;
      continue;
    }
    const canonical = new Date(at).toISOString();
    active[key] = canonical;
    if (canonical !== value) changed = true;
  }
  if (changed) persistCooldownMap(active);
  return active;
}

function clampCooldownMinutes(minutes?: number): number {
  const value = Number(minutes ?? pullRateLimitBackoffMinutes());
  if (Number.isNaN(value)) return pullRateLimitBackoffMinutes();
  return Math.max(1, Math.min(1440, Math.floor(value)));
}

export function readAutoUpdateCooldown(filter?: AutoUpdateCooldownFilter): string | null {
  const now = Date.now();
  const active = readActiveCooldownMap(now);
  let latest: number | null = null;

  const legacyRaw = readSetting(LEGACY_COOLDOWN_KEY);
  if (legacyRaw) {
    const legacyAt = Date.parse(legacyRaw);
    if (Number.isFinite(legacyAt) && legacyAt > now) latest = legacyAt;
  }

  const filterHostId = filter && typeof filter.hostId === "string" && filter.hostId.length > 0
    ? filter.hostId
    : null;
  const filterRegistries = filter?.registries?.length
    ? new Set(filter.registries.map((registry) => String(registry).trim().toLowerCase()).filter(Boolean))
    : null;

  for (const [key, until] of Object.entries(active)) {
    const entry = parseEntryKey(key);
    if (!entry) continue;
    const at = Date.parse(until);
    if (!Number.isFinite(at) || at <= now) continue;
    if (filter) {
      if (!filterHostId || entry.hostId !== filterHostId) continue;
      if (filterRegistries && filterRegistries.size > 0) {
        const registry = entry.registry.toLowerCase();
        if (registry !== "*" && !filterRegistries.has(registry)) continue;
      }
    }
    if (latest === null || at > latest) latest = at;
  }

  return latest === null ? null : new Date(latest).toISOString();
}

export function setAutoUpdateCooldown(input: AutoUpdateCooldownInput): string | null {
  const minutes = clampCooldownMinutes(input.minutes);
  const now = Date.now();
  const until = new Date(now + minutes * 60_000).toISOString();
  const active = readActiveCooldownMap(now);
  const registries = Array.from(new Set(
    (Array.isArray(input.registries) ? input.registries : [])
      .map((registry) => String(registry).trim().toLowerCase())
      .filter(Boolean),
  ));
  const targets = registries.length > 0 ? registries : ["*"];
  for (const registry of targets) {
    active[`${input.hostId}|${registry}`] = until;
  }
  persistCooldownMap(active);
  return until;
}
