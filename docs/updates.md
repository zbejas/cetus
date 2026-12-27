# Updates - registry checks, rollout, and rollback

## Overview

Cetus detects image updates and runs the update path. A registry digest sweep compares each running image with its remote manifest. An update operation pulls new tags, recreates services, waits for the health gate, and rolls back when the new containers do not stay healthy. Scheduling is owned by [Tasks](tasks.md): an update task supplies its own targets, timezone, service selection, and update options. Manual fleet updates still use a persistent manager queue so stacks update one at a time instead of pulling in a burst. No Watchtower container is installed or required.

## Key files

| File | Purpose |
|---|---|
| `apps/server/src/lib/composeConfig.ts` | Resolved `docker compose config` service definitions with raw YAML fallback |
| `apps/server/src/lib/updateCheck.ts` | Local and remote digest lookup, digest comparison, worker-callable check |
| `apps/server/src/lib/registries.ts` | Registry normalization, sealed credentials, per-host Docker config, cache invalidation |
| `apps/server/src/lib/selfInfo.ts` | Manager self identity, project, working directory, image, self-update target check, and Cetus lifecycle protection |
| `apps/server/src/lib/selfContainer.ts` | Shared container identity lookup for manager and worker self-update |
| `apps/server/src/lib/cetusWorker.ts` | Cetus stack descriptor parsing, stack role classification, and role-aware helpers |
| `apps/server/src/lib/selfUpdate.ts` | Backup-tag, health-gated helper script, and detached helper launch |
| `apps/server/src/lib/updateCheckState.ts` | SQLite cache, previous-result merge, manager orchestration, applied-update bookkeeping |
| `apps/server/src/lib/autoUpdateRunner.ts` | Pull, `compose up`, health gate, compose and image rollback |
| `apps/server/src/lib/autoUpdateState.ts` | Per-host, per-registry pull rate-limit cooldown in the `setting` table |
| `apps/server/src/lib/scheduler.ts` | Six-hour registry sweep (skips worker-role stacks), backup tick, and retention job |
| `apps/server/src/lib/updateQueue.ts` | Persistent manual update queue, ordering, start, finish, and pruning (skips worker-role stacks) |
| `apps/server/src/lib/operationEvents.ts` | Operation-finished events used to advance the update queue and task targets |
| `apps/server/src/lib/operations.ts` | Operation creation, worker dispatch, snapshots, applied-update handling, self-update |
| `apps/server/src/lib/taskRunner.ts` | Task update targets, changed-service narrowing, concurrency, and apply marking |
| `apps/server/src/lib/taskConfig.ts` | Task update-option validation and Cetus lifecycle rules |
| `apps/server/src/lib/cron.ts` | Five-field cron parser and timezone matching used by tasks |
| `apps/server/src/worker.ts` | Worker-side update, update-check, compose write, and container action handlers |
| `apps/server/src/lib/remote.ts` | Worker request correlation for writes, checks, actions, and logs |
| `apps/server/src/http/app.ts` | Update check routes, bulk apply, update queue, self-update, dashboard, worker messages |
| `apps/web/src/pages/Tasks.tsx` | Update task list and run history entry points |
| `apps/web/src/components/TaskEditorDialog.tsx` | Update task targets, schedule, and update options |
| `apps/web/src/pages/Dashboard.tsx` | Fleet updates panel, update queue, and update all |
| `apps/web/src/pages/StackDetail.tsx` | Stack update status, direct Update button, and per-stack check |
| `packages/shared/src/tasks.ts` | Task update options and defaults |
| `packages/shared/src/types.ts` | `UpdateCheckResult`, `UpdateCheckFailure`, `FleetUpdateCheckSummary`, `BulkUpdateResult`, `UpdateQueueEntry` |

## How it works

### Registry sweeps

```text
compose services -> running container image -> local RepoDigests
                 -> docker buildx imagetools inspect -> remote manifest digest
                 -> compare -> setting updatecheck:<stackId>
```

