# Tasks - unified schedules, targets, and run history

## Overview

Tasks is the only schedule model for stack actions and image updates in Cetus. One task owns one action, its target stacks or host groups, its schedule, an IANA timezone, and, for update tasks, the update options. The supported actions are update, start, stop, restart, and down. Update tasks replace the former fleet default and stack-level update schedules. Legacy `settings.autoUpdate` rows and `cetus.json` `autoUpdate` blocks stay in storage but are not read after the one-time migration.

Task runs execute on the manager and dispatch the same operation paths used by manual stack actions. Update targets go through the health-gated update runner; lifecycle targets go through Compose. Workers receive the existing `auto-update` and `command` messages, so Tasks adds no worker protocol. Host group targets resolve live from manager-side host group membership. See [Host groups](host-groups.md) for the group model and access rules.

## Key files

| File | Purpose |
|---|---|
| `packages/shared/src/tasks.ts` | Shared action, schedule, target, run, migration, and update-option types plus the default update options |
| `apps/server/src/lib/hostGroups.ts` | Group validation and host group membership used by task resolution |
| `apps/server/src/lib/tasks.ts` | Task CRUD, group relation storage, visibility, owner resolution, preview, manual run, run history, dashboard and stack task lists, audit writes |
| `apps/server/src/lib/taskConfig.ts` | Input validation and normalization, timezone checks, update-option bounds, group task rules, Cetus lifecycle target rejection |
| `apps/server/src/lib/taskTargets.ts` | Live target resolution for all-stack, group, and selected tasks, availability reasons, warnings, Cetus role filtering |
| `apps/server/src/lib/cetusWorker.ts` | Shared Cetus stack identity and role classification used by task filtering |
| `apps/server/src/lib/taskSchedule.ts` | Next-run and preview-run computation for once, interval, and cron schedules |
| `apps/server/src/lib/taskScheduler.ts` | 15-second due-task tick, boot catch-up, missed-run records, next-run refresh |
| `apps/server/src/lib/taskRunner.ts` | Run and target row creation, owner access resolution, Cetus lifecycle recheck, operation dispatch, concurrency slots, status aggregation, recovery |
| `apps/server/src/lib/taskMigration.ts` | Legacy schedule conversion, `tasks.migratedAt` marker, stored migration report |
| `apps/server/src/db/sql.ts` | Idempotent `task`, `task_group`, `task_target`, `task_run`, and `task_run_target` tables and indexes |
| `apps/server/src/db/schema.ts` | Drizzle definitions for the task tables |
| `apps/server/src/http/app.ts` | `/api/tasks` routes, stack detail `scheduledTasks`, dashboard `scheduledTasks`, boot migration and scheduler start |
| `apps/server/src/lib/scheduler.ts` | Update-check sweep, backup and retention scheduler; prunes task runs |
| `apps/server/src/lib/operations.ts` | Compose and update operations used by task targets, including manager and worker self-update |
| `apps/server/src/worker.ts` | Existing update and lifecycle command handlers; no task-specific message type |
| `packages/shared/src/scopes.ts` | `tasks:read` and `tasks:write`, viewer and operator role mappings |
| `apps/web/src/pages/Tasks.tsx` | Task list, group target summaries, create and edit entry points, run now, enable, delete, migration report, history |
| `apps/web/src/components/TaskEditorDialog.tsx` | Action, target mode (all, host groups, selected stacks), schedule, update-option, and down acknowledgement editor |
| `apps/web/src/components/TaskRunHistoryDialog.tsx` | Run and per-target history, status, and operation links |
| `apps/web/src/lib/taskSchedule.ts` | UI schedule presets, timezone conversion, and cron helpers |
| `apps/web/src/pages/Dashboard.tsx` | Dashboard tasks summary and link to the Tasks page |
| `apps/web/src/pages/StackDetail.tsx` | Scheduled tasks for one stack and create or edit entry points |

## How it works

### Model and storage

| Table | Owns |
|---|---|
| `task` | Name, description, action, enabled flag, target mode, stack exclusions, `include_ungrouped`, schedule fields, update options, next and last run, last status, completion time, creator name and `created_by_id` |
| `task_group` | Ordered host group ids for a group task with unique `(task_id, group_id)` and cascades from both task and group |
| `task_target` | Selected stack ids with optional service include and exclude lists, ordered by position, plus a stack name snapshot |
| `task_run` | One execution attempt with trigger, status, scheduled time, start and finish, actor, summary, error, and a task name snapshot |
| `task_run_target` | One resolved stack in a run, its host and service snapshot, target status, error, timestamps, and optional operation id |

