# Cetus decision log

- **As of:** 2026-12-27
- **Scope:** product, architecture, security, and delivery decisions locked during planning
- **Status:** decisions are binding for v1 unless a later entry supersedes them

## Product

| # | Decision | Rationale |
|---|---|---|
| P1 | Name is Cetus | Whale-adjacent, short, fits Docker without copying Dockge. |
| P2 | Target user is a homelab operator with 2 to 20 Docker hosts | The first deployment is five LXCs, one manager and four workers. |
| P3 | Compose is the product's center of gravity | The operator wants simple Compose files, not a PaaS or a Kubernetes console. |
| P4 | Compose files live at `/opt/stacks/<stack>/` and must work without Cetus | No lock-in. Files are the source of truth. |
| P5 | Metadata lives in an optional `cetus.json` sidecar | Portable, visible, and never required to run a stack. |
| P6 | Snapshots live in `.cetus/snapshots` inside the stack | History travels with the stack and survives Cetus removal. |
| P7 | Stacks are organized by a flat list with tags, favorites, host chips, and filters | Matches the unified fleet view. No nested folder hierarchy in v1. |
| P8 | The stack page is an overview-first cockpit with editor takeover | Runtime work is daily. Editing is periodic and needs full width. |
| P9 | The stack page keeps one bottom dock for logs, terminal, events, and stats | One visual context, no top-level tab routes. |
| P10 | Multi-host is a unified list with host chips, not a host switcher | The operator wants one fleet view. |
| P11 | Vocabulary is hosts, stacks, services | Docker-native and familiar. |
| P12 | Mobile gets full parity, using sheets and full-screen editors | Operator requested it explicitly. |
| P13 | English only in v1, with strings externalized | Avoids translation workflow scope while keeping the door open. |
| P14 | Host groups are manager-side metadata for organizing hosts by location or segment: one group per host including the local manager, with Ungrouped as the derived fallback and no worker protocol or host file change | Gives the fleet a shared vocabulary for locations and segments without adding a second infrastructure layer. |
| P15 | Grouped fleet views default when any named group exists, with a persisted Flat/Grouped toggle on Stacks and persisted collapse state on Overview, Stacks, and Hosts; zero named groups keep the existing flat views | Reuses the unified fleet lists while letting grouped fleets switch back to flat. |
| P16 | Search or jump includes containers from `/api/logs/sources`, respects actor access, and opens the Logs deep link | Shortens the path from fleet search to a container's live logs. |
| P17 | Host display names are manager-owned after enrollment: the Add worker name is stored on the enrollment token, any host including the local manager can be renamed from the UI, REST, or MCP, the slug stays stable, duplicate names are allowed, and `CETUS_WORKER_NAME` is only an optional legacy fallback | Operators can label hosts without editing worker Compose files or restarting containers; host id and slug remain stable identity. |

## Architecture

| # | Decision | Rationale |
|---|---|---|
| A1 | Bun runtime | Native SQLite, fast startup, built-in PTY, single toolchain. |
| A2 | Elysia backend | Typed routes, OpenAPI, WebSocket, Eden client. |
| A3 | React 19, Vite, TanStack Router and Query, Tailwind v4 | Best ecosystem for the editor, terminal, charts, and complex UI states. |
| A4 | SQLite only, Drizzle ORM, WAL mode | One file, no external service, enough for the target scale. |
| A5 | One image, `manager` and `worker` modes | Simple packaging and version alignment. |
| A6 | Manager also manages its own Docker through a local host adapter | One uniform inventory. The manager host is also a managed host. |
| A7 | Workers dial out over WebSocket | No inbound ports on managed hosts. |
| A8 | Manager is single, no HA in v1 | Avoids distributed coordination and split-brain scope. |
| A9 | Docker Engine API for inventory, events, stats, and df | Efficient and streaming. |
| A10 | `docker compose` CLI for Compose actions | Correct profiles, includes, extends, build, and removal semantics. |
| A11 | Bun.Terminal for PTY sessions | No native `node-pty` build dependency. Verified on Bun 1.4.2 at planning time. |
| A12 | Operations are first-class rows with phases and logs | Progress, retries, audit, and idempotency. |
| A13 | Browser realtime uses a single-use WebSocket ticket | Works with cookie auth and avoids long-lived tokens in URLs. |
| A14 | Monorepo with `apps/web`, `apps/server`, and shared packages | Clear ownership and shared protocol types. |

