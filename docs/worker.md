# Worker mode - current slice

Cetus workers are headless processes that dial out to one manager. This slice covers enrollment, live inventory, stack snapshots, compose edits, deploy and lifecycle commands, delete to trash, managed container actions, live container and stack logs, and non-interactive stack exec. Remote snapshot restore, interactive terminals, and host shell are not enabled.

## Key files

| File | Purpose |
|---|---|
| `apps/server/src/worker.ts` | Worker entrypoint, WebSocket client, snapshot loop, command executor |
| `apps/server/src/lib/remote.ts` | Manager-side worker registry, command send, log request correlation |
| `apps/server/src/lib/docker.ts` | Docker CLI helpers, inventory TTL caches, and stats sampler |
| `apps/server/src/lib/snapshotCoalescer.ts` | Single-flight worker snapshot trigger coalescer |
| `apps/server/src/lib/workerCadence.ts` | Worker snapshot and stats interval parsing |
| `apps/server/src/lib/taskRunner.ts` | Task target dispatch to worker update and lifecycle operations |
| `apps/server/src/lib/taskTargets.ts` | Offline worker target availability and target resolution for all, group, and selected modes |
| `apps/server/src/lib/hostGroups.ts` | Manager-side host groups, host assignment, and registry resync on membership changes |
| `apps/server/src/lib/hosts.ts` | Host summaries and inventory, including remote snapshots and group fields |
| `apps/server/src/lib/stacks.ts` | `syncRemoteStacks`, role classification on sync, worker Cetus stack lookup, and remote stack detail reads |
| `apps/server/src/lib/cetusWorker.ts` | Shared Cetus stack descriptor, identity matching, role classification, and role-aware stack helpers |
| `apps/server/src/lib/selfContainer.ts` | Self container identity lookup: Compose project, service, working directory, image, container ID, and role label |
| `apps/server/src/lib/selfInfo.ts` | Manager self identity, self-update target check, and Cetus lifecycle protection |
| `apps/server/src/db/schema.ts` | `stack.cetus_role` role column used for hidden and protected Cetus stacks |
| `apps/server/src/lib/stackNames.ts` | Shared path-safe stack name validation for manager and worker |
| `apps/server/src/lib/snapshots.ts` | Snapshot file listing and per-stack retention |
| `apps/server/src/http/app.ts` | `/api/hosts/enroll` and `/api/ws/worker` |
| `compose/worker.yaml` | Worker container recipe |

## Enroll a worker

1. Create a one-time token as an admin:

```bash
curl -X POST https://cetus.example/api/hosts/enroll \
  -H 'Content-Type: application/json' \
  --cookie 'better-auth.session_token=...' \
  -d '{"name":"lxc-media","groupId":"<host-group-id>"}'
```

