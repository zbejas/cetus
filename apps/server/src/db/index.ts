import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { config } from "../config.ts";
import * as schema from "./schema.ts";
import { CREATE_SQL } from "./sql.ts";

const sqlite = new Database(config.dbPath, { create: true });
sqlite.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA cache_size = -32768;
  PRAGMA mmap_size = 134217728;
  PRAGMA temp_store = MEMORY;
  PRAGMA wal_autocheckpoint = 1000;
  PRAGMA journal_size_limit = 67108864;
`);
sqlite.exec(CREATE_SQL);

function migrateTaskTargetSnapshot() {
  const columns = sqlite.query("PRAGMA table_info(task_target)").all() as Array<{ name: string }>;
  if (columns.length === 0) return;
  const foreignKeys = sqlite.query("PRAGMA foreign_key_list(task_target)").all() as Array<{
    table: string;
    from: string;
    on_delete: string;
  }>;
  const stackFk = foreignKeys.find((row) => row.table === "stack" && row.from === "stack_id");
  const hasStackName = columns.some((column) => column.name === "stack_name");
  if (hasStackName && stackFk?.on_delete === "SET NULL") return;

  const stackName = hasStackName
    ? "COALESCE(NULLIF(tt.stack_name, ''), (SELECT name FROM stack s WHERE s.id = tt.stack_id), tt.stack_id, '')"
    : "COALESCE((SELECT name FROM stack s WHERE s.id = tt.stack_id), tt.stack_id, '')";
  sqlite.exec("PRAGMA foreign_keys = OFF;");
  try {
    sqlite.exec("BEGIN;");
    sqlite.exec(`
      DROP TABLE IF EXISTS task_target_new;
      CREATE TABLE task_target_new (
        id TEXT PRIMARY KEY NOT NULL,
        task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
        stack_id TEXT REFERENCES stack(id) ON DELETE SET NULL,
        stack_name TEXT NOT NULL DEFAULT '',
        services TEXT NOT NULL DEFAULT '[]',
        exclude_services TEXT NOT NULL DEFAULT '[]',
        position INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO task_target_new (id, task_id, stack_id, stack_name, services, exclude_services, position)
      SELECT tt.id, tt.task_id,
        CASE WHEN EXISTS (SELECT 1 FROM stack s WHERE s.id = tt.stack_id) THEN tt.stack_id ELSE NULL END,
        ${stackName}, tt.services, tt.exclude_services, tt.position
      FROM task_target tt
      WHERE EXISTS (SELECT 1 FROM task t WHERE t.id = tt.task_id);
      DROP TABLE task_target;
      ALTER TABLE task_target_new RENAME TO task_target;
      CREATE INDEX IF NOT EXISTS task_target_task_idx ON task_target(task_id);
      CREATE INDEX IF NOT EXISTS task_target_stack_idx ON task_target(stack_id);
    `);
    sqlite.exec("COMMIT;");
  } catch (error) {
    sqlite.exec("ROLLBACK;");
    throw error;
  } finally {
    sqlite.exec("PRAGMA foreign_keys = ON;");
  }
  const violations = sqlite.query("PRAGMA foreign_key_check(task_target)").all();
  if (violations.length > 0) {
    throw new Error(`task_target migration left foreign key violations: ${JSON.stringify(violations)}`);
  }
}

function addColumnIfMissing(table: string, column: string, definition: string) {
  const columns = sqlite.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.length === 0) return;
  if (columns.some((entry) => entry.name === column)) return;
  sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function migrateHostGroupColumns() {
  addColumnIfMissing("host", "group_id", "TEXT REFERENCES host_group(id) ON DELETE SET NULL");
  addColumnIfMissing("task", "created_by_id", "TEXT");
  addColumnIfMissing("task", "include_ungrouped", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("api_key", "group_ids", "TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing("registry_credential", "group_ids", "TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing("user_preference", "ui", "TEXT NOT NULL DEFAULT '{}'");
  sqlite.exec("CREATE INDEX IF NOT EXISTS host_group_idx ON host(group_id);");
}

function migrateStackCetusRole() {
  addColumnIfMissing("stack", "cetus_role", "TEXT");
}

migrateTaskTargetSnapshot();
migrateHostGroupColumns();
migrateStackCetusRole();
sqlite.exec("DELETE FROM task_target WHERE NOT EXISTS (SELECT 1 FROM task t WHERE t.id = task_target.task_id);");

const foreignKeyViolations = sqlite.query("PRAGMA foreign_key_check").all();
if (foreignKeyViolations.length > 0) {
  throw new Error(`database migration left foreign key violations: ${JSON.stringify(foreignKeyViolations)}`);
}

export function runDatabaseMaintenance() {
  sqlite.exec("PRAGMA analysis_limit = 400; PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE);");
}

runDatabaseMaintenance();

export const db = drizzle(sqlite, { schema });
export { sqlite };
