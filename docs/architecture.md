# Architecture - manager, workers, and data ownership

## Overview

Cetus is a compose-native fleet control plane. One Bun process is the manager: it serves the React SPA, the scoped REST API, MCP, and the worker WebSocket. Workers dial out to the manager and run Docker commands on their own hosts. Compose files stay on disk under the stacks directory. SQLite stores the index, operations, audit entries, host groups, users, grants, settings, API keys, registry credentials, notifications, task schedules, task runs, and sealed secrets.

Run one manager per SQLite database. The schedulers and worker registry are in-process, so a second manager against the same database would duplicate background work.

## Key files

| File | Purpose |
|---|---|
| `apps/server/src/index.ts` | Process entry. Selects manager or worker mode and starts the HTTP listener |
| `apps/server/src/http/app.ts` | Elysia app, origin checks, auth bridge, REST routes, MCP route, worker socket, static SPA |
| `apps/server/src/auth.ts` | better-auth setup, generic OIDC provider, session rules, first-boot seed users |
| `apps/server/src/config.ts` | Bootstrap environment, stored settings, master key, auth secret, package version |
| `apps/server/src/db/index.ts` | SQLite handle, WAL and foreign-key pragmas, schema bootstrap and idempotent column migrations |
| `apps/server/src/db/sql.ts` | Idempotent `CREATE TABLE` and `CREATE INDEX` statements |
| `apps/server/src/db/schema.ts` | Drizzle table definitions used by the server |
| `apps/server/src/lib/docker.ts` | Docker CLI and Compose helpers, inventory, stats, log reads |
| `apps/server/src/lib/hostGroups.ts` | Host group CRUD, reorder, impact, delete cleanup, host assignment, group id validation |
| `apps/server/src/lib/stacks.ts` | Stack scan, role classification on sync, worker Cetus stack lookup, compose and metadata reads and writes, validation, snapshots |
| `apps/server/src/lib/cetusWorker.ts` | Cetus stack descriptor parsing, identity matching, role classification, and role-aware helpers |
| `apps/server/src/lib/operations.ts` | Operation lifecycle, compose actions, output capture, notification dispatch |
| `apps/server/src/lib/selfContainer.ts` | Container identity lookup for manager and worker self-update and stack classification |
| `apps/server/src/lib/selfInfo.ts` | Manager self identity, self-update target check, and Cetus lifecycle protection |
| `apps/server/src/lib/selfUpdate.ts` | Detached self-update helper script, rollback tag, and helper launch |
| `apps/server/src/lib/updateQueue.ts` | Persistent manual update queue and serial manager |
| `apps/server/src/lib/operationEvents.ts` | Operation-finished events used to advance the update queue |
| `apps/server/src/lib/registries.ts` | Per-host registry credentials with live host group expansion and Docker config generation |
| `apps/server/src/lib/remote.ts` | Worker registry, command correlation, remote logs, remote update checks |
| `apps/server/src/lib/hosts.ts` | Local and remote host summaries, inventory merge, group fields |
| `apps/server/src/lib/security.ts` | Actor resolution, API key verification, scope checks, group expansion, user grants, task owner access, audit writes |
| `apps/server/src/lib/settings.ts` | Runtime settings validation, OIDC and SMTP persistence, settings view |
| `apps/server/src/lib/apiDocs.ts` | OpenAPI explorer shell and client asset |
| `apps/server/src/lib/backups.ts` | Backup creation, retention, download, delete, and restore staging |
| `apps/server/src/lib/restore.ts` | Pending restore applied before SQLite opens |
| `apps/server/src/lib/tasks.ts` | Task CRUD, group targets, visibility, preview, manual run, run history, dashboard and stack task lists |
| `apps/server/src/lib/taskConfig.ts` | Task input validation, timezone checks, update-option bounds, group task rules, Cetus lifecycle rejection |
| `apps/server/src/lib/taskTargets.ts` | Live all-stack, group, and selected target resolution, availability reasons, warnings |
| `apps/server/src/lib/taskSchedule.ts` | Next-run computation for once, interval, and cron schedules |
| `apps/server/src/lib/taskScheduler.ts` | 15-second due-task tick, boot catch-up, missed-run records, next-run refresh |
| `apps/server/src/lib/taskRunner.ts` | Run and target rows, operation dispatch with owner access, concurrency, status aggregation, recovery |
| `apps/server/src/lib/taskMigration.ts` | Legacy schedule conversion, migration marker, stored report |
| `apps/server/src/lib/scheduler.ts` | Update-check sweep, backup tick, and retention job including task runs |
| `apps/server/src/lib/updateCheck.ts` | Registry digest checks and update state |
| `apps/server/src/lib/autoUpdateRunner.ts` | Health-gated update execution and rollback |
| `apps/server/src/lib/notifications.ts` | Email, ntfy, and webhook delivery and delivery log |
| `apps/server/src/lib/mailer.ts` | SMTP transport and test messages |
| `apps/server/src/lib/autoUpdateState.ts` | Per-host, per-registry pull rate-limit cooldown |
| `apps/server/src/lib/updateCheckState.ts` | Update-check cache and per-stack results |
| `apps/server/src/lib/composeConfig.ts` | Compose parsing and normalization helpers |
| `apps/server/src/lib/snapshots.ts` | Snapshot file listing and per-stack retention |
| `apps/server/src/lib/stackNames.ts` | Shared path-safe stack name validation |
| `apps/server/src/lib/cron.ts` | Five-field cron matching with timezone support |
| `apps/server/src/lib/invites.ts` | Invite creation, hashing, lookup, revocation |
| `apps/server/src/lib/preferences.ts` | Per-user palette and UI layout preferences |
| `apps/server/src/lib/logSources.ts` | Flattened container log source list with host and group fields |
| `apps/server/src/lib/secrets.ts` | AES-256-GCM seal and open helpers |
| `apps/server/src/lib/errors.ts` | API error type and JSON error responses |
| `apps/server/src/worker.ts` | Worker entrypoint, outbound WebSocket, snapshot loop, command executor |
| `packages/shared/src/index.ts` | Shared barrel exports |
| `packages/shared/src/hostGroups.ts` | Group color tokens, default color, and color guard |
| `packages/shared/src/types.ts` | Shared API and domain types, including group, grant, and UI preference types |
| `packages/shared/src/tasks.ts` | Task actions, schedules, target modes, group targets, runs, migration report, update options |
| `packages/shared/src/scopes.ts` | Scope list, role mapping, scope helpers |
| `packages/shared/src/palettes.ts` | Palette ids and the Glacier default |
| `apps/web/src/main.tsx` | SPA entry and providers |
| `apps/web/src/router.tsx` | SPA route tree |
| `apps/web/src/pages/` | Route pages for dashboard, stacks, hosts, logs, tasks, activity, and settings |
| `apps/web/src/components/HostGroups.tsx` | Group color dot, group section header, collapse control, group action menu and stop confirmation |
| `apps/web/src/components/HostGroupsDialog.tsx` | Manage groups dialog with create, edit, reorder, and impact-based delete |
| `apps/web/src/components/CommandPalette.tsx` | Search or jump palette including lazy container search and Logs deep links |
| `apps/web/src/lib/api.ts` | Typed API client and request helpers |
| `apps/web/src/lib/queries.ts` | TanStack Query definitions |
| `apps/web/src/components/AppShell.tsx` | Session gate, navigation, command palette host |
| `apps/web/public/` | Favicon, maskable icons, manifest, and the monochrome Safari icon |
| `compose/manager.yaml` | Manager container definition |
| `compose/worker.yaml` | Worker container definition |
| `Dockerfile` | Production image build |