A selected task stores exact stack rows. An all-stack task stores no target rows and resolves the stack index at run time. A group task stores `task_group` rows plus `include_ungrouped` and resolves host group membership at run time. Deleting a task cascades to its target and group rows, runs, and run targets. Deleting a host group cascades its `task_group` rows, so saved tasks lose that group target. Operation rows are separate and remain available under Activity.

### Actions

| Action | Execution | Rules |
|---|---|---|
| `update` | `startAutoUpdateOperation` with the task update options | Pulls changed images, recreates services, runs the health gate, and can roll back |
| `start` | `docker compose up -d` with optional service names | Marks the stack deployed on success |
| `stop` | `docker compose stop` with optional service names | Stops containers and keeps them |
| `restart` | `docker compose restart` with optional service names | Restarts containers without pulling |
| `down` | `docker compose down --remove-orphans` | Stops and removes project containers and networks. Keeps volumes and stack files. Selected stacks only, no service selection, Cetus lifecycle stacks excluded |

Down requires explicit confirmation. Create and update require `acknowledged: true` for a down task; a missing acknowledgement returns `422 task_down_unacknowledged`. `POST /api/tasks/:id/run` requires `confirm: true`; without it the API returns `confirm_required`. Scheduled down tasks carry the acknowledgement stored at save time.

Actions are fixed Compose operations. Tasks do not run shell commands, chain actions, or accept arbitrary Compose arguments.

### Targets

| Mode | Behavior |
|---|---|
| `all` | Resolves every visible indexed stack at run time, minus `excludeStackIds`. New stacks are included without editing the task |
| `group` | Resolves stacks on hosts whose current `group_id` is in `groupIds`, plus hosts with no group when `includeUngrouped` is true, minus `excludeStackIds`. New hosts and stacks join automatically |
| `selected` | Resolves the exact saved stacks. A missing stack is reported in preview and skipped at run time |

- Group mode requires at least one group id or `includeUngrouped: true`; `targets` must be empty and `excludeStackIds` is allowed. Group ids are validated and stored in `task_group`; an unknown group returns `422 group_target_unknown`. All and selected modes reject group selections. Group mode does not store per-stack service overrides; update task-wide `excludeServices` still applies.
- Down is selected-stack only. All and group modes fail validation for a down task with `422 task_down_targets_invalid`.
- All-stack and group update tasks include the Cetus manager stack and indexed worker-role stacks as update targets. The manager stack updates through the detached self-update helper. A worker-role stack updates through the worker self-update path when the worker supports it, even when its directory or project is not named `cetus-worker`.
- Lifecycle tasks exclude manager-role and worker-role Cetus stacks from `all` and `group` modes, reject them in `selected` mode with `task_cetus_target_forbidden`, and skip them again in the runner. Group lifecycle preview adds a `<n> Cetus stack(s) excluded from group tasks.` warning when a Cetus stack was omitted. `stack.cetus_role` identifies those stacks without relying on directory or project names.
- A selected target can carry `services` and `excludeServices`. Update runs merge the target exclude list with the task-wide exclude list and narrow the pull to changed services. Start, stop, and restart pass the target include list to Compose and resolve excludes against the stack's current services at run time; a rule set that matches no service skips the target. Down rejects service lists.
- A worker target is unavailable when the worker is offline. Preview shows the reason; the run creates the target row as skipped with `Worker is offline.`
- A stack that is no longer indexed is unavailable with `Stack is no longer indexed.` and is skipped. Its saved target keeps the stack name snapshot, so preview and history still identify it.
- A stack with another running operation is skipped with `Another operation is already running for this stack.`
- A host- or stack-restricted API key cannot see, create, or preview all-stack or group tasks, and can see a selected task only when every target is within its restrictions. Restricted users can use all and group modes; their selected targets must be inside their allowed stacks.
- A restricted user sees their own tasks and selected tasks whose saved targets are all inside their allowed stacks. Admin and unrestricted accounts see all tasks.
- Scheduled and manual runs resolve targets with the task creator's live access from `created_by_id`: explicit grants, group membership, and stacks on allowed hosts. A missing creator user resolves to an empty restricted access set, so all and group tasks resolve no targets and selected targets are skipped. Tasks created by an API key or migration have no user id and resolve without user grants.
- Preview warnings name unavailable targets, an empty resolution, disabled tasks, and Cetus stacks omitted from all-stack or group lifecycle tasks.

### Schedules