- `checkComposeUpdates` resolves services with `docker compose config`, maps them to containers with `docker compose ps`, and reads the image ID from the running container when one exists. A stopped service falls back to the tagged image.
- Local digests come from `docker image inspect --format '{{json .RepoDigests}}'`. The registry digest comes from `docker buildx imagetools inspect <image> --format '{{json .Manifest}}'`.
- `hasDigestUpdate` reports an update only when a remote digest exists, a local digest exists, and no local digest matches. Missing data is never treated as an update.
- Remote lookups are cached in-process for 10 minutes per image, so several stacks sharing an image produce one registry call.
- Authenticated lookups use the Docker config from Settings > Registries. The manager points `DOCKER_CONFIG` at `<data>/docker`, merges a visible host `~/.docker/config.json` (or `CETUS_HOST_DOCKER_CONFIG`) under the Cetus credentials, and each worker does the same under its data directory. A credential change clears the remote cache and pushes a fresh Cetus config to connected workers.
- A service pinned as `repo@sha256:...` is always current. A service with a `build:` key skips registry comparison because there is no registry tag to compare.
- Results are stored as JSON under `updatecheck:<stackId>` in the `setting` table. On a registry error the previous digests are merged back for display, but that service does not report an available update until a later check succeeds. The failed check is listed in the dashboard failure summary.
- A successful stack update marks every checked service as applied, so the Dashboard and stack header stop listing it before the next registry sweep. After any stack operation, check entries for services that no longer exist in the compose file are dropped.
- The manager sweeps stacks 15 seconds after start and every six hours. A stack with a cached check newer than one hour is skipped so restarts do not hammer registries. A failed stack check does not abort the sweep.
- Worker-role Cetus stacks, identified by `stack.cetus_role`, are hidden from the fleet list, dashboard, registry sweep, and bulk update regardless of stack directory or project name. Their direct stack URL still works.

### Scheduling through Tasks

- An update task owns its schedule, target mode, stack exclusions, service lists, timezone, and update options. See [Tasks](tasks.md) for the schedule kinds, catch-up rules, and run lifecycle.
- `onlyWhenUpdateAvailable` defaults to true. A scheduled or manual task run skips a target with no changed services and narrows a run to the services that changed.
- `healthCheck`, `rollback`, and `healthGraceSeconds` control the update execution path for that task. The default grace is 90 seconds; values outside 10 to 600 are rejected.
- `respectUpdateLabels` applies to scheduled runs. A manual task run ignores the label opt-out, matching the deliberate manual update paths.
- `excludeServices` on the task and on a selected target keep services such as a database or VPN sidecar on their current image.
- Task update targets run concurrently up to `CETUS_TASK_CONCURRENCY` (default 2, range 1-8). Lifecycle actions in the same task run one at a time.
- A failed registry pull that matches a structured rate-limit error records a cooldown for that host and registry only. The update runner retries short delays inside the operation up to three pull attempts with jittered backoff and honours `retry-after` (microseconds through hours). The cooldown lasts the longer of `CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES` (default 2, clamped to 1-1440) and the parsed `retry-after`. Task update targets skip while their host and registry are paused; unaffected targets continue. The manual update queue reports `pausedUntil` and leaves paused entries queued while it starts unaffected entries.

### Manual update queue

- `POST /api/updates/apply` collects every visible stack with a pending update, stores the work in the `update_queue` table, and starts the first entry.
- The manager starts one stack at a time by default. Change `CETUS_UPDATE_QUEUE_CONCURRENCY` to 1-8 when a host has enough headroom.
- A queue entry stores the stack, host, resolved update config, actor name, and position. The queue survives a manager restart. Entries that were running during a restart are marked failed unless their operation already finished. A manager or worker self-update is reconciled to the operation result when the helper reports back.
- The queue starts the next entry when the operation finishes. It skips a stack with another running operation and skips a stack when the digest cache no longer has changed services.
- Operators can reorder queued entries with the arrows on the Dashboard queue panel. Running entries stay at the front. Removing a queued entry skips it.
- Completed entries are pruned after seven days, or when more than 100 remain.
- A task run uses the `Scheduler` actor for scheduled triggers and the signed-in actor for manual runs. A manual fleet or bulk run uses the signed-in actor. All create an `update` operation and an audit row.

### Service selection and labels

- An update task without a service include list selects every Compose service in the target stack. A selected target with `services` narrows to those names.
- `excludeServices` is removed after the allowlist is applied. Task-wide exclusions and target exclusions are merged. This keeps a sidecar on its current image while the rest of the stack updates.
- Services with a `build:` key have no registry tag to pull and are filtered out before `compose pull`. When every selected service is built locally, the update runner runs `docker compose build` for those services and then recreates the stack instead of pulling.
- A scheduled update task honors `io.zbejas.cetus.update=false` and `com.centurylinklabs.watchtower.enable=false` on a service. The Cetus label wins when both are present. Manual task runs, the stack Update button, and Update all ignore those labels.
- The digest check stores `autoUpdateDisabled` for each service, so changed-only runs can skip a service whose only pending update is label-disabled.
- Cetus pulls only the selected services, then runs `docker compose up -d --remove-orphans` for the whole project. `depends_on` startup ordering alone does not force a recreate. If an updated service is the provider for running dependants through `network_mode: service:...`, `ipc`, `pid`, `volumes_from`, or `links`, Cetus runs `up -d --remove-orphans --force-recreate --no-deps` for only the selected services and those dependants, not the whole stack. Updating a service that consumes `network_mode: service:...` does not recreate its provider or siblings. The health gate then watches the selected services and recreated dependants.
- The label disables image updates, not dependency-driven restarts. A labelled service can still be recreated when the stack is force-recreated after another service updates.

