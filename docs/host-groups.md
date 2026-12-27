# Host groups

## Overview

Host groups are manager-side labels for organizing Docker hosts by location or network segment, for example Homelab VMs or Servers outside home. A host belongs to at most one group, including the local manager host. Hosts with no group are shown under the derived Ungrouped fallback.

Groups are stored only in the manager's SQLite database. Workers do not receive a group field, send a new protocol message, or read group files from a host directory. Group membership is joined onto host, stack, log source, task, key, registry credential, and grant views on the manager.

When at least one named group exists, the Overview, Stacks, and Hosts pages use grouped views. With zero named groups those pages keep their original flat layouts. Group headers expose start, stop, restart, and update actions for visible stacks in the group, and tasks, API keys, registry credentials, and user grants can target groups with live membership resolution.

## Key files

| File | Purpose |
|---|---|
| `packages/shared/src/hostGroups.ts` | Group color tokens (`abyss`, `iris`, `kelp`, `glacier`, `bloom`, `ember`), default color, and color guard |
| `packages/shared/src/types.ts` | Host, stack, log source, group summary, group impact, group action, API key, registry, grant, and UI preference types |
| `packages/shared/src/tasks.ts` | Task target modes, `groupIds`, `includeUngrouped`, task detail fields |
| `apps/server/src/lib/hostGroups.ts` | Group CRUD, reorder, impact, delete cleanup, host assignment, group host lookup, group id validation |
| `apps/server/src/db/schema.ts` | Drizzle definitions for `host_group`, `task_group`, `user_grant`, group columns, and `user_preference.ui` |
| `apps/server/src/db/sql.ts` | Idempotent schema and indexes for the group tables and columns |
| `apps/server/src/db/index.ts` | Idempotent column migration for existing databases |
| `apps/server/src/lib/security.ts` | API key group expansion, user grant resolution, task owner access, visibility filters |
| `apps/server/src/lib/registries.ts` | Group expansion for registry credentials, effective host overlap checks, registry auth resync |
| `apps/server/src/lib/preferences.ts` | Per-user palette and UI preference merge and validation |
| `apps/server/src/lib/hosts.ts` | Group fields on host summaries and inventory |
| `apps/server/src/lib/stacks.ts` | Group fields on stack summaries |
| `apps/server/src/lib/logSources.ts` | Group fields on log sources |
| `apps/server/src/lib/taskConfig.ts` | Group task validation, restricted key rejection, Cetus lifecycle rules |
| `apps/server/src/lib/taskTargets.ts` | Live all, group, and selected target resolution with owner access |
| `apps/server/src/lib/tasks.ts` | Task group relation storage, visibility, preview, owner resolution |
| `apps/server/src/lib/taskRunner.ts` | Run-time target resolution with the creator's live access |
| `apps/server/src/http/app.ts` | Host group routes, host assignment, group actions, grants, key and registry group ids, preferences, logs source filtering, MCP tools |
| `apps/web/src/components/HostGroups.tsx` | Group color dot, group section header, collapse control, group action menu and stop confirmation |
| `apps/web/src/components/HostGroupsDialog.tsx` | Manage groups dialog: create, rename, recolor, reorder, delete with impact confirmation |
| `apps/web/src/components/CommandPalette.tsx` | Search or jump palette with lazy container search and Logs deep links |
| `apps/web/src/pages/Dashboard.tsx` | Grouped Fleet health and Recent stacks sections with persisted collapse |
| `apps/web/src/pages/Stacks.tsx` | Grouped and flat stack views, group filter, group search, persisted layout toggle |
| `apps/web/src/pages/Hosts.tsx` | Grouped host cards, group assignment selector, Manage groups entry |
| `apps/web/src/pages/HostDetail.tsx` | Host group badge and assignment selector |
| `apps/web/src/pages/EnrollWorker.tsx` | Optional group selector for a worker enrollment token |
| `apps/web/src/pages/Settings.tsx` | User grants editor, API key group targets, registry credential group targets |
| `apps/web/src/components/TaskEditorDialog.tsx` | Host groups target mode, group and Ungrouped picker, exclusion picker |
| `apps/web/src/pages/Tasks.tsx` | Group task summaries and run confirmation text |
| `apps/web/src/lib/api.ts`, `apps/web/src/lib/queries.ts` | Typed client calls and query invalidation for groups, grants, preferences, tasks |