| Kind | Stored fields | Next run |
|---|---|---|
| `once` | `onceAt` as an ISO instant | The stored time. It runs once when due, or on the next boot if it was missed while the manager was offline |
| `interval` | `intervalMinutes`, 1 to 43200 (30 days) | The previous run finish time plus the interval |
| `cron` | Five-field `cron` and IANA `timezone` | The next matching minute in the task timezone, searched calendar-aware across at least eight years |

The editor offers Once, Every, Daily, Weekly, Monthly, and Custom cron. Daily, weekly, and monthly are editor presets that compile to five-field cron expressions. The stored schedule is always `once`, `interval`, or `cron`.

Cron matching reads the wall-clock fields in the task timezone for each candidate minute, so daylight-saving transitions are applied when the next run is computed. Monthly days 29-31 and yearly expressions are found beyond a short month. `onceAt` is an instant; the editor converts the chosen wall time in the task timezone before saving, preserves an existing instant when the wall time and zone are unchanged, and rejects a wall time that does not exist because of a daylight-saving jump.

A completed once task is disabled with `completedAt` set and `nextRunAt` empty. Re-enabling it with its old past time returns `409 task_once_at_required`. Set a new future time first, or send the new time together with `enabled: true`. The Reschedule action seeds the editor enabled so saving a future time runs the task again.

`POST /api/tasks/preview` returns up to three upcoming runs without saving the task.

### Catch-up and missed runs

On boot the task scheduler runs in this order:

1. Reconcile interrupted runs against their operation rows.
2. Catch up missed tasks.
3. Fill in missing next-run times for enabled tasks.
4. Start the 15-second tick.

- An enabled once task whose `onceAt` has passed and whose `completedAt` is empty starts once on the next boot. The run keeps the original `scheduledFor` time.
- A recurring task that is overdue by more than 90 seconds records a `missed` run with `Missed while the manager was offline.` and computes the next occurrence. It does not replay the missed tick.
- A task that is due within the 90-second grace can still be started by the next tick.
- The scheduler refuses a duplicate start when the task already has a running run, and it guards against a second start within 60 seconds of the previous run.
- On recovery, a target whose operation finished while the manager was restarting takes the operation status. Targets that are still queued or running with no terminal operation are marked interrupted. The run then aggregates to `interrupted`.

### Run execution

```text
due task or manual run
  -> create task_run status running
  -> resolve targets live
  -> create task_run_target rows, skipped when unavailable
  -> update:     one auto-update operation per stack, concurrent slots
     lifecycle:  one compose operation per stack, one at a time
  -> wait for each operation, then write target status and operation id
  -> aggregate run status, recompute next run, update task last status
```

- An update target checks the cooldown for its host and image registries first. During a cooldown it is skipped with the cooldown expiry in the error; targets on other hosts or registries continue.
- With `onlyWhenUpdateAvailable` enabled, a target with no changed services is skipped. When changed services exist, the target narrows to those services.
- Update labels are honored only on scheduled runs. A manual task run ignores the label opt-out, matching the deliberate manual update paths.
- Update operations time out after 60 minutes. Lifecycle operations time out after 15 minutes. A timeout marks the target `interrupted`.
- The run status is `failed` when at least one target failed and no target succeeded, `partial` when successes mix with failures or skips, `interrupted` when interruptions exist without failures, `success` when every terminal target succeeded, and `skipped` when every target was skipped. A missed recurring tick is stored as a `missed` run without target rows. Target rows use `queued`, `running`, `success`, `failed`, `skipped`, or `interrupted`.
- Each target row keeps its `operationId`, so the run history can open the owning operation and its output.
- A successful update target marks its applied services in the update-check cache. A self-update target owned by a task follows the same rule and does not mark excluded services.
- A manual run also updates `lastRunAt`, `lastStatus`, and the next run time. For an interval task, the next run is measured from the manual run's finish.
- Task create, update, enable, delete, and manual run write audit rows. Scheduled runs are recorded as task runs and operations.

### Concurrency and retention

- `CETUS_TASK_CONCURRENCY` limits concurrent update targets. The default is 2 and the value is clamped to 1-8. The limit is manager-wide across task runs.
- Lifecycle targets run one at a time inside a run. A stack with another running operation is skipped instead of overlapping.
- Each target stack gets one operation per run. The manager rechecks stack existence, worker status, Cetus lifecycle status, service rules, and running operations before starting it.
- The daily retention job deletes task runs older than 30 days. It also keeps only the newest 200 runs per task.
- Deleting a run cascades to its target rows. Operation rows and output are owned by the operation table and are not deleted by task retention; the daily retention job prunes finished operations after `CETUS_OPERATION_RETENTION_DAYS` (default 30) and deletes their log files.