### Health gate and rollback

```text
snapshot -> pull selected services -> compose up -d
         -> health gate -> success
                        -> failure -> restore compose file
                                   -> retag previous image IDs
                                   -> compose up -d --force-recreate
```

- The compose file is snapshotted to `.cetus/snapshots` before the pull.
- The health gate reads `docker compose ps` and reads each container healthcheck interval from `docker inspect`. It fails on a missing container, any state other than `running`, or an `unhealthy` health check. It passes after every selected service reports `running` and no service reports `starting` for 5 seconds.
- Services whose healthcheck `Interval` is longer than `healthGraceSeconds` are treated as informational while running: the gate does not wait for their first check and notes them in the operation log. If the grace period ends while ordinary services are still running with `health: starting`, the gate passes with a warning that names them. Images can ship health checks with long intervals, so waiting for the first result would guarantee a false rollback. The operation log still names every hard blocker with its state, health, and exit code, so a crash loop stays distinguishable from a slow check.
- One-shot services marked with `x-cetus-one-shot: true`, or `init*` services with `restart: no`, are excluded from the health gate.
- Rollback restores the previous compose text and retags the previous image IDs before recreating containers. It does not restore volumes, named volumes, or external state.
- `healthCheck: false` reports success after a clean `compose up`. `rollback: false` leaves the failed update in place and marks the operation failed.

### Worker path

- The manager sends `auto-update` with project name, compose file, and update config. The worker runs the same `runAutoUpdate` code and returns `operation.finished` with `autoUpdateStatus`.
- The worker-role Cetus stack is hidden from fleet lists, but an update task or worker self-update lookup finds it by `stack.cetus_role` through `worker.self-update` when the worker supports it. A build before the self-update protocol does not implement the message; update it once manually with the worker compose file, then task and panel updates work.
- The manager sends `update-check` with a batch of stacks. The worker returns `update-check.result` with one result per stack.
- The manager sends `metadata.write` when stack metadata changes. A legacy `autoUpdate` block may still be present in `cetus.json`, but Tasks does not read it. The worker acknowledges with `metadata.written`.
- The manager sends `compose.write` for compose and env edits. The worker validates YAML, snapshots the old compose file, writes atomically, and acknowledges with `compose.written`.
- Worker results and operation status are stored in the manager's SQLite database, not on the worker.

### Manager self-update

The manager stack is a normal stack, so the Update button and an all-stack update task can target the container that runs Cetus. A direct `compose up` from inside that container would kill itself and lose the operation, so Cetus detects its own Compose project and working directory or the manager-role stack identity and uses a detached helper.

```text
manager detects self container -> writes selfupdate:<operationId> row
  -> docker run --rm -d --volumes-from <manager> <manager image> sh
  -> compose pull -> compose up -d --remove-orphans
  -> health gate -> status file
manager restarts -> reconcileSelfUpdates reads the status file -> operation finishes
```

- `initializeSelfInfo` reads the container hostname, Compose project, service, and image reference once at startup.
- The helper tags the current image as `cetus-self-update:<operationId>` before pulling. Rollback retags that backup to the stack image, which also works when the registry manifest is multi-arch. The tag is removed after the operation is reconciled.
- The helper shares the manager's volumes, so the stack directory and data directory are available. It runs the pull, removes the old container, runs `compose up`, and applies the health gate and rollback.
- Removing the old container before `compose up` avoids a fixed `container_name` conflict when the helper runs from a different working path.
- The helper writes `{"status":"success"|"failed","exitCode":...}` under the operations directory. The new manager reconciles the row at startup and every 10 seconds.
- A failed helper start marks the operation failed immediately. A helper that exits without a status file also fails the operation.
- Self-update recreates the manager container. Open log streams and the current browser connection drop, then reconnect after the new container is healthy.

### API