## Security and access

| # | Decision | Rationale |
|---|---|---|
| S1 | better-auth for users, sessions, and OIDC; passkeys and TOTP are post-v1 | Mature plugin set, fewer custom auth bugs. |
| S2 | Invite-only accounts, no public signup | Self-hosted control plane, small trusted user set. |
| S3 | Roles are admin, operator, viewer | Simple baseline that covers the use case. |
| S4 | Grants narrow a user to specific hosts and stacks | Needed for scoped operators and clients. |
| S5 | API keys are resource + action + optional target | Matches the operator's request and MCP needs. |
| S6 | MCP keys are API keys with an `mcp` audience and MCP scopes | One key system, one audit trail. |
| S7 | MCP exposes the shipped API surface through scopes, including container exec when granted | The operator asked for everything, but scoped. Destructive actions still require confirm. |
| S8 | Full mutation audit with CSV and JSON export and configurable retention | Required for RBAC and shared access to be trustworthy. |
| S9 | Master key file at `data/master.key` with env override | Works in containers and supports orchestrated secrets. |
| S10 | AES-256-GCM for secrets at rest | Standard authenticated encryption. |
| S11 | Worker enrollment uses a short-lived one-time token plus pinned TLS | No inbound ports, no shared long-lived password. |
| S12 | Host shell is not shipped | It requires a privileged worker and is a real host boundary. |
| S13 | Docker rootful only in v1, detect and warn on rootless and Podman | Keeps the support matrix honest. |
| S14 | Destructive stack delete moves the directory to trash | File safety and recoverability. |
| S15 | API keys, registry credentials, and user grants support live host group targets. Key host access is the union of explicit hosts and current group hosts with stack targets as an AND restriction; registry credentials expand effective hosts live and resync auth; user grants are a union allow-list that restricts only when present, with admin bypass and admin-only `grants:write` | Group membership changes often; targets should follow membership without editing every key, credential, or user. |
| S16 | Host group management and actions, host group assignment, API key creation, and registry credential changes are audited with group scope ids | Shared group-scoped access needs a reviewable trail in the audit log. |

## Operations