## How it works

### Data model

| Store | Fields and behavior |
|---|---|
| `host_group` | `id`, unique `name`, `color`, `position`, timestamps. Names are trimmed to 1-80 characters and checked case-insensitively by the app; `host_group_name_idx` is unique. Color defaults to `glacier` and must be one of the six tokens. Position is a non-negative integer. |
| `host.group_id` | Nullable foreign key to `host_group.id` with `ON DELETE SET NULL`. One group per host, including the local manager host. Indexed by `host_group_idx`. |
| `task_group` | Ordered `task_id` and `group_id` rows with `ON DELETE CASCADE` from both parents and a unique `(task_id, group_id)` index. |
| `user_grant` | One row per restricted user with JSON `host_ids`, `stack_ids`, and `group_ids`. |
| `api_key.group_ids` | JSON array of group ids targeted by the key. |
| `registry_credential.group_ids` | JSON array of group ids targeted by the credential. |
| `user_preference.ui` | JSON object storing `stacksGrouped`, `collapsedStackGroups`, `collapsedOverviewGroups`, and `collapsedHostGroups`. Palette remains in `user_preference.palette`. |

`apps/server/src/db/index.ts` adds the new columns to existing databases with `ALTER TABLE` when missing: `host.group_id`, `task.include_ungrouped`, `task.created_by_id`, `api_key.group_ids`, `registry_credential.group_ids`, and `user_preference.ui`, plus the `host_group_idx` index.

### Group management

- Creating, renaming, recoloring, reordering, and deleting groups requires `hosts:write`, which only the admin role includes. Reading groups requires `hosts:read`; delete impact requires `hosts:write`.
- Create accepts `name`, optional `color` (default `glacier`), and optional `position` (default after the current maximum). Update accepts a partial name, color, or position. Reorder takes the complete list of group ids and requires every group exactly once.
- Delete calls `GET /api/host-groups/:id/impact` first in the UI and shows the counts for hosts, stacks, tasks, API keys, registry credentials, and user grants. Deleting a group never deletes hosts or stacks:
  - Hosts in the group get `group_id = null` and appear under Ungrouped. Their stacks stay in place.
  - `task_group` rows for the group cascade, so tasks lose that group as a target.
  - The group id is stripped from `api_key.group_ids`, `registry_credential.group_ids`, and `user_grant.group_ids`. When the deleted group was the only remaining scope on a key or user grant, the stale group id is kept so the target stays restricted to no hosts instead of becoming unrestricted; an admin must explicitly repoint or clear it.
  - Registry auth is resynced for the manager and connected workers after membership changes caused by the delete.