| Route | Scope | Behavior |
|---|---|---|
| `POST /api/stacks/:id/updates/check` | `stacks:read` | Check one stack and return `UpdateCheckResult` |
| `POST /api/updates/check` | `stacks:read` | Sweep every visible stack and return counts plus per-stack results |
| `POST /api/updates/apply` | `updates:apply` | Queue an update for every visible stack with an available image update |
| `GET /api/update-queue` | `stacks:read` | Active and recent manual update queue entries |
| `PUT /api/update-queue/order` | `updates:apply` | Reorder all queued entries |
| `DELETE /api/update-queue/:id` | `updates:apply` | Remove a queued entry before it starts |
| `POST /api/stacks/:id/auto-update/run` | `stacks:deploy` | Start a direct update operation for one stack with the default update config |
| `POST /api/hosts/:id/self-update` | `updates:apply` | Update a worker Cetus build through its detached helper |
| `POST /api/hosts/self-update` | `updates:apply` | Update every online worker running an older supported Cetus build |

The task routes for scheduled updates are owned by [API and MCP](api.md#tasks). `GET /api/dashboard` returns cached update entries in `updates`, `updatesCheckedAt`, failed-check details in `updatesFailed` and `updateFailures` (stack, host, service, image, error, and check time), plus `scheduledTasks` and `nextUpdateTask` when the actor has `tasks:read`. The MCP tools `apply_update` and `apply_all_updates` use the same update operation path. There are no task MCP tools in v1.

## Gotchas & invariants

- `docker buildx` is required for registry digests. Without the plugin the check reports `Registry digest lookup requires the Docker buildx plugin`, and Cetus does not guess an update. The manager and worker images install `docker-cli-buildx` next to the Compose plugin.
- Docker Hub and GHCR limit unauthenticated manifest and layer requests. Remote results are cached for 10 minutes and errors preserve the previous digest for display while marking the service as not having a confirmed update. An update check can still return an error during a rate limit; the UI shows the failed count and per-image details instead of claiming the image is current. Add a credential in Settings > Registries and target the host that runs the stack, or keep a host-level `docker login` where Cetus can read it. A containerized manager must mount the host Docker config for that fallback; otherwise the container home has no login.
- Task update targets and manual queue entries check the cooldown for their host and image registries. Paused entries stay queued while unaffected hosts and registries continue. Direct one-stack updates are still available from the stack page.
- Rollback restores files and images, not application data. A database migration that runs on start is not reversed.
- The health gate polls for at most `healthGraceSeconds`. A service whose healthcheck interval exceeds the grace is informational while running. Any other service still `starting` at the deadline is accepted when it is running and not unhealthy; the operation log names it and the result reports that health checks were still starting. A crashed, restarting, missing, or unhealthy service is rolled back.
- Updates skip services with a `build:` key during a pull because they have no registry tag. A build-only selection runs `docker compose build` instead. Mixed stacks pull only registry services; build and publish local images outside Cetus when you need them on other hosts.
- `compose up` is not given the selected service list during a normal update, so dependencies and sidecars outside `services` are reconciled too. Only the selected services are pulled and health-checked. A runtime dependant recreate adds `--no-deps` and lists only the selected services plus their running dependants.
- An empty or absent `excludeServices` means no exclusions. Excluding every service leaves nothing to update.
- Bulk update skips stacks with a running operation, stacks the key cannot target, stacks with no pending digest update, and stacks whose only pending updates are excluded services. It reports started, queued, and skipped stacks in `BulkUpdateResult`.
- Worker-role Cetus stacks are filtered by `stack.cetus_role`, which is computed from self identity and descriptor/project/directory matching with legacy `cetus-worker` name or project fallback. See [Worker mode](worker.md) for descriptor fields, matching rules, and legacy fallbacks.
- Stack summaries reuse one `docker ps` snapshot and skip container stats. Only the stack detail page reads `docker stats`. Do not add per-stack `docker compose ps` calls back to the list path.
- A scheduled update task with `onlyWhenUpdateAvailable` enabled does not pull when the digest check reports no change, and it narrows the pull to changed services. This keeps a fleet with unchanged images from spending registry pull quota every day.
- After a rate-limit failure the cooldown pauses only update targets and queued entries that share the failed host and registry for the longer of `CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES` (default 2) and the parsed `retry-after`. Short retry-after delays are retried inside the operation first. A failed target waits for the next task run; use a shorter interval or run the task manually after the quota resets.
- Editing `cetus.json` `autoUpdate` no longer changes scheduling. Use the Tasks page or `/api/tasks`; legacy blocks are storage history only.

## Related docs

- [Tasks](tasks.md) - unified schedules, targets, catch-up, concurrency, run history
- [Settings and configuration](settings.md) - bootstrap environment, SQLite settings, registry credentials
- [Worker mode](worker.md) - enrollment, worker protocol, remote capabilities
- [API and MCP](api.md) - task and update routes, scopes, errors, MCP tools
- [Docs index](README.md)
