# API and MCP

## Overview

Cetus exposes one scoped API to the browser, scripts, and AI clients. The REST routes live under `/api`, the OpenAPI document is generated from the route schemas, and MCP runs at `/mcp` over the same API keys and permission checks. Remote capabilities that the worker protocol does not implement return `501` instead of silently targeting the manager.

## Key files

| File | Purpose |
|---|---|
| `apps/server/src/http/app.ts` | REST routes, MCP tools, request validation, audit calls |
| `apps/server/src/lib/hostGroups.ts` | Host group CRUD, impact, delete cleanup, host assignment, group id validation |
| `apps/server/src/lib/tasks.ts` | Task CRUD, group targets, visibility, preview, manual run, and run history used by `/api/tasks` |
| `apps/server/src/lib/taskConfig.ts` | Task validation including group target rules |
| `apps/server/src/lib/taskTargets.ts` | Live all, group, and selected target resolution |
| `packages/shared/src/tasks.ts` | Task input, detail, preview, run, and migration response types |
| `packages/shared/src/hostGroups.ts` | Group color tokens and default color |
| `apps/server/src/lib/apiDocs.ts` | API reference shell and client asset |
| `apps/server/src/lib/apiDocsClient.js` | Self-contained OpenAPI explorer |
| `apps/server/src/lib/security.ts` | Actor resolution, API key verification and group expansion, user grants, task owner access, scope checks, audit writes |
| `apps/server/src/lib/registries.ts` | Registry credential group expansion and effective host validation |
| `apps/server/src/lib/preferences.ts` | User palette and UI preference validation |
| `packages/shared/src/scopes.ts` | Scope list and role mappings |
| `packages/shared/src/types.ts` | Shared request and response types |
| `apps/web/src/lib/api.ts` | Typed browser client |

## How it works

### Authentication

Browser requests use the better-auth session cookie. Scripts and MCP clients send an API key:

```http
Authorization: Bearer cetus_<prefix>.<secret>
```

Cetus stores only a SHA-256 hash of the secret and shows the full key once. Keys carry explicit scopes and optional host, group, and stack targets. A key restricted to one target is filtered in list results and denied on actions outside it. `groupIds` expands live to the hosts currently in those groups and unions with explicit `hostIds`; `stackIds` remains a separate AND restriction.

Signed-in accounts can also carry per-user grants stored in `user_grant`. No grants means full fleet access. Any granted host, group, or stack restricts the user to the union allow-list: explicit hosts plus hosts currently in granted groups, and explicit stacks plus every stack on an allowed host. Admin accounts bypass grants. Grants apply to host and stack lists, actions, group actions, log sources and streams, dashboard data, audit visibility, operations, update queue, and tasks. Task runs resolve with the creator's live grants and a missing creator resolves no targets. Changing grants requires `grants:write`, which only the admin role includes. See [Host groups](host-groups.md) for the full model.

Public routes are limited to `/api/health`, `/api/auth-config`, `/api/auth/*`, and the invite validation and acceptance routes.

### OpenAPI and the explorer

The OpenAPI document is generated from the Elysia route schemas at runtime:

| Path | Behavior |
|---|---|
| `/api/openapi.json` | OpenAPI 3.1 document with paths, path parameters, and request body schemas |
| `/api/docs` | API reference with endpoint search, schema detail, and a request runner |
| `/api/docs/client.js` | Explorer client, served locally so the CSP can stay `script-src 'self'` |

The explorer accepts a bearer key in the top bar or uses the current browser session. It sends same-origin requests with cookies. The request runner is a convenience, not a sandbox; the route still applies the same scope and target checks.

Response schemas are not declared on most routes, so the OpenAPI document focuses on paths, parameters, and request bodies. Add an Elysia response schema when a response contract needs to be public.

### MCP

MCP uses Streamable HTTP at `POST /mcp` with JSON-RPC 2.0. Supported methods are `initialize`, `tools/list`, `tools/call`, `ping`, and the standard initialized and cancelled notifications.

An MCP key needs `mcp:read` or `mcp:write` plus the resource scope for each tool. Write tools also need `mcp:write`. Destructive tools require `confirm: true` and the exact target name.

