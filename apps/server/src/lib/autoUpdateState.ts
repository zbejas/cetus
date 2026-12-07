import { eq } from "drizzle-orm";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";

const COOLDOWN_KEY = "autoupdate.cooldown";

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

export function readAutoUpdateCooldown(): string | null {
  const raw = readSetting(COOLDOWN_KEY);
  if (!raw) return null;
  const at = Date.parse(raw);
  return Number.isFinite(at) && at > Date.now() ? new Date(at).toISOString() : null;
}

export function setAutoUpdateCooldown(minutes = 360) {
  const capped = Math.max(5, Math.min(1440, Math.floor(minutes)));
  const until = new Date(Date.now() + capped * 60_000).toISOString();
  writeSetting(COOLDOWN_KEY, until);
  return until;
}