- Assignment uses `PATCH /api/hosts/:id` with `{ "groupId": "<id>" | null }` and `hosts:write`. The same route renames a host with `{ "name": "..." }`; both fields may be sent together and are validated before either is written. Hosts cards and the Host detail header show a group selector and rename action when the actor has `hosts:write`. Changing assignment triggers a registry credential resync; renaming does not. Audits record `host.group` and `host.rename` as applicable; see [API and MCP](api.md#host-names) for name rules.
- The Manage groups dialog on the Hosts page creates, renames, recolors, moves groups up or down, and deletes with an impact dialog.
- Worker enrollment requires a `name` and accepts an optional `groupId` on `POST /api/hosts/enroll`. The name and group id are stored with the one-time token; the group is applied when the worker connects if it still exists, otherwise the host enrolls ungrouped. The enrollment audit includes the normalized name and group id.

### Group actions

`POST /api/host-groups/:id/actions` accepts `{ "action": "start" | "stop" | "restart" | "update" }`. The `:id` path segment can be a group id or the literal `ungrouped` for hosts with no group. Unknown groups return `404 group_not_found`; unsupported actions return `400 invalid_action`.

- Scopes: start, stop, and restart require `stacks:deploy`; update requires `updates:apply`.
- The server applies the actor's access rules first. Key host/stack limits and user grants filter the candidate stacks, then each target is checked again before starting. A restricted actor only acts on visible stacks.
- Offline hosts and offline workers are skipped with `Host is offline.` or `Worker is offline.`. Stacks with a running operation are skipped with `Another operation is already running.`.
- Cetus manager and worker stacks are excluded from group actions by `stack.cetus_role`, computed from self identity and descriptor/project/directory matching with legacy `cetus-worker` name or project fallback, not solely by stack name; they are neither started nor listed as skipped.
- Lifecycle actions start one `startComposeOperation` per eligible stack. Start marks the stack deployed; stop, restart, and update use the normal operation paths.
- Update reuses the persistent update queue. Eligible stacks with an available image update are enqueued with the manual update configuration; the first entry starts immediately and the rest remain queued. The result reports started entries with an `operationId` and queued entries with a `queueId`, plus skipped entries with reasons.
- The result is `{ "started": [...], "queued": [...], "skipped": [...] }`. Each item carries stack id, stack name, host id, host name, optional operation or queue id, and optional reason.
- Group action writes audit `hostgroup.action` with metadata for the group id (or `ungrouped`), action, and started, queued, and skipped counts. For `ungrouped`, `resourceId` is null.
- In the UI the group header menu is available on Overview Fleet health, Stacks, and Hosts. Controls are disabled without the matching scope. Stop opens a second confirmation dialog warning that containers stop and stay stopped; other actions run from the menu. The toast summarizes started, queued, and skipped counts.

### Grouped views and preferences

- Stacks default to the Grouped view whenever any named group exists. Sections sort by group position, then Ungrouped. The Flat/Grouped toggle writes `stacksGrouped`; collapsed sections write `collapsedStackGroups`. The group filter lists named groups and Ungrouped, and the stack search matches group names as well as stack, display name, tags, and host.
- Overview groups Fleet health and Recent stacks by the same order and persists collapse in `collapsedOverviewGroups`. Fleet health group headers expose group actions; Recent stacks group headers are collapsible only.
- Hosts groups host cards by the same order and keeps Ungrouped last when non-empty. Collapse writes `collapsedHostGroups`.
- With zero named groups defined, all three pages render their existing flat layouts and no group filter or layout toggle is shown.
- Group color dots use fixed tokens independent of the active accent palette: `abyss` teal, `iris` violet, `kelp` green, `glacier` sky, `bloom` pink, `ember` orange. Changing the theme palette does not change group colors.
- UI preferences are stored per user in `user_preference.ui`. `GET /api/me` returns `preferences.palette` and `preferences.ui`. `PUT /api/preferences` for a signed-in user accepts `{ "palette": "<id>" | null, "ui": { ... } }` or either field alone. `ui` patches merge into the current object; `stacksGrouped` must be a boolean and each collapsed list must be a list of strings. Invalid values return `422 invalid_ui_preferences`; an unknown palette returns `422 invalid_palette`.

### Command palette container search

The Search or jump trigger opens the Command palette. When open it lazily queries `/api/logs/sources` and matches container name, names, image, service, project, stack name, host name, group name, and container id. Blank queries show no container results. Matching containers are ranked and capped at 8; each hint shows the stack or standalone label, group, host, and state. Pressing Enter on a container opens `/logs?container=<id>&host=<hostId>`. Stack search also matches group names, and stack hints include the group when assigned. Sources are filtered by the actor's key restrictions and user grants before matching.

### Task group targets

- A task can use `targetMode: "group"` with `groupIds` (one or more group ids) and `includeUngrouped` (boolean). At least one group or Ungrouped must be selected; `targets` must be empty; `excludeStackIds` is allowed.
- Group tasks resolve live on every preview and run. A host joins the target set when its current `group_id` is selected or, when `includeUngrouped` is true, when it has no group. New hosts and stacks in chosen groups join automatically; excluded stacks stay excluded by id.
- `down` is selected-only, so a group down task fails validation with `422 task_down_targets_invalid`. Group tasks cannot list individual stack targets or per-stack service overrides; update task-wide service exclusions still apply.
- Group ids are stored in ordered `task_group` rows. Deleting a group cascades its rows, so the task keeps its other groups or Ungrouped selection. The delete impact dialog counts affected tasks.
- Update group tasks include the hidden manager-role and worker-role Cetus stacks and update them through the detached self-update path. Lifecycle group tasks omit every Cetus stack and add a `<n> Cetus stack(s) excluded from group tasks.` warning; the runner checks again and skips them.
- Restricted API keys cannot create, see, or preview all-stack or group tasks; validation returns `403 target_forbidden`. Restricted users can create their own all-stack or group tasks; selected targets they choose must be inside their current allowed stacks.
- Task visibility for a restricted user includes their own tasks and selected tasks whose saved targets are all inside their allowed stacks. Other restricted users cannot see all-stack or group tasks.
- At run time, tasks resolve targets with the creator's live access from `task.created_by_id`. A restricted creator's current grants apply, so a task resolves only stacks the creator can still access. A missing creator user resolves to an empty restricted access set, so all-stack and group tasks produce no targets and selected targets are skipped. Tasks created by an API key or migration have no user id and resolve without user grants.
- Full task behavior and validation are owned by [Tasks](tasks.md).

### Access model

Group list endpoints and dashboard `hostGroups` count only hosts and stacks the actor can see and hide groups with zero visible items for restricted actors; unrestricted actors see empty groups as well.

#### API keys

- A key stores optional `hostIds`, `stackIds`, and `groupIds`. On each request `groupIds` expands live to the hosts currently in those groups.
- The host allow set is the union of explicit `hostIds` and group-expanded hosts. If that set is non-empty, host access is restricted to it. `stackIds` remains a separate restriction, so when both dimensions are present a target must satisfy both (AND). Hosts joining or leaving a group take effect immediately without editing the key.
- `POST /api/keys` accepts `groupIds` and validates them with `422 group_unknown`. `GET /api/keys` returns each key's `groupIds` array. Key creation audit metadata includes `groupIds`.

#### Registry credentials

- A credential stores optional `hostIds` and `groupIds`. Effective hosts are the union of explicit hosts and hosts currently in the selected groups; responses include the raw ids, group metadata with colors, and the current effective host list.
- At least one host or group is required (`422 registry_hosts_required`). Enabled credentials for the same registry cannot share an effective host; creating or enabling an overlapping credential returns `422 registry_host_conflict`.
- Saving or deleting a credential, moving a host between groups, and deleting a group resync registry auth: the manager's Docker config is rewritten, connected workers receive a fresh `registry.auth` message, and the remote digest cache is cleared. Offline workers receive the current config when they reconnect.

#### User grants

- Admins store optional `hostIds`, `stackIds`, and `groupIds` per user in `user_grant` through `PUT /api/users/:id/grants`. The route requires `grants:write`, which is present only in the admin role. `GET /api/users` includes each user's `grants` summary with `restricted` true when any list is non-empty.
- No grant row or three empty lists in the UI means full fleet access.
- Any grant present restricts the user to the union allow-list: allowed hosts are explicit hosts plus hosts currently in granted groups; allowed stacks are explicit stacks plus every stack on an allowed host. This is a union, not an intersection. Admin accounts bypass stored grants in the manager.
- Grant changes apply live to host and stack lists, host and stack detail and actions, group actions, log sources and streams, dashboard data, audit visibility, operations, the update queue, tasks, task visibility, and run resolution. Restricted users cannot manage instance backups or registry credentials.
- Invalid input returns `422 grant_host_invalid`, `422 grant_stack_invalid`, `422 grant_host_unknown`, `422 grant_stack_unknown`, or `422 group_unknown`. Saving writes audit `user.grants`.

#### Audit coverage

- Group changes write `hostgroup.create`, `hostgroup.update`, `hostgroup.reorder`, `hostgroup.delete` (with impact counts), and `hostgroup.action` (with counts).
- Host assignment writes `host.group`, host rename writes `host.rename` only when the name changes, and enrollment writes `host.enroll` with the normalized name and group id when one is chosen.
- Key creation includes `groupIds` in `key.create`; registry credential writes include `groupIds` in `registry.create`, `registry.update`, and `registry.delete`; grant changes write `user.grants`.

### API and MCP

Route conventions, authentication, and error envelopes are owned by [API and MCP](api.md). Host-group-specific REST routes:

| Method | Path | Scope | Behavior |
|---|---|---|---|
| `GET` | `/api/host-groups` | `hosts:read` | List groups ordered by position then name, with visible host and stack counts |
| `POST` | `/api/host-groups` | `hosts:write` | Create a group |
| `PATCH` | `/api/host-groups/:id` | `hosts:write` | Rename, recolor, or reposition a group |
| `PUT` | `/api/host-groups/order` | `hosts:write` | Reorder all groups |
| `GET` | `/api/host-groups/:id/impact` | `hosts:write` | Count affected hosts, stacks, tasks, keys, registries, and users |
| `DELETE` | `/api/host-groups/:id` | `hosts:write` | Delete a group and strip references |
| `POST` | `/api/host-groups/:id/actions` | `stacks:deploy`, or `updates:apply` for update | Run start, stop, restart, or update on a group or `ungrouped` |
| `PATCH` | `/api/hosts/:id` | `hosts:write` | Rename a host and/or assign or clear `groupId`; at least one field is required |
| `POST` | `/api/hosts/enroll` | `hosts:enroll` | Required `name` and optional `groupId` on the enrollment token |

Existing routes that accept or return group data: `PUT /api/users/:id/grants`, `GET /api/users`, `POST /api/keys`, `GET /api/keys`, `POST` and `PATCH /api/registries`, `GET /api/me`, `PUT /api/preferences`, `GET /api/logs/sources`, and the task routes. Request and response shapes are in [API and MCP](api.md) and [Settings](settings.md).

MCP host group tools:

| Tool | Scope | Behavior |
|---|---|---|
| `list_host_groups` | `hosts:read` | List groups with counts visible to the actor |
| `create_host_group` | `mcp:write`, `hosts:write` | Create a group |
| `update_host_group` | `mcp:write`, `hosts:write` | Update name, color, or position |
| `delete_host_group` | `mcp:write`, `hosts:write` | Delete a group and return its impact |
| `assign_host_group` | `mcp:write`, `hosts:write` | Assign a host to a group or pass `null` to ungroup |
| `run_host_group_action` | `mcp:write`, `stacks:deploy`; `updates:apply` for update | Run start, stop, restart, or update on a group id or `ungrouped` |

Both REST and MCP group mutations write their specific `hostgroup.*` or `host.group` audit entry, in addition to the generic `mcp.tool` audit for MCP calls. Host rename uses the `rename_host` MCP tool and writes `host.rename` only when the name changes; see [API and MCP](api.md#host-names).

## Gotchas & invariants

- Groups are manager-side metadata only. There is no worker protocol message or host file change; worker snapshots do not carry group ids, and the manager joins group fields from SQLite.
- One group per host, including the local manager host. Ungrouped is a derived fallback, not a stored group. The literal `ungrouped` is accepted only as an action target and is never stored in tasks, keys, credentials, or grants.
- Moving a host between groups, deleting a group, or editing a registry credential resyncs registry auth. API key group targets and user grants resolve live on each request.
- Deleting a group strips references from keys, registry credentials, and grants, cascades `task_group` rows, and sets hosts to ungrouped. A key or user grant whose only scope was the deleted group keeps the stale group id and resolves to no accessible hosts so deletion never widens access. It never deletes hosts or stacks.
- Worker-role Cetus stacks are hidden from grouped stack views, and both manager-role and worker-role Cetus stacks are excluded from group actions. Identity comes from `stack.cetus_role`, host self identity, and descriptor/project/directory matching, with legacy `cetus-worker` name or project fallback. Update tasks may target them through self-update; lifecycle tasks exclude them at save, preview, and run time.
- Down tasks remain selected-stack only; group and all-stack modes are rejected.
- Restricted task owner semantics: a restricted user's task resolves with the creator's current grants, a missing creator resolves no targets, and tasks created by API keys or migration have no user owner. Restricted keys cannot create or see all-stack or group tasks.
- API key host targets are a union of explicit hosts and group hosts while `stackIds` is an additional AND restriction. User grants are a union allow-list and restrict only when at least one grant exists; admins bypass grants.
- Collapse and layout preferences live in `user_preference.ui` and are per user. Group color tokens are fixed and independent of the selected theme palette.
- With zero named groups all fleet views remain flat. Group actions on the server exclude Cetus stacks; stop confirmation is a UI safeguard only.
- Command palette container results are access-filtered and open the Logs deep link `/logs?container=<id>&host=<hostId>`.

## Related docs

- [Architecture](architecture.md) - data ownership, scopes, request flow, frontend routes
- [API and MCP](api.md) - REST routes, MCP tools, error codes, task shapes
- [Tasks](tasks.md) - group target mode, owner access, Cetus rules
- [Settings](settings.md) - users and grants, API keys, registry credentials, preferences
- [Worker mode](worker.md) - enrollment, worker protocol, registry auth
- [Fleet logs](logs.md) - log sources, deep links, command palette
- [Decision log](decisions.md) - locked organization and access decisions
- [Docs index](README.md) - documentation map
