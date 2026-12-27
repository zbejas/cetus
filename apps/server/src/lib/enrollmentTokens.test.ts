import { beforeEach, describe, expect, test, mock } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../db/schema.ts";
import { CREATE_SQL } from "../db/sql.ts";

const sqlite = new Database(":memory:");
sqlite.exec("PRAGMA foreign_keys = ON;");
sqlite.exec(CREATE_SQL);
const testDb = drizzle(sqlite, { schema });

mock.module("../db/index.ts", () => ({
  db: testDb,
  sqlite,
  runDatabaseMaintenance: () => {},
}));

const { ENROLLMENT_TOKEN_KEY_PREFIX, pruneExpiredEnrollmentTokens } = await import("./enrollmentTokens.ts");

function insertSetting(key: string, value: string) {
  testDb.insert(schema.setting).values({ key, value, updatedAt: new Date() }).run();
}

beforeEach(() => {
  testDb.delete(schema.setting).run();
});

describe("pruneExpiredEnrollmentTokens", () => {
  test("removes expired and malformed enrollment tokens but keeps live and unrelated settings", () => {
    const now = 1_000_000;
    insertSetting(`${ENROLLMENT_TOKEN_KEY_PREFIX}expired`, JSON.stringify({ name: "old", expiresAt: now - 1 }));
    insertSetting(`${ENROLLMENT_TOKEN_KEY_PREFIX}expired-edge`, JSON.stringify({ name: "old", expiresAt: now - 1_000 }));
    insertSetting(`${ENROLLMENT_TOKEN_KEY_PREFIX}malformed`, "{not-json");
    insertSetting(`${ENROLLMENT_TOKEN_KEY_PREFIX}missing-expiry`, JSON.stringify({ name: "old" }));
    insertSetting(`${ENROLLMENT_TOKEN_KEY_PREFIX}live`, JSON.stringify({ name: "live", expiresAt: now + 60_000 }));
    insertSetting(`${ENROLLMENT_TOKEN_KEY_PREFIX}boundary`, JSON.stringify({ name: "edge", expiresAt: now }));
    insertSetting("settings.publicUrl", "http://localhost:3000");

    expect(pruneExpiredEnrollmentTokens(now)).toBe(4);

    const remaining = testDb.select({ key: schema.setting.key }).from(schema.setting).all()
      .map((row) => row.key)
      .sort();
    expect(remaining).toEqual([
      "settings.publicUrl",
      `${ENROLLMENT_TOKEN_KEY_PREFIX}boundary`,
      `${ENROLLMENT_TOKEN_KEY_PREFIX}live`,
    ]);
  });

  test("is idempotent when nothing is expired", () => {
    insertSetting(`${ENROLLMENT_TOKEN_KEY_PREFIX}live`, JSON.stringify({ name: "live", expiresAt: 2_000 }));
    expect(pruneExpiredEnrollmentTokens(1_000)).toBe(0);
    expect(pruneExpiredEnrollmentTokens(1_000)).toBe(0);
    expect(testDb.select().from(schema.setting).all()).toHaveLength(1);
  });
});
