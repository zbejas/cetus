import { eq, like } from "drizzle-orm";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";

export const ENROLLMENT_TOKEN_KEY_PREFIX = "worker-enroll:";

function enrollmentExpiresAt(value: string): number | null {
  try {
    const parsed = JSON.parse(value) as { expiresAt?: unknown };
    if (typeof parsed.expiresAt !== "number" || !Number.isFinite(parsed.expiresAt)) return null;
    return parsed.expiresAt;
  } catch {
    return null;
  }
}

export function pruneExpiredEnrollmentTokens(now = Date.now()): number {
  const rows = db.select({ key: schema.setting.key, value: schema.setting.value }).from(schema.setting)
    .where(like(schema.setting.key, `${ENROLLMENT_TOKEN_KEY_PREFIX}%`))
    .all();
  let removed = 0;
  for (const row of rows) {
    const expiresAt = enrollmentExpiresAt(row.value);
    if (expiresAt !== null && expiresAt >= now) continue;
    db.delete(schema.setting).where(eq(schema.setting.key, row.key)).run();
    removed += 1;
  }
  return removed;
}