`name` is required. It is trimmed and stored on the one-time token as the manager-owned host display name; the worker enrollment page keeps the same required name field and lets you edit the name later from the Hosts list or host page. Editing the enrollment form after a token is created does not change that token; the page shows the token-bound name and group and prompts for a new token to use edited values. `groupId` is optional. When it is set, the group id is stored with the one-time token and applied when the worker enrolls if the group still exists; otherwise the host enrolls ungrouped. Validation rules for host names are in [API and MCP](api.md#host-names); the host slug stays stable and duplicate display names are allowed.

Response:

```json
{
  "token": "one-time-token",
  "managerUrl": "wss://cetus.example/api/ws/worker",
  "expiresAt": "2026-11-24T02:45:00.000Z"
}
```

2. Start the worker with the token:

```bash
CETUS_MANAGER_URL=wss://cetus.example/api/ws/worker \
CETUS_ENROLL_TOKEN=one-time-token \
CETUS_LOCAL_ADDRESS=lxc-media.lan \
CETUS_WORKER_STACKS_DIR=/opt/stacks \
CETUS_WORKER_DATA_DIR=/data \
bun apps/server/src/worker.ts
```

`CETUS_WORKER_NAME` is optional and is only a legacy fallback for the worker `hello.name`. Blank or whitespace values are ignored and the worker uses a stable generated `worker-<suffix>` name. On token enrollment the manager prefers the normalized token name, then a valid normalized `hello.name`, then `worker`. Resumed connections and snapshots always use the stored host name from SQLite, so the worker cannot overwrite the manager-owned name. After enrollment the worker applies the `name` sent in `enrolled` so its inventory host name matches the manager-owned name. Rename a host any time from the Hosts list or host page, `PATCH /api/hosts/:id`, or the `rename_host` MCP tool.

The manager stores only a hash of the enrollment token. The worker consumes the token, receives a host ID and a worker secret, and stores the secret in `CETUS_WORKER_DATA_DIR/worker.json` with mode `0600`. Reconnects use that credential, not the token. Worker secrets are compared in constant time.

Set `CETUS_LOCAL_ADDRESS` to the worker's LAN hostname or IP, without a scheme or port. The manager uses it for clickable service port links on that worker. Leave it unset to keep remote ports as plain text.

3. The host appears in `/api/hosts` and in the unified stacks view. Remote stacks are indexed under the worker host and inherit the host's group in grouped fleet views. The worker host detail overview lists those stacks with status, running services, and last deploy. Host groups are manager-side metadata; the worker does not receive or store group ids.

### Update a worker

The worker reports its Cetus version in the host list. When the version is older than the manager and the worker supports self-update, the Hosts page and host detail page show an update button. The worker starts a detached helper, recreates its own container, and reports the result after reconnecting. The Hosts page also has an Update all action that starts the same helper for every online worker running an older supported build; offline and pre-self-update workers are reported as skipped. An update task can target the hidden worker-role stack through the same self-update helper once the worker supports it, regardless of the stack directory or Compose project name.

A worker running a build before the self-update protocol cannot update itself safely. Update it once from its stack directory:

```bash
cd /opt/stacks/cetus-worker
docker compose pull
docker compose up -d
```

After it reconnects on the new build, panel updates and task update targets manage it.

## Runtime cadence and caching

The worker sends snapshots and heartbeats from one loop. `CETUS_WORKER_SNAPSHOT_MS` sets the loop interval with a default of `15000` ms, minimum `5000` ms, and maximum `2147483647` ms. `CETUS_WORKER_STATS_MS` sets the stats sampler interval with a default of `30000` ms, minimum `10000` ms, and maximum `2147483647` ms. Non-integer, out-of-range, and otherwise invalid values fall back to the default. Both variables are read at worker startup.

- Snapshot triggers are coalesced. A snapshot never runs while another is active; triggers that arrive during a run collapse into at most one follow-up run after the current one finishes. Snapshots keep the existing compose and env hash cache behavior, omit unchanged text, clear the hash cache on reconnect, and log failures before resetting for the next trigger.
- Each snapshot reads fresh containers with one `docker ps` call, so stack and container status stays 15 seconds fresh at the default cadence. Heavy inventory helpers are cached in `apps/server/src/lib/docker.ts` with single-flight coalescing: Docker info 5 minutes, system df 5 minutes, and images, volumes, networks, and disk usage 60 seconds. Only successful results are cached; failures and thrown errors are retried on the next call. The manager keeps the same inventory caches and its 1.5 second container cache.
- Successful Docker-affecting worker mutations clear all inventory caches, including the container cache, before the follow-up snapshot: compose command completion, auto-update, container actions, maintenance, and successful self-update completion. Failed mutations leave caches alone. A generation guard prevents an in-flight pre-invalidation load from repopulating stale data. Successful local manager compose, delete, auto-update, container, and maintenance actions also clear the manager inventory caches.
- The worker refreshes stats once at startup before connecting, then starts the stats sampler without an immediate duplicate refresh. The stats cache stays fresh for 45 seconds between samples.

## Protocol

The socket carries JSON messages. Elysia parses JSON before the handler, so the handler accepts either a parsed object or a raw string or byte buffer.

| Direction | Message | Meaning |
|---|---|---|
| Worker to manager | `hello` | Token or host ID plus secret, fallback worker name, host info with `localAddress` and `cetusStack` |
| Manager to worker | `enrolled` | Host ID, manager-owned host name, optional one-time secret, manager version |
| Worker to manager | `snapshot` | Host info with `cetusStack`, stacks, services, inventory, and compose/env text with hashes when changed |
| Worker to manager | `heartbeat` | Liveness |
| Manager to worker | `command` | Operation ID, stack name, Compose args, optional second command |
| Manager to worker | `auto-update` | Operation ID, compose file, project name, and update config |
| Worker to manager | `operation.output` | Streamed command output |
| Worker to manager | `operation.finished` | Exit code, status, deployed flag, optional `autoUpdateStatus` |
| Manager to worker | `metadata.write` | Request ID, stack name, and the full `cetus.json` object |
| Worker to manager | `metadata.written` | Request ID or error |
| Manager to worker | `compose.write` | Request ID, stack name, optional compose text, optional env text, optional base hash |
| Worker to manager | `compose.written` | Request ID, new compose and env text, hashes, or a conflict error |
| Manager to worker | `container.action` | Request ID, container ID, and a start, stop, restart, pause, unpause, or remove action |
| Worker to manager | `container.actioned` | Request ID, command output, or an error |
| Manager to worker | `maintenance` | Validated image, volume, network, container, builder, or system maintenance |
| Worker to manager | `maintenance.result` | Output or error after a fresh snapshot |
| Manager to worker | `stack.exec` | Request ID, stack name, project name, service, and command |
| Worker to manager | `stack.exec.result` | Request ID with `stdout`, `stderr`, and `exitCode`, or an error and optional code |
| Manager to worker | `update-check` | Request ID and a batch of stack names and compose files |
| Worker to manager | `update-check.result` | Request ID and one registry result per stack |
| Manager to worker | `logs.request` | Stack name or container ID, tail count, timestamps, request ID |
| Worker to manager | `logs.response` | Log text or error, request ID |
| Manager to worker | `container.logs.start` | Container ID, tail count, timestamps, request ID |
| Worker to manager | `container.logs.chunk` | Streamed log text for the request ID |
| Manager to worker | `container.logs.stop` | Stop a live container log process |
| Worker to manager | `container.logs.end` | Stream finished |
| Manager to worker | `stack.logs.start` | Stack name, project name, tail count, timestamps, request ID |
| Worker to manager | `stack.logs.chunk` | Streamed Compose log text for the request ID |
| Manager to worker | `stack.logs.stop` | Stop a live stack log process |
| Worker to manager | `stack.logs.end` | Stream finished |
| Manager to worker | `snapshot.request` | Force a fresh snapshot |
| Manager to worker | `registry.auth` | Docker `auths` object for the credentials that target this worker |
| Manager to worker | `worker.self-update` | Operation ID, worker stack, Compose file, and config for a detached self-update |

### Tasks on workers

- The manager owns task scheduling, target resolution, concurrency, and run status. The worker executes the existing `command` and `auto-update` messages and streams output back. No task message type is added.
- An offline worker target is unavailable in preview and is written as a skipped target at run time with `Worker is offline.` The rest of the task run continues.
- If a worker disconnects after an operation starts, the operation may stay running until its task timeout or be reconciled from its terminal status. The task target does not retry automatically; the next task run tries again.
- A task update target sends `auto-update` and uses the same health gate and rollback code as a panel update. A lifecycle target sends the Compose command, including `down --remove-orphans` for a down task.
- `CETUS_TASK_CONCURRENCY` is manager-side. A task can start several update targets on the same worker at once; lifecycle targets in one task run are sequential. The manager skips a stack that already has a running operation.
- A worker-role Cetus stack, even one whose directory or project is not `cetus-worker`, can be an update target only through `worker.self-update`. A worker build that does not support self-update fails that target until it is updated once manually. Lifecycle tasks never target a Cetus stack.
- Group tasks resolve on the manager from host group membership. The worker receives the same `command` and `auto-update` messages as all-stack or selected tasks; no group message exists. An offline worker target is skipped in group tasks as well.

## What works

- Enrollment with a 15-minute single-use token, a required manager-owned host name, and an optional host group.
- Reconnect with a stored worker secret.
- Rename any host, including the local manager, from the Hosts list or host page, `PATCH /api/hosts/:id`, or MCP `rename_host`. The slug stays stable and duplicate names are allowed.
- Host status and inventory in the manager, with manager-side host groups and grouped fleet views.
- Remote stack list, services, health, CPU and memory samples. A snapshot reads containers once with `docker ps` and matches Compose project and service labels instead of running `docker compose ps` per stack. Heavy inventory helpers use TTL caches and overlapping snapshot triggers collapse to one follow-up. Compose and env text are omitted when their hashes did not change; the manager keeps the previous cached text for delta snapshots and the worker clears its cache on reconnect so the first snapshot is full.
- Deploy, start, stop, restart, down, and update through the manager.
- Per-service start, stop, and restart through the manager.
- Log reads through the manager, including live container log streams over `container.logs.start`, `container.logs.chunk`, and `container.logs.stop`.
- Live all-service stack logs through `stack.logs.start`, `stack.logs.chunk`, and `stack.logs.stop`. The worker follows `docker compose logs` and streams every service in the stack.
- Remote stack metadata writes through `metadata.write` and `metadata.written`. A legacy `autoUpdate` block can stay in `cetus.json`, but Tasks does not read it.
- Remote compose and env edits through `compose.write` and `compose.written`. The worker validates YAML, snapshots the previous compose file under `.cetus/snapshots`, and writes atomically. A stale `baseHash` returns a conflict instead of overwriting.
- Remote stack delete. The worker runs `compose down`, snapshots the compose file, and moves the stack directory to `data/trash` on the worker. The manager removes the index row after the operation succeeds.
- Managed container start, stop, restart, pause, unpause, and remove through `container.action` and `container.actioned`. The worker rejects standalone containers without a Compose project label.
- Remote non-interactive stack exec through `stack.exec` and `stack.exec.result`. The worker runs `docker compose -p <project> exec -T <service> sh -lc <command>` with a 60 second timeout and returns `{ "stdout": "...", "stderr": "...", "exitCode": 0 }`. A nonzero exit code is still a normal result.
- Remote image, volume, network, container, builder, and system maintenance through `maintenance` and `maintenance.result`. The worker sends a fresh snapshot after a successful action.
- Remote registry digest checks and task update targets through `update-check` and `auto-update`.
- Per-host registry credentials through `registry.auth`. The worker writes `<data>/docker/config.json` with mode `0600`, merges a visible host `~/.docker/config.json` under the Cetus credentials, points `DOCKER_CONFIG` at that directory, and uses it for digest checks and image pulls. The manager sends the full Cetus replacement at enrollment, whenever a credential changes, and when a host moves groups or a group is deleted; offline workers receive the latest config when they reconnect.
- Cetus version reporting. The worker sends `cetusVersion` and `selfUpdateSupported` in its snapshot info, so the host page and dashboard can flag an out-of-date worker.
- Safe worker self-update through `worker.self-update`. The worker identifies its own container, starts a detached helper with a rollback tag and health gate, and reports `operation.finished` after reconnecting.
- Worker self identity. The worker inspects its own container and sends a `cetusStack` descriptor in `hello` and `snapshot` info. Even when Docker inspect is unavailable, the runtime mode still sends role `worker` with empty identity fields. The manager stores the descriptor in `host.info`.

```json
{
  "cetusStack": {
    "role": "worker",
    "containerId": "container-id",
    "projectName": "cetus",
    "service": "cetus",
    "workingDir": "/opt/stacks/cetus",
    "imageRef": "ghcr.io/zbejas/cetus:latest"
  }
}
```
- All-stack update tasks include the hidden worker-role stack. It updates through self-update when the worker supports it, or fails that target until the worker is updated once manually. Lifecycle tasks exclude it.
- Remote stacks appear in the dashboard, stacks table, host page, and MCP list tools, except the worker-role Cetus stack itself.

## What is not in this slice

- Remote snapshot listing and restore. `PUT /api/stacks/:id/snapshots/:file/restore` returns `501` for a worker stack, and the remote snapshot list stays empty. The worker still snapshots compose files on save and delete.
- Remote interactive terminals. The API returns `501` and the UI disables those controls.
- Host shell is not shipped.
- Worker TLS fingerprint pinning. Use `wss://` and a trusted certificate. The enrollment token and worker secret are the only auth factors today.

## Gotchas

- The manager stores a worker stack's compose and env text from the last snapshot. A delta snapshot omits unchanged compose and env text, and the manager preserves its previous cached text for that stack. The worker is the source of truth on disk. After a successful `compose.write`, the manager updates its cache from the acknowledgement.
- Worker snapshots include service state from a single `docker ps` call. See Runtime cadence and caching for snapshot, stats, coalescing, and TTL cache behavior. Workers prune `.cetus/snapshots` per stack to `CETUS_SNAPSHOT_KEEP` at startup and every six hours. Set `CETUS_DEBUG_WORKER_MESSAGES=true` on the manager only while debugging to log every worker WebSocket message type; it is off by default.
- Stack names allow letters, numbers, dots, dashes, and underscores, and must start with a letter or number. This keeps existing Compose directories such as `Zonos_old` manageable while still rejecting path traversal and spaces.
- A worker compose write uses `baseHash` to detect an out-of-band change. A conflict leaves the worker file untouched and returns `409` to the editor.
- A worker delete moves the stack directory to `data/trash` on the worker, not on the manager. Back up the worker data directory if trash needs to survive a host loss.
- A worker command is not idempotent if the WebSocket drops after the command starts. The operation row keeps the error, and the worker sends a fresh snapshot on reconnect.
- Remote stack exec is non-interactive (`-T`) with a 60 second timeout on the worker. It returns `stdout`, `stderr`, and `exitCode`; a nonzero exit code is a normal result, not a command error. Transport, validation, or timeout failures return an error object instead.
- The shared image healthcheck exits `0` when `CETUS_MODE=worker`. A worker does not serve HTTP, so probing `/api/health` would mark the container unhealthy and the stack degraded. Liveness over the worker socket is tracked separately with heartbeats.
- Cetus worker stack identity is role-based. `stack.cetus_role` is `worker`, `manager`, or null. A remote stack is classified from the stored host descriptor by any service container ID, Compose project name, or normalized working directory match. Local stacks match the manager descriptor by project name or working directory. When a descriptor is missing or has no identity fields, classification falls back to a cached Compose or env `CETUS_MODE=worker` or `CETUS_MODE=manager` marker or the legacy literal `cetus-worker` name or project. Stack image strings are never used alone, so an unrelated user stack running the Cetus image stays visible. Roles are recomputed on local scans, remote snapshots, and worker `hello`. Worker `hello` without cached snapshot data never clears an existing role; positive descriptor matches still apply, and authoritative snapshot or local file evidence clears stale roles. When multiple stacks on one host share a project name, only one identity-matched candidate receives the descriptor role: all matched evidence is kept and ranked by service container ID, then normalized working directory, then Compose project name, with stack name and directory basename tie-breaks. The legacy literal `cetus-worker` name or project fallback can still classify an additional stack. Worker self-update lookup uses the same identity winner. Worker-role rows remain indexed for self-update lookup but are hidden from fleet lists, registry sweeps, update queues, bulk updates, and group actions. Manager-role rows stay visible and are protected from lifecycle actions and group actions. The Compose label `io.zbejas.cetus.role` is informational and optional; the runtime mode always sets the descriptor role.
- The manager filters host, group, and stack results for API keys and user grants. Keep `getActorAccess`, `filterHostsForActor`, and `filterStacksForActor` in sync when adding routes or worker-facing tools.
- The worker shares the Docker socket with its own Cetus container. Do not mount a remote Docker socket over a network.
- A worker running Cetus before the self-update protocol reports no Cetus version and `worker.selfUpdateSupported: false`. Update it once manually with its Compose file. After it reconnects on the new build, the host page offers the update button and task update targets can include it.
- The worker self-update helper receives the worker's `CETUS_*` environment variables plus `DOCKER_CONFIG`. Keep required Compose interpolation values in the worker environment or its stack `.env` file.
- The worker Docker config contains base64 registry credentials, not sealed values. It can also include a merged host Docker login. Keep the worker data directory private and back it up as a secret.
- Registry auth travels over the worker WebSocket. Use `wss://` outside local development; the manager sends credentials only after the worker authenticates with its secret.
- Host groups have no worker protocol or host file counterpart. Do not add group fields to worker snapshots or expect workers to act on group ids; the manager joins group metadata and resyncs registry auth itself.

## Related docs

- [Host groups](host-groups.md) - manager-side grouping, group actions, group targets, and grants
- [Tasks](tasks.md) - schedules and task operations on workers
- [Updates](updates.md)
- [Decision log](decisions.md)
- [Docs index](README.md)