| # | Decision | Rationale |
|---|---|---|
| O1 | Logs are live with a 2000-line ring per container, no persistence | Keeps the install light and avoids a log database. |
| O2 | Metrics are sampled every 10 seconds and kept for 24 hours, with 1-minute SQLite rollups | Useful history without a time-series database. |
| O3 | Docker events are kept in a 10,000-event ring per host and merged with audit | Useful activity feed without unbounded storage. |
| O4 | Health uses Docker health plus optional HTTP and TCP probes | Covers both container and application health. |
| O5 | One Tasks model owns every stack schedule: update, start, stop, restart, and down | One reviewable target, timezone, and options surface. The former fleet default and stack overrides are migrated once and then ignored. |
| O6 | Failed updates roll back to previous image IDs and alert | Safer than leaving a broken stack running. |
| O7 | Update checks run 15 seconds after boot and every 6 hours, with a one-hour cache guard per stack | Timely without hammering registries on restarts. |
| O8 | Private registries use host Docker config plus encrypted overrides | Works with existing credentials and supports exceptions. |
| O9 | Notifications are per-user with admin defaults | Multi-user routing without a single global firehose. |
| O10 | Channels are ntfy, SMTP, Discord, Slack, Telegram, and generic webhook | Covers the operator's requested set. |
| O11 | Backup is local scheduled plus download and restore | Simple, inspectable, no cloud dependency. |
| O12 | System df is included; guided prune is post-v1 | Prune needs its own preview and confirmation surface. |
| O13 | Standalone containers are inventoried and read-only | The operator wants edits limited to containers and stacks that Cetus owns. Keeps Compose primary and avoids lifecycle changes outside the stack directory. |
| O14 | The Cetus worker stack is hidden from fleet lists, sweeps, and bulk updates | Keeps routine fleet views and bulk actions from touching worker infrastructure. Update tasks can still target it through the worker self-update path. |
| O15 | Remote stack files use explicit `compose.write` and delete messages with base hash checks | Worker remains the source of truth, and stale edits are rejected instead of overwriting. |
| O16 | Docker prune and resource removal are exposed with explicit confirmation and audit | Operators can reclaim space from the UI; destructive actions use scoped, structured commands instead of a shell. |
| O17 | Task targets are `all` with live resolution and exclusions, or `selected` with exact stack ids | All-stack tasks pick up new stacks without editing. Selected tasks are predictable and can narrow services per stack. |
| O18 | A once task missed while offline runs once on the next boot; a recurring task records the miss and waits for the next occurrence | One-time work should not be lost. Recurring work should not stampede the fleet after downtime. |
| O19 | Down is selected-stack only, requires acknowledgement, and runs `compose down --remove-orphans` | Removes containers and project networks, keeps volumes and stack files, and keeps Cetus from removing itself. |
| O20 | Lifecycle tasks exclude Cetus manager and worker stacks; update tasks may target them through detached self-update | Stopping the manager from its own operation kills the scheduler. The detached helper makes image updates safe. |
| O21 | `tasks:read` is in the viewer role; `tasks:write` is in the operator role; the UI hides write actions without it | Scheduling is an operational action, not a settings or identity privilege. |
| O22 | Legacy schedule migration is one-time, marked by `tasks.migratedAt`, with a stored `tasks.migrationReport` | No repeated imports, visible skipped entries, and no silent second schedule model. |
| O23 | Update targets are concurrent up to `CETUS_TASK_CONCURRENCY`; lifecycle targets are sequential; runs keep 30 days and the newest 200 per task | Bounds pull bursts and disk growth while keeping enough history to inspect failures. |
| O24 | Tasks do not run shell commands or chain actions in v1, and there are no task MCP tools in v1 | Keeps the action set structured, auditable, and aligned with the existing operation model. |
| O25 | Group actions run server-side for start, stop, restart, and update on a named group or Ungrouped: scope checks and key/grant filtering apply, offline hosts and stacks with running operations skip, Cetus stacks are excluded, update reuses the persistent update queue, lifecycle dispatches per-stack operations, stop requires UI confirmation, and each action writes `hostgroup.action` | One safe action surface per group without duplicating stack operation logic. |
| O26 | Tasks can target multiple host groups plus Ungrouped with live resolution, stack exclusions, and down remaining selected-only. `task_group` rows cascade on group delete. Restricted keys cannot create or see all-stack or group tasks; restricted user tasks resolve with the creator's live grants at run time and a missing creator resolves no targets. Update group tasks include Cetus stacks through self-update; lifecycle tasks exclude Cetus stacks | Combines location-based fleet automation with the existing safety and ownership rules. |
| O27 | Cetus manager and worker stacks are identified by runtime self-descriptor and persisted `stack.cetus_role`, not solely by the literal `cetus-worker` name or project. Worker descriptors travel in `hello` and `snapshot` host info with role, container ID, Compose project, service, working directory, and image reference. Classification matches container ID, project name, or working directory, with cached `CETUS_MODE` marker and legacy `cetus-worker` fallbacks for older workers; image strings alone never classify a stack. Duplicate project names on one host classify only one winner: service container ID match, then normalized working directory, then stack name or directory basename tie-break, and worker self-update lookup uses that winner. Worker `hello` preserves existing roles when snapshot, compose/env, or local-file evidence is missing while still applying positive descriptor matches; authoritative data clears stale roles. Worker-role rows remain indexed for self-update but are hidden from fleet lists, sweeps, update queues, bulk updates, and group actions; manager-role and worker-role stacks are protected from lifecycle actions and group actions | Stack directories and project names are user choices, custom image tags and registries vary, and detection must survive stopped stacks, offline workers, restarts, and renames without hiding unrelated stacks that happen to use the Cetus image. |
| O28 | Worker and manager Docker inventory helpers are TTL-cached with single-flight coalescing and cache only successful results: Docker info and system df for 5 minutes, images, volumes, networks, and disk usage for 60 seconds, with the manager container cache kept at 1.5 seconds and worker snapshots still forcing a fresh container read. Worker snapshot and heartbeat triggers share one loop with 15 second default cadence (`CETUS_WORKER_SNAPSHOT_MS`, minimum 5000, maximum 2147483647), stats sample every 30 seconds by default (`CETUS_WORKER_STATS_MS`, minimum 10000, maximum 2147483647) after one startup refresh, invalid or out-of-range cadence values fall back to the default, and overlapping snapshot triggers collapse into one running snapshot plus at most one follow-up. Successful worker and local manager mutations invalidate all inventory caches with generation guards against stale in-flight loads; failed mutations do not invalidate | Repeated Docker CLI and daemon invocations burn CPU on small hosts. TTLs keep stack and container status fresh at the snapshot cadence, keep stats usable, and clear stale inventory immediately after successful actions without caching transient failures. |