### Scopes and API

`tasks:read` lists tasks, previews drafts, reads task detail, and reads run history. `tasks:write` creates, replaces, enables, disables, deletes, and manually runs tasks. Viewers get `tasks:read`; operators get `tasks:read` and `tasks:write`. The UI must hide or disable every write action without `tasks:write`.

| Method | Path | Scope | Behavior |
|---|---|---|---|
| `GET` | `/api/tasks` | `tasks:read` | Task summaries plus the migration report |
| `POST` | `/api/tasks/preview` | `tasks:read` | Resolve an unsaved draft and return up to three next runs |
| `GET` | `/api/tasks/:id` | `tasks:read` | Task detail with saved targets, resolved targets, and warnings |
| `POST` | `/api/tasks` | `tasks:write` | Create a task |
| `PATCH` | `/api/tasks/:id` | `tasks:write` | Replace the full task definition |
| `POST` | `/api/tasks/:id/enabled` | `tasks:write` | Set `enabled` |
| `DELETE` | `/api/tasks/:id` | `tasks:write` | Delete the task and its run history |
| `POST` | `/api/tasks/:id/run` | `tasks:write` | Start a manual run; down needs `confirm: true` |
| `GET` | `/api/tasks/:id/runs` | `tasks:read` | Run history, default limit 20, maximum 100 |

Errors use the standard API envelope. `404 task_not_found` covers a missing task or one outside the actor's visibility. `403 target_forbidden` covers restricted keys creating or previewing all-stack or group tasks, and selected targets outside a key or restricted user's access. `409 task_running` blocks editing, deleting, or manually running a task while it is active. `409 task_conflict` blocks a stale `expectedUpdatedAt`. `409 task_once_at_required` blocks re-enabling a completed once task with a past time. `422 confirm_required` blocks a manual down run without confirmation. `422 task_down_unacknowledged` blocks a down save without acknowledgement, `422 task_once_at_invalid` blocks an enabled once task whose time has passed, `422 task_target_mode_invalid` rejects an unknown target mode, `422 task_targets_invalid` rejects invalid target shapes such as group mode with individual targets or no group selection, `422 task_down_targets_invalid` rejects non-selected down tasks, and `422 group_target_unknown` rejects a deleted or unknown group target. Other `422` codes name the invalid field, such as `task_cron_invalid`, `task_timezone_invalid`, `task_services_invalid`, or `task_grace_invalid`.

