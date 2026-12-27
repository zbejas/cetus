import { afterAll, beforeEach, describe, expect, test, mock } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../db/schema.ts";
import { CREATE_SQL } from "../db/sql.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cetus-hosts-rename-test-"));
const originalDataDir = process.env.CETUS_DATA_DIR;
const originalDbPath = process.env.CETUS_DB_PATH;
const originalAuthSecret = process.env.CETUS_AUTH_SECRET;
const originalStacksDir = process.env.CETUS_STACKS_DIR;
process.env.CETUS_DATA_DIR = dataDir;
process.env.CETUS_DB_PATH = path.join(dataDir, "cetus.db");
process.env.CETUS_AUTH_SECRET = "test-secret";
process.env.CETUS_STACKS_DIR = path.join(dataDir, "stacks");

const sqlite = new Database(":memory:");
sqlite.exec("PRAGMA foreign_keys = ON;");
sqlite.exec(CREATE_SQL);
const testDb = drizzle(sqlite, { schema });

mock.module("../db/index.ts", () => ({
  db: testDb,
  sqlite,
  runDatabaseMaintenance: () => {},
}));

mock.module("./docker.ts", () => ({
  getDockerInfo: async () => null,
  getDiskUsage: async () => null,
  getStats: async () => new Map(),
  getSystemDf: async () => [],
  listContainers: async () => [],
  listImages: async () => [],
  listNetworks: async () => [],
  listVolumes: async () => [],
}));

const {
  ensureLocalHost,
  getHostRow,
  normalizeHostName,
  renameHost,
  resolveEnrollmentHostName,
} = await import("./hosts.ts");
const { ApiError } = await import("./errors.ts");

function clearDb() {
  for (const table of [
    schema.hostCredential,
    schema.host,
    schema.hostGroup,
    schema.setting,
  ]) {
    testDb.delete(table).run();
  }
}

function insertHost(id: string, options: { name?: string; slug?: string; kind?: "local" | "worker" } = {}) {
  testDb.insert(schema.host).values({
    id,
    name: options.name ?? id,
    slug: options.slug ?? id,
    kind: options.kind ?? "worker",
    status: "online",
    info: "{}",
    labels: "{}",
    lastSeenAt: new Date(),
    createdAt: new Date(),
  }).run();
}

beforeEach(() => {
  clearDb();
});

afterAll(() => {
  mock.restore();
  if (originalDataDir === undefined) delete process.env.CETUS_DATA_DIR;
  else process.env.CETUS_DATA_DIR = originalDataDir;
  if (originalDbPath === undefined) delete process.env.CETUS_DB_PATH;
  else process.env.CETUS_DB_PATH = originalDbPath;
  if (originalAuthSecret === undefined) delete process.env.CETUS_AUTH_SECRET;
  else process.env.CETUS_AUTH_SECRET = originalAuthSecret;
  if (originalStacksDir === undefined) delete process.env.CETUS_STACKS_DIR;
  else process.env.CETUS_STACKS_DIR = originalStacksDir;
});

describe("host names", () => {
  test("normalizes valid names and rejects invalid input with host_name_invalid", () => {
    expect(normalizeHostName("  Media Box  ")).toBe("Media Box");
    expect(normalizeHostName("lxc-media_1.2")).toBe("lxc-media_1.2");
    expect(normalizeHostName("x".repeat(80))).toBe("x".repeat(80));

    const invalid = [
      "",
      "   ",
      "x".repeat(81),
      "line\nbreak",
      "tab\tname",
      "null\u0000byte",
      "del\u007fchar",
      undefined,
      null,
      42,
    ];
    for (const value of invalid) {
      let caught: unknown = null;
      try {
        normalizeHostName(value);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ApiError);
      if (!(caught instanceof ApiError)) throw new Error("expected ApiError");
      expect(caught.status).toBe(422);
      expect(caught.code).toBe("host_name_invalid");
    }
  });

  test("prefers the token name, then hello name, then worker fallback", () => {
    expect(resolveEnrollmentHostName("  Token Name  ", "Hello Name")).toBe("Token Name");
    expect(resolveEnrollmentHostName("   ", "  Hello Name ")).toBe("Hello Name");
    expect(resolveEnrollmentHostName(undefined, "Hello Name")).toBe("Hello Name");
    expect(resolveEnrollmentHostName("bad\nname", "Hello Name")).toBe("Hello Name");
    expect(resolveEnrollmentHostName("bad\u0000name", "bad\u0000hello")).toBe("worker");
    expect(resolveEnrollmentHostName(undefined, undefined)).toBe("worker");
  });

  test("renames hosts, keeps slug stable, allows duplicates, and includes the local host", async () => {
    insertHost("host-a", { name: "Alpha", slug: "alpha" });
    insertHost("host-b", { name: "Beta", slug: "beta" });
    insertHost("host-local", { name: "core", slug: "core", kind: "local" });

    const renamed = await renameHost("host-a", "  Gamma  ");
    expect(renamed).toMatchObject({ id: "host-a", name: "Gamma", slug: "alpha" });
    expect(getHostRow("host-a")).toMatchObject({ name: "Gamma", slug: "alpha" });

    const duplicate = await renameHost("host-a", "Beta");
    expect(duplicate).toMatchObject({ id: "host-a", name: "Beta", slug: "alpha" });
    expect(getHostRow("host-b")?.name).toBe("Beta");

    const local = await renameHost("host-local", "Manager");
    expect(local).toMatchObject({ id: "host-local", name: "Manager", slug: "core", kind: "local" });

    await expect(renameHost("host-a", "   ")).rejects.toMatchObject({
      status: 422,
      code: "host_name_invalid",
    });
    await expect(renameHost("missing", "Keep")).rejects.toMatchObject({
      status: 404,
      code: "host_not_found",
    });
  });

  test("ensureLocalHost defaults to core on insert and preserves custom name and slug on scans", async () => {
    const inserted = await ensureLocalHost();
    expect(inserted).toMatchObject({ id: "host-local", name: "core", slug: "core", kind: "local" });

    await renameHost("host-local", "My Manager");
    testDb.update(schema.host).set({ slug: "custom-manager-slug" }).where(eq(schema.host.id, "host-local")).run();

    const rescanned = await ensureLocalHost();
    expect(rescanned).toMatchObject({
      id: "host-local",
      name: "My Manager",
      slug: "custom-manager-slug",
      kind: "local",
    });
    expect(getHostRow("host-local")).toMatchObject({
      name: "My Manager",
      slug: "custom-manager-slug",
    });
  });
});
