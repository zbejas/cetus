import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

describe("database migrations", () => {
  test("adds stack.cetus_role idempotently to an existing database", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cetus-migration-test-"));
    const dbPath = path.join(tempDir, "cetus.db");
    const stacksDir = path.join(tempDir, "stacks");
    fs.mkdirSync(stacksDir, { recursive: true });
    try {
      const old = new Database(dbPath);
      old.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE stack (
          id TEXT PRIMARY KEY NOT NULL,
          host_id TEXT NOT NULL,
          name TEXT NOT NULL,
          dir TEXT NOT NULL,
          compose_file TEXT NOT NULL DEFAULT 'compose.yaml',
          project_name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'unknown',
          display_name TEXT,
          description TEXT,
          tags TEXT NOT NULL DEFAULT '[]',
          icon TEXT,
          metadata TEXT NOT NULL DEFAULT '{}',
          updated_at INTEGER NOT NULL,
          last_deployed_at INTEGER
        );
        INSERT INTO stack (id, host_id, name, dir, project_name, status, updated_at)
        VALUES ('old-stack', 'host-old', 'legacy', '/opt/stacks/legacy', 'legacy', 'running', 1);
      `);
      old.close();

      const moduleUrl = pathToFileURL(path.resolve(import.meta.dir, "index.ts")).href;
      const script = `
        const { sqlite } = await import(${JSON.stringify(moduleUrl)});
        const columns = sqlite.query("PRAGMA table_info(stack)").all().map((column) => column.name);
        const row = sqlite.query("SELECT id, cetus_role FROM stack WHERE id = 'old-stack'").get();
        const violations = sqlite.query("PRAGMA foreign_key_check").all();
        console.log(JSON.stringify({ columns, row, violations }));
      `;
      const env = {
        ...process.env,
        CETUS_DATA_DIR: tempDir,
        CETUS_DB_PATH: dbPath,
        CETUS_STACKS_DIR: stacksDir,
        CETUS_AUTH_SECRET: "migration-test-secret",
      };

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = Bun.spawnSync([process.execPath, "-e", script], {
          cwd: path.resolve(import.meta.dir, "../../../.."),
          env,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(result.exitCode).toBe(0);
        const output = JSON.parse(result.stdout.toString().trim().split("\n").pop() || "{}") as {
          columns: string[];
          row: { id: string; cetus_role: string | null };
          violations: unknown[];
        };
        expect(output.columns).toContain("cetus_role");
        expect(output.row).toEqual({ id: "old-stack", cetus_role: null });
        expect(output.violations).toEqual([]);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