## How it works

### Topology

```text
Browser
  |
  v
Manager Bun :3000
  |-- /api/*      -> Elysia -> SQLite + Docker/Compose + workers
  |-- /mcp        -> JSON-RPC tools over scoped API keys
  |-- /api/ws/*   -> worker and live-log WebSockets
  `-- /*          -> dist/web SPA
        ^
        | outbound WebSocket, no inbound worker port
        |
  Worker Bun + Docker CLI on a remote host
```

The manager is the only public HTTP surface. A worker opens one outbound WebSocket to `/api/ws/worker`, receives commands, runs them with the local Docker and Compose CLI, and streams results back.

### Boot sequence

1. `apps/server/src/index.ts` reads `CETUS_MODE`. `worker` imports `worker.ts`; every other value applies a pending restore, then starts the manager.
2. `config.ts` reads bootstrap environment variables, then overlays stored `settings.*` rows, and creates or reads the master key and auth secret.
3. `db/index.ts` opens SQLite, enables WAL, foreign keys, and a busy timeout, then applies `CREATE_SQL`.
4. `createApp()` seeds the first admin when the user table is empty and the bootstrap credentials are set, initializes manager self identity, syncs the stacks directory with `stack.cetus_role` classification, migrates legacy schedules into tasks, and starts the task, update-check, update-queue, backup, and retention schedulers.
5. Elysia binds the routes and begins listening on `CETUS_PORT`.

### Request flow

| Request | Path |
|---|---|
| Public health and auth config | `/api/health`, `/api/auth-config` |
| better-auth endpoints | `/api/auth/*`; public sign-up is rejected before the handler |
| Invite flow | `/api/invites/:token`, `/api/invites/:token/accept`; public |
| Signed-in session | `/api/me`, `/api/preferences` (palette and UI preferences) |
| Fleet API | `/api/dashboard`, `/api/hosts*`, `/api/stacks*`, `/api/operations*`, `/api/audit*` |
| Hosts and groups | `/api/host-groups*`, `PATCH /api/hosts/:id` (rename or group assignment), `POST /api/host-groups/:id/actions` |
| Tasks | `/api/tasks*`; task CRUD with all, group, and selected targets, preview, manual run, enable, and run history |
| Logs | `/api/logs/sources`, `/api/containers/:id/logs*`, `/api/stacks/:id/logs*` |
| Access and settings | `/api/keys*`, `/api/users*` (including `PUT /api/users/:id/grants`), `/api/invites*`, `/api/settings*`, `/api/notifications*`, `/api/backups*` |
| API reference | `/api/openapi.json`, `/api/docs`; public |
| MCP | `/mcp` |
| Worker socket | `/api/ws/worker` |
| SPA | `/*`, served from `dist/web` with an `index.html` fallback |

Most API requests resolve an actor from a session cookie or an API key, check the required scope, and then call the owning library. Public exceptions are `/api/health`, `/api/auth-config`, `/api/auth/*`, and the invite validation and acceptance routes. Mutating API requests with an `Origin` header must come from a trusted origin. In production the app also sets CSP, HSTS when the public URL is HTTPS, and standard browser hardening headers.

### Data ownership

| Store | Owns |
|---|---|
| Stack files under `CETUS_STACKS_DIR` | Compose YAML, optional `.env`, optional `cetus.json`, `.cetus/snapshots/` |
| SQLite `host_group` | Host group name, color, position, and order |
| SQLite `host`, `stack`, `snapshot` | Manager-owned host display name, stable host slug, host group assignment, host self descriptor in `host.info.cetusStack`, stack index, `stack.cetus_role` (`manager`, `worker`, or null), metadata, and snapshots |
| SQLite `operation`, `audit_log` | Operation output and audit history |
| SQLite `task`, `task_group`, `task_target`, `task_run`, `task_run_target` | Task definitions, group and selected targets, run status, and operation links |
| SQLite `user`, `session`, `account`, `verification` | better-auth identity and sessions |
| SQLite `user_grant` | Per-user host, group, and stack access grants |
| SQLite `api_key` | Hashed API key secrets, scopes, host, group, and stack targets, expiry, revocation |
| SQLite `registry_credential` | Sealed registry logins and explicit host and group targets |
| SQLite `setting`, `user_preference` | Runtime settings, per-user palette, and UI preferences (`ui`) |
| SQLite `invite` | Hashed one-time invite tokens |
| SQLite `notification_channel`, `notification_delivery` | Channels and delivery attempts |
| `data/cetus.db` | The database itself |
| `data/master.key`, `data/auth.secret` | Secret material created on first boot |
| `data/operations/`, `data/trash/` | Operation logs and deleted stack trash |
| `data/backups/`, `data/.restore/`, `data/restore-previous/` | Local backups, staged restores, and pre-restore copies |
| `data-worker/worker.json` | Worker host id and reconnect secret, mode `0600` |

The Compose files are the source of truth for YAML. SQLite is an index and control-plane state, not a second copy of the files. A remote worker's disk is the source of truth for its stacks; the manager keeps the last snapshot.

### SQLite and hot paths

- WAL mode, `synchronous=NORMAL`, a 5-second busy timeout, a 32 MB page cache, a 128 MB mmap window, memory temp storage, and a 64 MB WAL size limit.
- `PRAGMA optimize` runs at startup and after the daily retention delete. `PRAGMA wal_checkpoint(TRUNCATE)` follows the retention delete so the WAL file shrinks.
- Indexes cover the query shapes that grow with fleet size: host group assignment, stack host and status counts, operation stack/status and start time, audit stack and time, notification delivery time, session expiry, and verification identifiers.
- `listStacks` reads one `docker ps -a` snapshot and reuses it for every stack. It skips `docker stats`. Stack detail reads container stats only for the stack being viewed.
- Worker snapshots read containers with one fresh `docker ps` call every 15 seconds by default, keeping stack and container status current, and send compose and env text only when their hashes change. Heavy inventory helpers are TTL-cached in `docker.ts` with in-flight coalescing and successful-result-only caching: Docker info and system df for 5 minutes, images, volumes, networks, and disk usage for 60 seconds, plus the manager's 1.5 second container cache. Successful worker and local manager mutations invalidate these caches with generation guards. Snapshot triggers are single-flight with at most one queued follow-up. The manager merges delta snapshots with the previous cached text and skips unchanged stack rows; worker host heartbeats and snapshot metadata writes are throttled to once a minute when nothing changed.
- Update-check rows are read with a primary-key range on the `setting` table instead of scanning every setting.
- Due tasks use `task_enabled_next_idx` on `task(enabled, next_run_at)`. Run history reads by task and start time, and target rows are indexed by run and operation id.
- The operations list is compact by default in the browser: it omits retained output, and the Activity dialog fetches the full output for the selected operation.
- The Activity page paginates the latest 60 operations and 100 audit events in the browser. Page changes do not issue new API requests.

### Auth and scopes

- Browser sessions use better-auth cookies. Public email sign-up is disabled; admins create users or one-time invites.
- API keys use `cetus_<prefix>.<secret>`. Cetus stores a SHA-256 hash of the secret and the prefix, compares the secret in constant time, and shows the full key once.
- Roles map to scopes: `viewer` is read-only and includes `tasks:read`, `operator` adds stack writes, deploys, container actions, exec, image writes, update applies, `tasks:write`, and container terminal, and `admin` has every scope including host group management (`hosts:write`) and user grants (`grants:write`).
- An API key can carry a narrower scope list plus host, group, and stack targets. Group targets expand live to hosts in those groups and union with explicit host targets; stack targets remain an additional AND restriction. Target checks apply to list results, group actions, log sources, and actions.
- Non-admin users can carry per-user grants in `user_grant` for hosts, groups, and stacks. No grants means full fleet access; any grant makes an allow-list from explicit hosts plus hosts in granted groups, every stack on an allowed host, and explicit stacks. Admins bypass grants. Grants apply to host and stack lists, actions, group actions, log sources and streams, dashboard data, audit visibility, operations, update queue, and tasks. Task runs resolve with the creator's live grants; a missing creator resolves no targets. See [Host groups](host-groups.md) for the full access model.
- OIDC client secrets, SMTP passwords, and notification tokens are sealed with AES-256-GCM using the instance master key. The API never returns sealed values.

### Workers

The worker sends `hello` with either a one-time enrollment token or a stored host id and secret. On token enrollment the manager uses the normalized token name, then a valid `hello.name`, then `worker`; resumed connections and snapshots always use the stored host name. The manager answers with `enrolled`, including the manager-owned host name, then accepts snapshots, heartbeats, log chunks, update-check results, compose write results, container action results, stack exec results, and operation output. Manager commands include compose actions, metadata and compose writes, container actions, stack exec, update checks, updates, and log requests. Task runs use the existing compose and update messages; there is no task-specific worker message.

Host groups are manager-side metadata only. An enrollment token may store an optional `groupId` that is applied when the host connects if the group still exists; no worker protocol message changes. Remote stacks inherit the host's group in unified views. Moving a host between groups or deleting a group resyncs registry auth with connected workers.

Workers send a `cetusStack` descriptor in `hello` and `snapshot` info with role `worker` plus container ID, Compose project, service, working directory, and image reference. The manager stores it in `host.info`, reclassifies existing stacks on `hello`, and recomputes `stack.cetus_role` during snapshot sync and local scans. Role classification matches container ID, project name, or normalized working directory, with compose marker and legacy literal fallbacks for older workers. Unrelated stacks that merely use the Cetus image are not classified.

Enrollment tokens expire after 15 minutes and are single use. Reconnects use the secret in `data-worker/worker.json`. The protocol and remote capability limits are owned by [Worker mode](worker.md).

### Background work

- Workers send a snapshot and heartbeat on one loop every 15 seconds by default (`CETUS_WORKER_SNAPSHOT_MS`, minimum 5000) and sample stats every 30 seconds by default (`CETUS_WORKER_STATS_MS`, minimum 10000) after one awaited startup refresh. Invalid cadence values fall back to the default. Snapshot triggers are coalesced to one running snapshot plus at most one follow-up. See [Worker mode](worker.md).
- The update-check sweep runs 15 seconds after boot and then every six hours. It skips stacks checked in the last hour and stacks currently updating.
- The task scheduler ticks every 15 seconds, starts due tasks, catches up missed one-time tasks and records missed recurring ticks at boot, and computes next runs in each task timezone. All-stack and group targets resolve live at run time; runs resolve with the creator's current grants. Update targets run concurrently up to `CETUS_TASK_CONCURRENCY` (default 2); lifecycle targets run sequentially. See [Tasks](tasks.md).
- Group actions dispatch lifecycle operations per stack and enqueue update actions through the persistent update queue. They skip offline hosts and stacks with running operations, exclude Cetus stacks, and write `hostgroup.action` audit rows. See [Host groups](host-groups.md).
- A failed registry pull that matches a structured rate limit records a cooldown for that host and registry only. Short `retry-after` delays retry inside the update operation first; the cooldown default is 2 minutes (`CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES`).
- Manual fleet updates use the persistent `update_queue` table. The manager starts one entry at a time by default, advances when the operation finishes, keeps paused entries queued while unaffected hosts and registries continue, and keeps the queue across restarts.
- Worker-role Cetus stacks are hidden from fleet lists, update sweeps, update queues, and bulk updates regardless of stack directory or project name. Update tasks can still target a Cetus stack through the manager or worker self-update helper; lifecycle tasks exclude every manager-role and worker-role Cetus stack. Group actions exclude Cetus stacks entirely by role and self identity.
- Update execution runs the health gate and rolls back to the previous compose file and image ids on failure. The health gate reads real healthcheck intervals and treats intervals longer than the grace period as informational. See [Updates](updates.md).
- The backup scheduler ticks every minute, runs a daily backup at `CETUS_BACKUP_CRON`, and prunes older archives to `CETUS_BACKUP_KEEP`. See [Backups](backups.md).
- The retention job runs daily and deletes audit rows older than `CETUS_AUDIT_RETENTION_DAYS`, notification deliveries older than `CETUS_NOTIFICATION_RETENTION_DAYS`, finished operations and their log files older than `CETUS_OPERATION_RETENTION_DAYS`, expired sessions and verification rows, task runs older than 30 days and all but the newest 200 runs per task, local snapshot history beyond `CETUS_SNAPSHOT_KEEP`, and orphan `updatecheck:` and `autoupdate.next:` settings for deleted or hidden stacks.

### Frontend routes

| Route | Page |
|---|---|
| `/login` | Local and OIDC sign-in |
| `/invite/:token` | Invite acceptance |
| `/` | Dashboard with grouped Fleet health and Recent stacks when host groups exist |
| `/stacks` | Stack list with Grouped/Flat toggle, group filter, group search, and scan |
| `/stacks/:stackId` | Stack cockpit, compose editor, services, logs, snapshots |
| `/logs` | Fleet log workspace, including `?container=<id>&host=<hostId>` deep links |
| `/hosts` | Host list grouped by host group, card rename and group assignment, and Manage groups |
| `/hosts/enroll` | Worker enrollment with a required manager-owned name and optional host group |
| `/hosts/:hostId` | Host detail, rename, inventory, and group assignment |
| `/tasks` | Task list, group target editor, run history, migration report |
| `/activity` | Operations and audit |
| `/settings` | Instance, appearance, registry credentials, access with user grants, authentication, mail, notifications, API keys with group targets, audit, backup |

`GET /api/dashboard` returns the next enabled tasks in `scheduledTasks`, the next enabled update task in `nextUpdateTask`, and visible group summaries in `hostGroups`. `GET /api/stacks/:id` returns the tasks that resolve to that stack in `scheduledTasks`. Both embedded lists are empty unless the actor has `tasks:read`; they use the same task visibility and key restriction rules as `/api/tasks`. `GET /api/me` returns `preferences.ui` for grouped view layout and collapse state. The Search or jump command palette lazily reads `/api/logs/sources` to find containers and opens the `/logs` deep link directly. See [API and MCP](api.md#tasks) and [Host groups](host-groups.md).

## Gotchas & invariants

- The manager is the only public HTTP surface. Never publish an inbound worker port; workers dial out.
- SQLite is not the source of YAML. Editing a compose file on disk without a scan leaves the index stale until `syncStacks` runs.
- Remote compose editing, delete, managed container actions, and non-interactive stack exec use explicit worker messages. Remote stack exec uses `stack.exec` and `stack.exec.result` on the worker and never silently targets the manager's Docker daemon. Remote snapshot restore and remote PTY terminals are not implemented; the API returns `501` and the UI disables those controls instead of silently targeting the manager's Docker daemon.
- Standalone containers without a Compose project label are read-only in the UI and API. Add them to a Compose stack before managing their lifecycle.
- The public URL is the better-auth issuer and is fixed at process start. Changing it requires a manager restart.
- OIDC configuration is read when better-auth initializes. Save it, then restart the manager.
- When Docker is detected, the stacks directory is locked to the mounted path. Set `CETUS_ALLOW_STACKS_DIR_CHANGE=true` only when you intend to move it.
- Losing `data/master.key` makes every sealed OIDC secret, SMTP password, and notification token unreadable. Back it up with the database.
- MCP uses the same API keys and scopes as REST. A key restricted by host, group, or stack is filtered in list results and blocked on actions. Host group tools are listed in [Host groups](host-groups.md) and [API and MCP](api.md).
- The OpenAPI document is generated from Elysia route schemas. Response schemas are optional and currently missing on most routes; add one when a response contract must be public.
- A staged restore is applied before config and SQLite open. The manager does not listen until the replacement finishes. See [Backups](backups.md).
- The server serves `dist/web`. Without a web build, `/` returns `503` while the API stays available.
- Tasks is the only schedule model for stack actions and image updates. Legacy `settings.autoUpdate` and `cetus.json` `autoUpdate` values are ignored after the one-time migration. Do not add a second scheduler or per-stack schedule path for stacks.
- All-stack and group tasks resolve at run time, so new stacks join without editing the task. Update tasks include the Cetus manager and worker stacks through self-update; lifecycle tasks exclude Cetus stacks. See [Tasks](tasks.md).
- Host display names are manager-owned after enrollment. Rename from the UI, `PATCH /api/hosts/:id`, or MCP `rename_host`; the slug stays stable, duplicate names are allowed, and `CETUS_WORKER_NAME` is only an optional legacy fallback. Local stack sync preserves an existing local host name and slug. See [API and MCP](api.md#host-names).
- Host groups are manager-side only: one group per host including the local manager, Ungrouped as a fallback, and no worker protocol or host file change. Deleting a group strips references from keys, registry credentials, and grants and cascades `task_group` rows; it never deletes hosts or stacks. Moving hosts or deleting groups resyncs registry auth. See [Host groups](host-groups.md).
- API key host access is the union of explicit hosts and current group hosts while stack targets remain an AND restriction. User grants are a union allow-list that restricts only when present; admins bypass grants and `grants:write` is admin-only. Restricted keys cannot see or create all-stack or group tasks; task runs resolve with the creator's live grants and a missing creator resolves no targets.
- Down tasks are selected-stack only. Group actions exclude Cetus stacks, and group action stop requires an extra confirmation in the UI.
- Grouped view collapse state and the Stacks Flat/Grouped toggle are stored in `user_preference.ui`. Group color tokens are fixed and independent of the active theme palette. With zero named groups the existing flat views remain.
- A completed once task cannot be re-enabled with its past time. Set a new future time first or the API returns `task_once_at_required`.
- Deleting a task cascades to its runs and target rows. Operation rows remain under Activity.
- An offline worker target is skipped at run time with a reason instead of failing the whole task run.
- The task scheduler, other schedulers, and worker registry are in-process. Do not run multiple managers against one database.
- `data/`, `data-worker/`, `dist/`, logs, and worker credentials are runtime state and must not be committed.

## Related docs

- [API and MCP](api.md) - REST conventions, OpenAPI explorer, MCP tools, scopes
- [Host groups](host-groups.md) - group model, views, actions, group targets, access model
- [Backups](backups.md) - backup contents, schedule, restore
- [Settings and configuration](settings.md) - bootstrap environment, settings keys, auth, mail, notifications
- [Worker mode](worker.md) - enrollment, protocol, remote capabilities
- [Fleet logs](logs.md) - log workspace and streaming path
- [Tasks](tasks.md) - unified schedules, targets, catch-up, concurrency, run history
- [Updates](updates.md) - registry checks, update execution, health gate, rollback
- [Releases](releases.md) - versioning and image publishing
- [Development](development.md) - local workflow and test gates
- [Decision log](decisions.md) - locked architecture and security decisions
- [Docs index](README.md) - documentation map
