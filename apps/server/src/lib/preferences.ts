import { eq } from "drizzle-orm";
import type { PaletteId } from "@shared/palettes.ts";
import { DEFAULT_USER_UI_PREFERENCES, type UserUiPreferences } from "@shared/types.ts";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import { ApiError } from "./errors.ts";

function defaultUiPreferences(): UserUiPreferences {
  return {
    stacksGrouped: DEFAULT_USER_UI_PREFERENCES.stacksGrouped,
    collapsedStackGroups: [...DEFAULT_USER_UI_PREFERENCES.collapsedStackGroups],
    collapsedOverviewGroups: [...DEFAULT_USER_UI_PREFERENCES.collapsedOverviewGroups],
    collapsedHostGroups: [...DEFAULT_USER_UI_PREFERENCES.collapsedHostGroups],
  };
}

function parseStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const unique: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    const id = entry.trim();
    if (id && !unique.includes(id)) unique.push(id);
  }
  return unique;
}

function parseUiPreferences(value: string | null | undefined): UserUiPreferences {
  const prefs = defaultUiPreferences();
  if (!value) return prefs;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return prefs;
    const record = parsed as Record<string, unknown>;
    if (typeof record.stacksGrouped === "boolean") prefs.stacksGrouped = record.stacksGrouped;
    const stackGroups = parseStringList(record.collapsedStackGroups);
    if (stackGroups) prefs.collapsedStackGroups = stackGroups;
    const overviewGroups = parseStringList(record.collapsedOverviewGroups);
    if (overviewGroups) prefs.collapsedOverviewGroups = overviewGroups;
    const hostGroups = parseStringList(record.collapsedHostGroups);
    if (hostGroups) prefs.collapsedHostGroups = hostGroups;
    return prefs;
  } catch {
    return prefs;
  }
}

function validateUiPatch(patch: unknown): Partial<UserUiPreferences> {
  if (patch === undefined || patch === null) return {};
  if (typeof patch !== "object" || Array.isArray(patch)) {
    throw new ApiError(422, "invalid_ui_preferences", "UI preferences must be an object.");
  }
  const record = patch as Record<string, unknown>;
  const result: Partial<UserUiPreferences> = {};
  if (record.stacksGrouped !== undefined) {
    if (typeof record.stacksGrouped !== "boolean") {
      throw new ApiError(422, "invalid_ui_preferences", "stacksGrouped must be true or false.");
    }
    result.stacksGrouped = record.stacksGrouped;
  }
  for (const key of ["collapsedStackGroups", "collapsedOverviewGroups", "collapsedHostGroups"] as const) {
    if (record[key] === undefined) continue;
    const list = parseStringList(record[key]);
    if (!list) {
      throw new ApiError(422, "invalid_ui_preferences", `${key} must be a list of strings.`);
    }
    result[key] = list;
  }
  return result;
}

export function getUserPalette(userId: string): PaletteId | null {
  const row = db.select().from(schema.userPreference).where(eq(schema.userPreference.userId, userId)).get();
  return (row?.palette as PaletteId | null | undefined) ?? null;
}

export function getUserUiPreferences(userId: string): UserUiPreferences {
  const row = db.select().from(schema.userPreference).where(eq(schema.userPreference.userId, userId)).get();
  return parseUiPreferences(row?.ui);
}

export function setUserUiPreferences(userId: string, patch: Partial<UserUiPreferences>): UserUiPreferences {
  const validated = validateUiPatch(patch);
  const current = getUserUiPreferences(userId);
  if (Object.keys(validated).length === 0) return current;
  const existing = db.select().from(schema.userPreference).where(eq(schema.userPreference.userId, userId)).get();
  const merged: UserUiPreferences = { ...current, ...validated };
  const now = new Date();
  db.insert(schema.userPreference)
    .values({
      userId,
      palette: existing?.palette ?? null,
      ui: JSON.stringify(merged),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.userPreference.userId,
      set: { ui: JSON.stringify(merged), updatedAt: now },
    })
    .run();
  return merged;
}

export function setUserPalette(userId: string, palette: PaletteId | null) {
  const existing = db.select().from(schema.userPreference).where(eq(schema.userPreference.userId, userId)).get();
  if (!palette) {
    if (!existing) return;
    if (existing.ui && existing.ui.trim() && existing.ui.trim() !== "{}") {
      db.update(schema.userPreference)
        .set({ palette: null, updatedAt: new Date() })
        .where(eq(schema.userPreference.userId, userId))
        .run();
      return;
    }
    db.delete(schema.userPreference).where(eq(schema.userPreference.userId, userId)).run();
    return;
  }
  const now = new Date();
  db.insert(schema.userPreference)
    .values({ userId, palette, ui: "{}", updatedAt: now })
    .onConflictDoUpdate({
      target: schema.userPreference.userId,
      set: { palette, updatedAt: now },
    })
    .run();
}