Full request and response shapes are in [API and MCP](api.md#tasks). There are no task MCP tools in v1.

### Migration

`migrateAutoUpdateSchedules()` runs once in `createApp()` after stack sync and before the HTTP listener starts. It reads the legacy `settings.autoUpdate` row and each stack's `cetus.json` `autoUpdate` block, then writes tasks and a report in one transaction.

- A legacy fleet schedule that is enabled becomes one all-stack update task named `Fleet auto-update`. Stacks with any legacy override are added to `excludeStackIds`, including stacks whose override was disabled. The legacy global service allowlist is not migrated and is reported as skipped. Global service exclusions move into the task update options.
- An enabled legacy stack override becomes a selected update task named `Auto-update <display name>`. Its service allowlist and exclusions move to the target. Health check, rollback, and grace move to the task update options.
- Imported tasks are enabled with `createdBy: migration` and a computed `nextRunAt`.
- Missing legacy values fall back to `0 4 * * *` and the server timezone. Invalid cron or timezone entries are skipped and named in the report.
- `tasks.migratedAt` is the marker. `tasks.migrationReport` stores `imported`, `skipped`, and `at`. A marker prevents a second import, including when no legacy schedule existed.
- The Tasks page shows the report and lets the operator review or dismiss it. A report with skipped entries is shown even when nothing was imported. The report is returned by `GET /api/tasks` only for actors without host or stack restrictions.
- After migration, `settings.autoUpdate` and `cetus.json` `autoUpdate` remain where they are but are ignored. New and edited schedules exist only as tasks.

### UI surfaces

- `/tasks` is the task workspace. It lists tasks, shows next run and last status, creates from actions or recipes, edits targets and schedules, previews targets, runs now, toggles enabled, deletes, and opens run history. All-stack summaries show `All stacks (<count>)` with an exclusion count; group summaries show `Host groups (<count>)` with an exclusion count, and target previews list resolved stacks with a `from host groups` suffix.
- The task editor offers All stacks, Host groups, and Selected stacks target modes (Host groups and All stacks disabled for down). Group mode lists host groups as checkboxes, an Ungrouped checkbox, and a stack exclusion search; the live preview and summary show the resolved targets and group count, and the run confirmation uses the same resolved target names.
- The Dashboard shows the next enabled update task and links to `/tasks`.
- The stack page lists tasks that resolve to that stack and offers a create entry point.
- Settings has no schedule fields. Access and API key forms expose the Tasks scopes, and user grants can scope operators and viewers to hosts, groups, and stacks. See [Settings](settings.md#users-and-access).

### Cetus lifecycle exclusion

The manager stack and a worker Cetus stack must not receive lifecycle actions. Stopping or removing the manager from inside its own operation would end the process running the task. Update is different: the update runner detects the manager self identity or manager-role stack and starts the detached self-update helper, and a worker-role stack uses the worker self-update path.

All-stack and group lifecycle tasks omit Cetus stacks and add a warning. Selected lifecycle targets are rejected at save time. The runner checks again so a task saved before the Cetus stack was detected cannot lifecycle-manage it later. The manager project comes from Docker self-inspection, the manager-role stack identity, or `CETUS_SELF_PROJECT`; production fails closed for local lifecycle targets when none identifies the manager. Worker-role stacks are classified from the host self descriptor with legacy fallbacks; see [Worker mode](worker.md).

## Gotchas & invariants

- Tasks is the only schedule model for stack actions and image updates. The former fleet schedule, per-stack overrides, dashboard schedule dialog, and stack auto-update dialog are gone. Editing `settings.autoUpdate` or `cetus.json` `autoUpdate` after migration changes nothing.
- `all`, `group`, and `selected` targets resolve at run time, not at save time. A new stack joins an all-stack task automatically, and a group task follows host group membership including hosts and stacks added later. Excluded stacks stay excluded by id until the task is edited.
- All-stack and group update tasks intentionally include manager-role and worker-role Cetus stacks (`stack.cetus_role`). Do not add a blanket Cetus filter to update target resolution; lifecycle-only exclusion is the rule. Group actions are different and exclude Cetus stacks entirely by role and self identity.
- Down is selected-stack only. It keeps volumes and stack files, but removes containers and project networks. It cannot target individual services, host groups, or Cetus lifecycle stacks.
- Deleting a host group cascades its `task_group` rows. The task stays and keeps any remaining groups or Ungrouped selection; it does not fail or delete.
- Restricted API keys cannot create, preview, or see all-stack or group tasks. Restricted users can own all or group tasks; runs resolve with the creator's live grants, and a missing creator resolves no targets. Tasks created by an API key or migration have no user owner and resolve without user grants.
- A completed once task cannot be re-enabled with its past time. Set a future time first; otherwise the API returns `task_once_at_required`.
- A once task completes after any run that is not interrupted, including a run where every target was skipped. An interrupted once task keeps its next run so it can retry.
- Deleting a task deletes its run history. Export or inspect an operation before deleting the task when the history matters.
- A manual run recomputes the schedule. For an interval task, a manual run resets the interval from its finish time.
- A save that does not change the schedule or enable state preserves an existing `nextRunAt`. Renaming a task does not move a due cron run; schedule edits and re-enables recompute it.
- A worker that is offline at preview or run time becomes a skipped target. The task run continues with the remaining targets instead of failing as a whole.
- A stack row removed by a full sync no longer deletes the saved target. The target keeps its stack name snapshot, is reported as missing in preview and history, and is skipped at run time. Re-add the stack or choose a replacement when editing.
- Update tasks still respect the per-host, per-registry pull cooldown (`CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES`, default 2) and the task concurrency limit. See [Updates](updates.md) for the execution path.
- Task create and patch take a full task document. A patch does not merge individual fields.
- There are no task MCP tools in v1, and tasks cannot run shell commands or chain actions.

## Related docs

- [Architecture](architecture.md) - task tables, scheduler boot order, routes, frontend surfaces
- [Host groups](host-groups.md) - host groups, group views, group actions, and group access rules
- [API and MCP](api.md#tasks) - task request and response shapes, scopes, error codes
- [Updates](updates.md) - registry checks, update execution, health gate, rollback, manual queue
- [Settings and configuration](settings.md) - bootstrap environment, registry credentials, grants, legacy setting note
- [Worker mode](worker.md) - task operations on workers, offline targets, outbound execution
- [Decision log](decisions.md) - locked scheduling and safety decisions
- [Docs index](README.md) - documentation map