| Tool | Scope | Behavior |
|---|---|---|
| `list_hosts`, `get_host`, `get_host_inventory` | `hosts:read` | Host summaries, Docker info, and inventory |
| `list_containers`, `get_container_logs` | `containers:read`, `logs:read` | Inventory and recent container logs |
| `list_stacks`, `get_stack`, `get_stack_compose`, `list_services`, `get_stack_logs` | `stacks:read`, `logs:read` | Stack detail, compose, services, and logs |
| `get_updates`, `check_updates` | `updates:read` | Cached and live registry checks |
| `get_activity`, `list_operations` | `audit:read`, `stacks:read` | Audit and operation history |
| `create_stack`, `edit_stack_compose` | `mcp:write`, `stacks:write` | Local or worker stack files |
| `delete_stack` | `mcp:write`, `stacks:delete` | Stack to trash after confirmation |
| `deploy_stack`, `stack_lifecycle`, `service_action` | `mcp:write`, `stacks:deploy` | Compose operations |
| `stack_exec` | `mcp:write`, `containers:exec` | Non-interactive command in a local or worker service container |
| `container_action` | `mcp:write`, `containers:write` | Start, stop, restart, pause, unpause, or remove a managed Compose container |
| `apply_update` | `mcp:write`, `updates:apply` | Health-gated image update for one stack |
| `apply_all_updates` | `mcp:write`, `updates:apply` | Queue every visible stack with an available image update |
| `list_host_groups` | `hosts:read` | Host groups with host and stack counts visible to the actor |
| `create_host_group`, `update_host_group`, `delete_host_group`, `assign_host_group` | `mcp:write`, `hosts:write` | Group create, update, delete, and host assignment or unassignment |
| `rename_host` | `mcp:write`, `hosts:write` | Rename a host and return its host summary |
| `run_host_group_action` | `mcp:write`, `stacks:deploy`; `updates:apply` when action is `update` | Start, stop, restart, or update visible stacks in a group or `ungrouped` |

MCP and REST mutations write an audit entry with the actor, target, action, and a short command or argument summary. Host group tools additionally write their `hostgroup.*` or `host.group` entries. Host rename writes `host.rename` only when the name changes. Local and worker stacks support compose, env, and metadata edits, delete to trash, lifecycle actions, managed container actions, and non-interactive stack exec. `POST /api/stacks/:id/exec` and MCP `stack_exec` run on the worker for a worker stack and return the same `{ "stdout": "...", "stderr": "...", "exitCode": 0 }` shape as a local stack without silently targeting the manager. Remote snapshot restore and remote interactive terminals are not implemented; the API returns `501` and the UI disables those controls. Standalone containers without a Compose project are read-only.

### Host names

Worker enrollment requires `name` on `POST /api/hosts/enroll`; the name is trimmed, stored on the one-time token, and applied when the host connects. The host display name is manager-owned after enrollment. Rename any host, including the local manager, with `PATCH /api/hosts/:id` and `{ "name": "..." }` or the `rename_host` MCP tool.

- Request bodies are schema-validated before handlers run. `POST /api/hosts/enroll` requires a string `name` and accepts optional `groupId`; `PATCH /api/hosts/:id` accepts optional `name` and optional `groupId`, where `groupId` is a string or `null` on both routes. Missing required fields, non-string names, and `groupId` values that are not a string or `null` (including arrays such as `[]`) return `422 validation_error`; non-string values are not coerced.
- String host names trim surrounding whitespace. A string name that is empty or whitespace-only after trimming, longer than 80 characters, or contains control characters or newlines returns `422 host_name_invalid`.
- Duplicate display names are allowed; the host id is identity. `slug` is immutable after enrollment and defaults to `core` for the local host.
- `PATCH /api/hosts/:id` accepts `name` and `groupId` together or separately and validates both fields before writing either one. An empty object `{}` with neither field returns `422 host_update_invalid`.
- Renames write `host.rename` with the previous and next name only when the name changes. Group updates keep their `host.group` audit behavior.
- The enrollment form guides input with letters, numbers, dots, dashes, and underscores up to 80 characters. The rename dialog and API accept any trimmed 1-80 character name without control characters or newlines. Generated worker snippets omit `CETUS_WORKER_NAME`; that env variable is only an optional legacy fallback for `hello.name`.