## Delivery

| # | Decision | Rationale |
|---|---|---|
| D1 | Build a working vertical slice first | Proves the core flow before breadth. |
| D2 | First slice is one local host: auth, stacks, editor, deploy, logs, Docker inventory, UI shell | End-to-end value with the least coordination. |
| D3 | Workers come after the local slice and platform security | The protocol needs stable operations and auth. |
| D4 | Updates, health, and alerts come after workers | They depend on fleet state. |
| D5 | MCP and public API polish come after the core flows | The same capability layer is reused. |
| D6 | Testing is unit, real Docker integration, Playwright E2E, and visual regression | Matches the requested quality bar. |
| D7 | CI gates: lint, typecheck, unit, integration, E2E, visual, build | No milestone closes on manual confidence alone. |
| D8 | License is MIT | Permissive, familiar, and compatible with the current dependency set. |
| D9 | No Dockge code is reused | Clean-room implementation. Dockge is product inspiration only. |
| D10 | Non-goals are enforced in v1: no Kubernetes, Swarm, PaaS builds, Postgres, or Traefik requirement | Protects the compose-first promise. |

> Current implementation: unit tests, Playwright E2E, and a local visual and accessibility suite are live. CI runs typecheck, unit tests, web build, and a container build. Lint, Docker integration, CI E2E, and CI visual gates are not implemented yet.

## Superseded decisions

The former fleet-default plus stack-override auto-update schedule model is superseded by O5 and O17-O24. Legacy `settings.autoUpdate` and `cetus.json` `autoUpdate` values are migration input only; they are not read after the Tasks migration. The update execution, health gate, rollback, and registry decisions O6-O8 remain current.

O14's literal `cetus-worker` name assumption is replaced by O27. Worker-role stacks remain hidden from fleet lists, sweeps, and bulk updates, and update tasks still reach them through the self-update path.

P7 and P10 described flat-only unified views before host groups existed. P14 and P15 refine them: stacks and hosts remain one unified fleet view, with optional host groups that turn on grouped views and a persisted Flat/Grouped toggle on Stacks; zero named groups keep the flat layout. The original flat-list wording stays as historical context.

S4 grants are implemented in S15 and [Host groups](host-groups.md): user grants are a union allow-list of hosts, groups, and stacks that restricts only when present, with admin bypass and `grants:write` limited to the admin role. The original S4 wording stays as historical context.

## Related docs

- [Host groups](host-groups.md)
- [Tasks](tasks.md)
- [Updates](updates.md)
- [Competitive comparison](competitive.md)
- [Docs index](README.md)
