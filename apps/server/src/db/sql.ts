export const CREATE_SQL = `
CREATE TABLE IF NOT EXISTS user (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  email_verified INTEGER NOT NULL DEFAULT 0,
  image TEXT,
  role TEXT NOT NULL DEFAULT 'viewer',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS session_user_idx ON session(user_id);
CREATE INDEX IF NOT EXISTS session_expires_idx ON session(expires_at);
CREATE TABLE IF NOT EXISTS account (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  access_token TEXT,
  refresh_token TEXT,
  id_token TEXT,
  access_token_expires_at INTEGER,
  refresh_token_expires_at INTEGER,
  scope TEXT,
  password TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS account_user_idx ON account(user_id);
CREATE TABLE IF NOT EXISTS verification (
  id TEXT PRIMARY KEY NOT NULL,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS verification_identifier_idx ON verification(identifier);
CREATE TABLE IF NOT EXISTS host_group (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT 'glacier',
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS host_group_name_idx ON host_group(name);
CREATE TABLE IF NOT EXISTS host (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'local',
  status TEXT NOT NULL DEFAULT 'offline',
  group_id TEXT REFERENCES host_group(id) ON DELETE SET NULL,
  docker_version TEXT,
  os TEXT,
  arch TEXT,
  cpus INTEGER,
  memory INTEGER,
  info TEXT,
  labels TEXT NOT NULL DEFAULT '{}',
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS host_credential (
  host_id TEXT PRIMARY KEY NOT NULL REFERENCES host(id) ON DELETE CASCADE,
  secret_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS stack (
  id TEXT PRIMARY KEY NOT NULL,
  host_id TEXT NOT NULL REFERENCES host(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  dir TEXT NOT NULL,
  compose_file TEXT NOT NULL DEFAULT 'compose.yaml',
  project_name TEXT NOT NULL,
  cetus_role TEXT,
  status TEXT NOT NULL DEFAULT 'unknown',
  display_name TEXT,
  description TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  icon TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  last_deployed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS stack_host_name_idx ON stack(host_id, name);
CREATE INDEX IF NOT EXISTS stack_host_idx ON stack(host_id);
CREATE INDEX IF NOT EXISTS stack_host_status_idx ON stack(host_id, status);
CREATE TABLE IF NOT EXISTS operation (
  id TEXT PRIMARY KEY NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  host_id TEXT REFERENCES host(id) ON DELETE SET NULL,
  stack_id TEXT REFERENCES stack(id) ON DELETE SET NULL,
  stack_name TEXT,
  actor_type TEXT NOT NULL DEFAULT 'user',
  actor_id TEXT,
  actor_name TEXT NOT NULL DEFAULT 'system',
  output TEXT NOT NULL DEFAULT '',
  exit_code INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS operation_stack_idx ON operation(stack_id);
CREATE INDEX IF NOT EXISTS operation_stack_status_idx ON operation(stack_id, status);
CREATE INDEX IF NOT EXISTS operation_status_idx ON operation(status);
CREATE INDEX IF NOT EXISTS operation_started_idx ON operation(started_at);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  host_id TEXT,
  stack_id TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  ip TEXT,
  user_agent TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_created_idx ON audit_log(created_at);
CREATE INDEX IF NOT EXISTS audit_stack_idx ON audit_log(stack_id);
CREATE INDEX IF NOT EXISTS audit_stack_created_idx ON audit_log(stack_id, created_at);
CREATE TABLE IF NOT EXISTS api_key (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL UNIQUE,
  hash TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  host_ids TEXT NOT NULL DEFAULT '[]',
  stack_ids TEXT NOT NULL DEFAULT '[]',
  group_ids TEXT NOT NULL DEFAULT '[]',
  created_by TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS setting (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS registry_credential (
  id TEXT PRIMARY KEY NOT NULL,
  registry TEXT NOT NULL,
  username TEXT NOT NULL,
  secret TEXT NOT NULL,
  host_ids TEXT NOT NULL DEFAULT '[]',
  group_ids TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS registry_credential_registry_idx ON registry_credential(registry);
CREATE TABLE IF NOT EXISTS user_preference (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  palette TEXT,
  ui TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_grant (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  host_ids TEXT NOT NULL DEFAULT '[]',
  stack_ids TEXT NOT NULL DEFAULT '[]',
  group_ids TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS invite (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  name TEXT,
  role TEXT NOT NULL DEFAULT 'viewer',
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS invite_email_idx ON invite(email);
CREATE TABLE IF NOT EXISTS notification_channel (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  secret TEXT,
  events TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notification_delivery (
  id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL REFERENCES notification_channel(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notification_delivery_channel_idx ON notification_delivery(channel_id);
CREATE INDEX IF NOT EXISTS notification_delivery_created_idx ON notification_delivery(created_at);
CREATE TABLE IF NOT EXISTS backup (
  id TEXT PRIMARY KEY NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'creating',
  error TEXT,
  actor_name TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS backup_created_idx ON backup(created_at);
CREATE TABLE IF NOT EXISTS snapshot (
  id TEXT PRIMARY KEY NOT NULL,
  stack_id TEXT NOT NULL REFERENCES stack(id) ON DELETE CASCADE,
  file TEXT NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  author TEXT,
  reason TEXT NOT NULL DEFAULT 'save',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS snapshot_stack_idx ON snapshot(stack_id);
CREATE TABLE IF NOT EXISTS update_queue (
  id TEXT PRIMARY KEY NOT NULL,
  stack_id TEXT NOT NULL REFERENCES stack(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  stack_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  position INTEGER NOT NULL DEFAULT 0,
  trigger TEXT NOT NULL DEFAULT 'bulk',
  config TEXT NOT NULL DEFAULT '{}',
  actor_name TEXT NOT NULL,
  operation_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS update_queue_status_idx ON update_queue(status, position);
CREATE INDEX IF NOT EXISTS update_queue_stack_idx ON update_queue(stack_id);
CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  target_mode TEXT NOT NULL DEFAULT 'all',
  exclude_stack_ids TEXT NOT NULL DEFAULT '[]',
  include_ungrouped INTEGER NOT NULL DEFAULT 0,
  schedule_kind TEXT NOT NULL DEFAULT 'cron',
  timezone TEXT NOT NULL,
  once_at INTEGER,
  interval_minutes INTEGER,
  cron TEXT,
  update_options TEXT NOT NULL DEFAULT '{}',
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_status TEXT,
  completed_at INTEGER,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_by_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_enabled_next_idx ON task(enabled, next_run_at);
CREATE TABLE IF NOT EXISTS task_group (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES host_group(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS task_group_task_group_idx ON task_group(task_id, group_id);
CREATE INDEX IF NOT EXISTS task_group_task_idx ON task_group(task_id);
CREATE INDEX IF NOT EXISTS task_group_group_idx ON task_group(group_id);
CREATE TABLE IF NOT EXISTS task_target (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  stack_id TEXT REFERENCES stack(id) ON DELETE SET NULL,
  stack_name TEXT NOT NULL DEFAULT '',
  services TEXT NOT NULL DEFAULT '[]',
  exclude_services TEXT NOT NULL DEFAULT '[]',
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS task_target_task_idx ON task_target(task_id);
CREATE INDEX IF NOT EXISTS task_target_stack_idx ON task_target(stack_id);
CREATE TABLE IF NOT EXISTS task_run (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT REFERENCES task(id) ON DELETE CASCADE,
  task_name TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  scheduled_for INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  actor_name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  error TEXT
);
CREATE INDEX IF NOT EXISTS task_run_task_started_idx ON task_run(task_id, started_at);
CREATE INDEX IF NOT EXISTS task_run_status_started_idx ON task_run(status, started_at);
CREATE TABLE IF NOT EXISTS task_run_target (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES task_run(id) ON DELETE CASCADE,
  stack_id TEXT REFERENCES stack(id) ON DELETE SET NULL,
  stack_name TEXT NOT NULL,
  host_id TEXT REFERENCES host(id) ON DELETE SET NULL,
  host_name TEXT NOT NULL,
  services TEXT NOT NULL DEFAULT '[]',
  operation_id TEXT,
  status TEXT NOT NULL,
  error TEXT,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS task_run_target_run_idx ON task_run_target(run_id);
CREATE INDEX IF NOT EXISTS task_run_target_operation_idx ON task_run_target(operation_id);
`;