### Host groups

Host group routes require `hosts:read` or `hosts:write`, and group actions require `stacks:deploy` or `updates:apply`. Group CRUD is admin-only through `hosts:write` in the role map. The data model, impact behavior, grouped views, and access resolution are owned by [Host groups](host-groups.md).

| Method | Path | Scope | Behavior |
|---|---|---|---|
| `GET` | `/api/host-groups` | `hosts:read` | Groups ordered by position then name, with visibility-filtered host and stack counts |
| `POST` | `/api/host-groups` | `hosts:write` | Create a group with `name`, optional `color`, optional `position` |
| `PATCH` | `/api/host-groups/:id` | `hosts:write` | Update `name`, `color`, or `position` |
| `PUT` | `/api/host-groups/order` | `hosts:write` | Reorder groups; body `{ "ids": ["..."] }` must include every group once |
| `GET` | `/api/host-groups/:id/impact` | `hosts:write` | Counts `{ hosts, stacks, tasks, keys, registryCredentials, users }` affected by delete |
| `DELETE` | `/api/host-groups/:id` | `hosts:write` | Delete the group; hosts become ungrouped and group references are stripped |
| `POST` | `/api/host-groups/:id/actions` | `stacks:deploy`; `updates:apply` for `update` | Run `start`, `stop`, `restart`, or `update` on a group id or `ungrouped` |
| `PATCH` | `/api/hosts/:id` | `hosts:write` | Rename a host, set `groupId` to a group id or `null`, or both; at least one field is required |
| `POST` | `/api/hosts/enroll` | `hosts:enroll` | Requires `name` stored on the one-time enrollment token; accepts optional `groupId` |

Group action requests take `{ "action": "start" | "stop" | "restart" | "update" }` and return `{ "started": [...], "queued": [...], "skipped": [...] }`. Each item has `stackId`, `stackName`, `hostId`, `hostName`, and optional `operationId`, `queueId`, or `reason`. Update actions enqueue through the persistent update queue; lifecycle actions start one compose operation per stack. Offline hosts and workers and stacks with running operations are reported in `skipped`. Stacks outside the actor's access are filtered out before the action. Cetus stacks are excluded from group actions. Group mutations write `hostgroup.create`, `hostgroup.update`, `hostgroup.reorder`, `hostgroup.delete`, `hostgroup.action`, or `host.group` audit rows.

Deleting a group never deletes hosts or stacks. Its hosts become ungrouped, its `task_group` rows cascade, and the group id is stripped from API key, registry credential, and user grant lists. If a key or user grant had no other scope left, the stale group id is retained so it stays restricted with no accessible hosts. Deleting a group or moving a host between groups triggers a registry auth resync.

| Status | Code | When |
|---|---|---|
| `400` | `invalid_action` | Group action is not start, stop, restart, or update |
| `404` | `group_not_found` | Group id is missing or not found |
| `404` | `host_not_found` | Host assignment targets a missing host |
| `409` | `group_name_exists` | Another group already uses the same name case-insensitively |
| `422` | `group_name_invalid` | Group name is missing, empty, or longer than 80 characters |
| `422` | `validation_error` | Request body or parameter schema mismatch: missing required field, missing body, non-string name, or `groupId` that is not a string or `null` |
| `422` | `host_name_invalid` | String host name is empty or whitespace-only after trimming, longer than 80 characters, or contains control characters or newlines |
| `422` | `host_update_invalid` | `PATCH /api/hosts/:id` has a valid body shape but includes neither `name` nor `groupId`, such as `{}` |
| `422` | `group_color_invalid` | Color is not one of the six group tokens |
| `422` | `group_position_invalid` | Position is not a non-negative integer |
| `422` | `group_order_invalid` | Order list is not a complete unique list of group ids |
| `422` | `group_unknown` | A group id on a key, registry credential, user grant, or enrollment token does not exist |

### User grants, keys, registries, and preferences

- `GET /api/users` requires `users:read` and returns each user with a `grants` summary: `{ "hostIds": [], "stackIds": [], "groupIds": [], "restricted": false }`.
- `PUT /api/users/:id/grants` requires `grants:write` and replaces the target user's grants with any of `hostIds`, `stackIds`, and `groupIds`. All three empty lists removes the grant row and restores full fleet access. It returns the user summary with `grants` and writes audit `user.grants`. Validation errors are `404 user_not_found`, `422 grant_host_invalid`, `422 grant_stack_invalid`, `422 grant_host_unknown`, `422 grant_stack_unknown`, and `422 group_unknown`.
- `POST /api/keys` accepts optional `hostIds`, `stackIds`, and `groupIds`; `GET /api/keys` returns all three arrays. Unknown group ids return `422 group_unknown`. `key.create` audit metadata includes `groupIds`.
- `GET /api/registries` returns each credential with `hostIds`, `groupIds`, `groups` (`id`, `name`, `color`), and the effective `hosts` list. `POST /api/registries` and `PATCH /api/registries/:id` accept `hostIds` and `groupIds`. At least one host or group is required (`422 registry_hosts_required`); overlapping enabled credentials for the same registry and effective host return `422 registry_host_conflict`. Host validation errors are `422 registry_hosts_invalid` and `422 registry_host_unknown`; group validation uses `422 group_unknown`. Saving, deleting, moving a host between groups, and deleting a group resync registry auth. Audit rows include `groupIds` and never secrets.
- `GET /api/me` returns `preferences: { "palette": "<id>" | null, "ui": { ... } }`. The UI keys are `stacksGrouped` (boolean, default true), `collapsedStackGroups`, `collapsedOverviewGroups`, and `collapsedHostGroups` (string arrays, default empty).
- `PUT /api/preferences` requires a signed-in user session (API keys cannot change user preferences) and accepts an object with optional `palette` (palette id or null) and optional `ui` patch. UI patches merge into the stored object; invalid UI shape returns `422 invalid_ui_preferences` and an unknown palette returns `422 invalid_palette`. The response is `{ "preference": "<id>" | null, "palette": "<effective-id>", "defaultPalette": "<id>", "ui": { ... } }`. Palette and UI changes write audit `preferences.palette` and `preferences.ui`. See [Settings](settings.md#appearance).
- `GET /api/logs/sources` includes host group fields (`groupId`, `groupName`, `groupColor`) and filters the list for key restrictions and user grants before returning it.

Tasks are REST-only in v1. No task tools are registered in `tools/list` or callable through `/mcp`.

### Tasks

A task is one action with its targets, schedule, timezone, and update options. The create and patch bodies take the full task document; patch does not merge individual fields. These routes require `tasks:read` or `tasks:write`:

```json
{
  "name": "Nightly fleet update",
  "description": "Update images and roll back unhealthy stacks.",
  "action": "update",
  "enabled": true,
  "targetMode": "all",
  "targets": [],
  "excludeStackIds": ["stack-id-to-skip"],
  "schedule": {
    "kind": "cron",
    "timezone": "Europe/Ljubljana",
    "onceAt": null,
    "intervalMinutes": null,
    "cron": "0 4 * * *"
  },
  "updateOptions": {
    "onlyWhenUpdateAvailable": true,
    "healthCheck": true,
    "rollback": true,
    "healthGraceSeconds": 90,
    "respectUpdateLabels": true,
    "excludeServices": ["gluetun"]
  }
}
```

- `action` is `update`, `start`, `stop`, `restart`, or `down`.
- `schedule.kind` is `once`, `interval`, or `cron`. A once task uses `onceAt` as an ISO instant. An interval uses `intervalMinutes` from 1 to 43200. A cron task uses a five-field `cron` and an IANA `timezone`.
- `targetMode` is `all`, `group`, or `selected`.
  - `all` takes no `targets` and may take `excludeStackIds`. It resolves the stack index at run time, so new stacks are included.
  - `group` takes `groupIds` (one or more group ids) and/or `includeUngrouped: true`, and may take `excludeStackIds`. It resolves host group membership at run time. `targets` must be empty. At least one group or Ungrouped must be selected.
  - `selected` takes one or more `targets`. Each target has a `stackId` and optional `services` and `excludeServices` lists. Responses include a `stackName` snapshot so a removed stack remains visible as a missing target. Down tasks are selected-only and reject service lists.
- `updateOptions` applies only to update tasks. The defaults are changed-only true, health check true, rollback true, grace 90 seconds, respect labels true, and no excluded services. Grace must be 10 to 600 seconds.
- Update tasks in `all` and `group` modes include the Cetus manager and worker stacks through self-update; lifecycle tasks exclude Cetus stacks in preview and at run time and selected lifecycle targets are rejected at save time.
- Restricted API keys cannot see or create `all` or `group` tasks, and a selected task is visible only when every saved target is inside the key's targets. Restricted users see their own tasks plus selected tasks entirely inside their allowed stacks; runs resolve with the creator's live grants.
- `enabled` defaults to true. A completed once task cannot be re-enabled with its old past time; set a new future time first. An enabled once task with a past time is rejected with `422 task_once_at_invalid`.
- A down task requires `acknowledged: true` in the create and patch body. Missing acknowledgement returns `422 task_down_unacknowledged`; a manual down run also requires `{ "confirm": true }`.
- `PATCH` may include `expectedUpdatedAt` from the detail response. A mismatch returns `409 task_conflict` so a second tab cannot silently overwrite another edit.
- Non-string service names or stack ids are rejected instead of being dropped. A lifecycle service rule that matches no current service is skipped at run time rather than acting on every service.

`TaskDetail` returns `targets`, `excludeStackIds`, `groupIds`, `includeUngrouped`, `resolvedTargets`, `updateOptions`, and `warnings`. `TaskSummary` and `TaskDetail` report `targetCount` and `targetPreview` from the current resolved targets. `/api/tasks/preview` accepts the same target fields (`targetMode`, `targets`, `excludeStackIds`, `groupIds`, `includeUngrouped`) without saving and returns resolved target views, up to three next runs, and warnings.

| Method | Path | Scope | Behavior |
|---|---|---|---|
| `GET` | `/api/tasks` | `tasks:read` | `TaskListResponse`: task summaries plus the stored migration report |
| `POST` | `/api/tasks/preview` | `tasks:read` | Validate an unsaved draft and return resolved targets, up to three next runs, and warnings |
| `GET` | `/api/tasks/:id` | `tasks:read` | `TaskDetail`: summary fields, saved targets, resolved targets, update options, warnings |
| `POST` | `/api/tasks` | `tasks:write` | Create a task and return its detail |
| `PATCH` | `/api/tasks/:id` | `tasks:write` | Replace the full task definition and return its detail |
| `POST` | `/api/tasks/:id/enabled` | `tasks:write` | Body `{ "enabled": true }`; returns the task detail |
| `DELETE` | `/api/tasks/:id` | `tasks:write` | Delete the task and its run history; returns `{ "ok": true }` |
| `POST` | `/api/tasks/:id/run` | `tasks:write` | Start a manual run; body `{ "confirm": true }` is required for down |
| `GET` | `/api/tasks/:id/runs?limit=20` | `tasks:read` | Run history, newest first, default 20, maximum 100 |

A manual run returns the created `TaskRunView` with status `running`. Target rows appear as execution starts, so poll `/api/tasks/:id/runs` for progress. A zero-target run can finalize synchronously as `skipped`. Each target carries its `operationId` for API consumers; the UI links target operations to Activity. A restricted actor (host- or stack-restricted key or capped user) gets `migration: null` and sees only tasks allowed by the rules above.

| Status | Code | When |
|---|---|---|
| `403` | `target_forbidden` | A restricted key creates or previews an all-stack or group task, or a restricted actor targets a stack outside its access |
| `404` | `task_not_found` | The task is missing or outside the actor's visible targets |
| `409` | `task_running` | The task is edited, deleted, or manually run while a run is active |
| `409` | `task_once_at_required` | A completed once task is re-enabled with a missing or past run time |
| `422` | `confirm_required` | A down task is run without `confirm: true` |
| `422` | `task_target_mode_invalid` | Target mode is not `all`, `group`, or `selected` |
| `422` | `task_targets_invalid` | Target shape is invalid, such as group mode with individual targets, no group or Ungrouped selected, or all or selected mode carrying group fields |
| `422` | `group_target_unknown` | A task group id does not exist |
| `422` | `task_down_targets_invalid` | A down task uses all-stack or group mode instead of selected stacks |
| `422` | `task_*` | Validation failed, for example `task_cron_invalid`, `task_timezone_invalid`, `task_cetus_target_forbidden`, or `task_grace_invalid` |

The task schemas for create and patch use `t.Any()` in the route definitions, so the generated OpenAPI document shows an unconstrained body. The shape above is the contract. Full scheduling and run behavior is in [Tasks](tasks.md).

### Audit export

`GET /api/audit/export?format=csv|json` requires `audit:export` and returns up to 20,000 recent entries. The Settings Audit tab downloads the currently filtered rows through the same endpoint. Exports are audited.

### Docker maintenance

`POST /api/hosts/:id/maintenance` runs one validated maintenance action on a local or worker host. The body selects `resource` (`image`, `volume`, `network`, `container`, `builder`, `system`), `action` (`remove` or `prune`), and an optional `target`. Remove uses `images:write`, `volumes:write`, or `networks:write`; prune uses `images:prune`, `volumes:prune`, `networks:prune`, or `system:prune`. Every action is audited. The host page uses the same route for image, volume, network, container, and system cleanup.

Prune actions follow Docker's unused filters. Volume removal and volume-inclusive system prune can delete data, so the UI requires an explicit confirmation. The API accepts only the structured resource and target fields; it never accepts free-form Docker arguments.

### Errors

Errors use a JSON body with a stable code:

```json
{
  "code": "forbidden",
  "detail": "Missing scope: stacks:deploy"
}
```

`401` means no valid session or key. `403` means the actor lacks a scope or target. `404` means the resource is missing or outside the actor's visibility. `409` means a conflicting state, such as a running task or a completed once task re-enabled with a past time. `422` means validation or a required confirmation failed. `501` means the capability is not implemented for that host kind.

## Gotchas & invariants

- Scope checks happen before the service call. A new route must call `actorForScope` or `requireScope`.
- API key target checks are separate from scopes. Call `assertTarget` or use a filtered list helper. Key host access unions explicit hosts and current group hosts; `stackIds` is a separate AND restriction. User grants are a union allow-list that restricts only when present.
- Group targets on keys, registry credentials, grants, and tasks resolve live. Moving a host between groups, deleting a group, or editing a grant affects future requests and runs without editing the target rows. Deleting a group strips stored group ids from those rows.
- The API is not version-prefixed in this release. The OpenAPI path is the stable contract for scripts.
- MCP tools are filtered in `tools/list` by the key's scopes. A tool that is missing from the list cannot be called. `run_host_group_action` is listed for `stacks:deploy` or `updates:apply`, and update calls require `updates:apply`.
- The explorer can send destructive requests if the signed-in actor has the scopes. Treat it like the rest of the admin UI.
- Remote workers remain the source of truth for their files. The manager may hold stale compose text until the next snapshot.
- A worker stack edit goes over `compose.write` and returns the new hashes. A stale `baseHash` returns `409`, and the worker snapshot remains the authority for a later resync.
- A worker delete runs `compose down` on the worker and moves the stack folder to the worker's `data/trash` directory. The manager removes the index row when the operation succeeds.
- A restricted API key cannot see or create an all-stack or group task. It sees a selected task only when every saved target is inside its host, group, and stack restrictions.
- Restricted user tasks resolve with the creator's live grants at run time. A missing creator user resolves no targets; tasks created by API keys or migration have no user owner and resolve without user grants.
- Host groups are manager-side only and have no worker protocol changes. Deleting a group never deletes hosts or stacks.
- `PATCH /api/tasks/:id` replaces the full task. Sending a partial body resets omitted fields to their validation defaults or fails.

## Related docs

- [Architecture](architecture.md) - request flow, auth, and data ownership
- [Host groups](host-groups.md) - group model, views, actions, group targets, access model
- [Tasks](tasks.md) - schedules, targets, runs, migration, scopes
- [Settings and configuration](settings.md) - API keys, OIDC, SMTP, notifications
- [Worker mode](worker.md) - remote capability limits
- [Backups](backups.md) - backup API and restore flow
- [Docs index](README.md) - documentation map
