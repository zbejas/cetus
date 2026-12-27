# Settings and configuration

Cetus keeps the process environment small. Runtime settings live in SQLite and are edited at `/settings` by an admin with `settings:write`. The page groups controls under Instance, Access, Integrations, and Operations; the URL carries the active section as `?tab=<id>`.

## Bootstrap environment

These are the only values that must be set outside the database:

| Variable | Default | Purpose |
|---|---|---|
| `CETUS_PORT` | `3000` | API and web listen port |
| `CETUS_HOST` | `0.0.0.0` | Bind address |
| `CETUS_LOCAL_ADDRESS` | none | LAN hostname or IP used for clickable service port links |
| `CETUS_DATA_DIR` | `./data` | SQLite, auth material, operation logs, trash, backups |
| `CETUS_DB_PATH` | `<data>/cetus.db` | SQLite file override |
| `CETUS_AUTH_SECRET` | generated file | Optional better-auth secret override |
| `CETUS_MASTER_KEY` | generated file | Optional master key override |
| `CETUS_MASTER_KEY_FILE` | `<data>/master.key` | Master key file path |
| `CETUS_ADMIN_EMAIL` | none | Required to seed the first admin when the user table is empty |
| `CETUS_ADMIN_PASSWORD` | none | Required to seed the first admin when the user table is empty |
| `CETUS_MODE` | `manager` | `manager` or `worker` |
| `CETUS_WORKER_SNAPSHOT_MS` | `15000` | Worker snapshot and heartbeat loop interval in milliseconds, minimum `5000`, maximum `2147483647`; invalid or out-of-range values fall back to the default |
| `CETUS_WORKER_STATS_MS` | `30000` | Worker stats sampler interval in milliseconds, minimum `10000`, maximum `2147483647`; invalid or out-of-range values fall back to the default |
| `CETUS_ALLOW_STACKS_DIR_CHANGE` | `false` | Set `true` to unlock the stacks directory when Docker is detected |
| `CETUS_BACKUP_ENABLED` | `true` | Set `false` to disable the daily local backup |
| `CETUS_BACKUP_CRON` | `0 3 * * *` | Five-field backup schedule |
| `CETUS_BACKUP_TIMEZONE` | server timezone | Timezone for the backup cron |
| `CETUS_BACKUP_KEEP` | `11` | Complete backups to retain |
| `CETUS_UPDATE_CHECK_ENABLED` | `true` | Set `false` to disable registry update sweeps |
| `CETUS_TASK_CONCURRENCY` | `2` | Maximum concurrent update targets in task runs, clamped to 1-8 |
| `CETUS_SELF_PROJECT` | none | Compose project name that identifies the manager stack for lifecycle exclusion when Docker self-inspection is unavailable. Production fails closed until detection or this value is set |
| `CETUS_UPDATE_QUEUE_CONCURRENCY` | `1` | Maximum manual update queue entries running at once, clamped to 1-8 |
| `CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES` | `2` | Pause update targets and queued updates that share a rate-limited host and registry, clamped to 1-1440. Short `retry-after` delays retry inside the operation first |
| `CETUS_OPERATION_RETENTION_DAYS` | `30` | Finished operation rows and their log files older than this are pruned daily |
| `CETUS_SNAPSHOT_KEEP` | `20` | Newest snapshot files kept per stack on local disks and workers, clamped to 1-200 |
| `CETUS_AUDIT_RETENTION_DAYS` | `90` | Audit rows older than this are pruned daily |
| `CETUS_NOTIFICATION_RETENTION_DAYS` | `30` | Notification delivery rows older than this are pruned daily |

`CETUS_PUBLIC_URL`, `CETUS_STACKS_DIR`, and `CETUS_TRUST_PROXY` are first-boot fallbacks. Once saved in Settings, the database value wins.

## Database settings

| Setting | Key | Effect |
|---|---|---|
| Public URL | `settings.publicUrl` | Links, worker enrollment URL, auth issuer on next start |
| Stacks directory | `settings.stacksDir` | Local Compose scan root |
| Allowed origins | `settings.allowedOrigins` | Extra CORS and auth origins |
| Trust proxy | `settings.trustProxy` | Honors forwarding headers for audit IPs and Better Auth client IP rate limiting |

Schedules are not settings. A legacy `settings.autoUpdate` row may remain after the one-time Tasks migration, but it is not read. See [Tasks](tasks.md) for schedules and migration.

## Users and access

User provisioning is handled at `/settings` on the Users & invites tab by an admin with `users:write`. The page can:

- Create an account with a name, email, role, and temporary password.
- Create a one-time invite link. Cetus stores only a SHA-256 hash of the invite token; the link is shown once and expires after seven days. It opens at `/invite/:token`, where the invitee sets a name and password. No email service is required, so the admin copies the link into chat or email.
- Change a user's name and role, reset a password, and remove an account.
- Revoke a pending invite.
- Grant a non-admin account access to selected hosts, host groups, and stacks. The Users & invites list shows Full fleet or Limited with a grant summary; the edit dialog includes a grant picker.

Grants are a union allow-list stored per user in `user_grant`. No grant row or three empty lists means full fleet access. Any host, group, or stack grant restricts the user to the union of explicit hosts, hosts currently in granted groups, explicit stacks, and every stack on an allowed host. Group membership resolves live. Admin accounts bypass grants and the edit dialog locks the grant controls for admins.

Grant changes apply to host and stack lists, actions, group actions, log sources and streams, dashboard data, audit visibility, operations, the update queue, and tasks. Task runs resolve with the creator's live grants; a missing creator resolves no targets. Changing grants requires `grants:write`, which only the admin role includes. See [Host groups](host-groups.md) for the complete access model.

The API enforces the same rules:

| Method | Path | Scope | Behavior |
|---|---|---|---|
| `GET` | `/api/users` | `users:read` | List accounts with a `grants` summary |
| `PUT` | `/api/users/:id/grants` | `grants:write` | Replace grants with `hostIds`, `stackIds`, and `groupIds`; all empty restores full fleet access |
| `POST` | `/api/users` | `users:write` | Create an account with a password |
| `PATCH` | `/api/users/:id` | `users:write` | Update name, role, or password |
| `DELETE` | `/api/users/:id` | `users:write` | Remove an account |
| `GET` | `/api/invites` | `users:read` | List pending invites |
| `POST` | `/api/invites` | `users:write` | Create a one-time invite link |
| `DELETE` | `/api/invites/:id` | `users:write` | Revoke an invite |
| `GET` | `/api/invites/:token` | public | Validate an invite |
| `POST` | `/api/invites/:token/accept` | public | Create the invited account |

Grant validation returns `404 user_not_found`, `422 grant_host_invalid`, `422 grant_stack_invalid`, `422 grant_host_unknown`, `422 grant_stack_unknown`, or `422 group_unknown`. Saving grants writes audit `user.grants`.

Cetus refuses to remove the last admin or let an admin remove their own account. Admins cannot change their own role from the Users & invites tab; another admin must do it. Resetting another user's password signs out their active sessions.

## API keys

The API keys tab creates, lists, revokes, and deletes keys. A new key picks scopes and optional targets: comma-separated host ids and stack ids plus a host group checkbox list. Leaving every target blank allows every target.

Host group targets are stored in `api_key.group_ids` and returned as `groupIds`. On each request they expand live to the hosts currently in those groups and union with explicit `hostIds`; `stackIds` remains a separate AND restriction when present. Moving a host between groups changes key access immediately without editing the key. Unknown group ids return `422 group_unknown`. Key creation audit metadata includes `groupIds`. See [API and MCP](api.md) for the `/api/keys` routes and [Host groups](host-groups.md) for the target model.

## Image updates

Cetus checks image digests and runs update operations from Tasks. A task owns its schedule, target stacks, timezone, health gate, rollback, update-label handling, and service exclusions. Settings has no update schedule. See [Tasks](tasks.md) for the task model and [Updates](updates.md) for the registry and execution path.

Registry credentials are the update-related settings that remain in this page. They are under the Registries tab.

## Registry credentials

The Registries tab stores registry logins for image pulls and update checks on the manager and selected workers. Each credential has a registry host, username, password or access token, and one or more host targets or host group targets.

- Docker Hub, GHCR, and generic hostnames are accepted. Docker Hub aliases normalize to `https://index.docker.io/v1/`.
- The secret is sealed with AES-256-GCM using the instance master key. API responses return the registry, username, host and group target ids, group metadata, the current effective host list, and timestamps, never the secret.
- Host group targets expand live to the hosts currently in those groups. The effective host set is the union of explicit hosts and group hosts; the Targets column shows the selected groups and those effective hosts. Editing targets does not rewrite stored group ids.
- Editing with an empty secret keeps the saved value. A new credential requires a secret.
- At least one host or group target is required (`registry_hosts_required`).
- An enabled credential may target each effective host once per registry. A second enabled credential for the same registry and effective host is rejected with `registry_host_conflict`. Creating a credential that overlaps through a group is rejected the same way.
- Pausing a credential removes it from every host config without deleting the record.
- Saving or deleting a credential, moving a host between groups, or deleting a host group rewrites the manager's Docker config, pushes a fresh config to connected workers, and clears the in-memory remote digest cache. A credential can end up with no effective hosts after a group delete; it remains stored without matching hosts.

The manager writes `<data>/docker/config.json` with mode `0600` and sets `DOCKER_CONFIG` for its own Docker commands. A worker writes the matching file under `<worker data>/docker/config.json`, also `0600`, and uses it until the manager sends a replacement. The file contains base64 credentials, not sealed values. Both sides merge a visible host `~/.docker/config.json` (or `CETUS_HOST_DOCKER_CONFIG` on the manager) under the Cetus credentials, so a host-level `docker login` is used when no Cetus credential wins.

| Method | Path | Scope | Behavior |
|---|---|---|---|
| `GET` | `/api/registries` | `settings:read` | List credentials without secrets, including raw ids, groups, and effective hosts |
| `POST` | `/api/registries` | `settings:write` | Create a credential with `hostIds` and/or `groupIds` |
| `PATCH` | `/api/registries/:id` | `settings:write` | Update registry, username, secret, host or group targets, or enabled state |
| `DELETE` | `/api/registries/:id` | `settings:write` | Delete a credential |

Instance-restricted API keys and users cannot manage registry credentials. Validation returns `422 registry_hosts_required`, `422 registry_hosts_invalid`, `422 registry_host_unknown`, `422 group_unknown`, or `422 registry_host_conflict`. Audit rows record `registry.create`, `registry.update`, and `registry.delete` with the registry, host ids, and group ids, never the secret.

## Appearance

Glacier is the built-in palette. The Appearance tab stores an optional per-user palette override in `user_preference.palette` and grouped-view layout state in `user_preference.ui`, so each account can keep its palette, Stacks Flat/Grouped choice, and collapsed groups independently.

- Palette ids are Abyss, Iris, Kelp, Glacier, Bloom, and Ember. Clearing the choice returns the account to the instance default, Glacier unless configured otherwise.
- UI preference keys: `stacksGrouped` (boolean, default true), `collapsedStackGroups`, `collapsedOverviewGroups`, and `collapsedHostGroups` (string arrays of group ids, default empty). Collapsed groups and the Stacks layout toggle are saved when changed in the UI.
- Group color dots use their own fixed color tokens and do not change with the palette. See [Host groups](host-groups.md).

`GET /api/me` returns `preferences: { "palette": "<id>" | null, "ui": { ... } }`. `PUT /api/preferences` requires a signed-in user session (API keys cannot change user preferences) and accepts either field or both:

```json
{
  "palette": "glacier",
  "ui": {
    "stacksGrouped": false,
    "collapsedStackGroups": ["<group-id>"],
    "collapsedOverviewGroups": [],
    "collapsedHostGroups": []
  }
}
```

`palette: null` clears the personal override. A `ui` patch merges into the stored object; `stacksGrouped` must be a boolean and each collapsed list must be a list of strings. Invalid UI values return `422 invalid_ui_preferences`; an unknown palette returns `422 invalid_palette`. The response includes `preference`, `palette`, `defaultPalette`, and `ui`. Palette and UI changes write audit `preferences.palette` and `preferences.ui`. The login and invite pages apply the last palette used in that browser so pre-auth screens do not flash the wrong accent.

## Authentication

The Authentication tab configures one generic OpenID Connect provider. Password sign-in always remains available as the local break-glass path.

| Setting | Behavior |
|---|---|
| Enable OIDC | Shows the single sign-on button on the login page |
| Button name | Label for the provider button |
| Discovery URL | OpenID configuration document, for example `https://id.example.com/.well-known/openid-configuration` |
| Client ID / secret | OAuth client credentials. The secret is sealed with AES-256-GCM using the instance master key and is never returned to the browser |
| Scopes | Defaults to `openid profile email` |
| Auto-provision | Creates a local account on first successful OIDC sign-in |
| Default role | Role for newly provisioned OIDC accounts |
| Allowed email domains | Optional allowlist for new OIDC accounts |

Register the callback URL shown in the tab with the provider. It is `<publicUrl>/api/auth/callback/oidc`. OIDC provider configuration is read when better-auth starts, so changing these values requires a manager restart. The tab shows a restart banner until the saved values are active. Existing local accounts can link to the provider when the email matches.

`GET /api/auth-config` is public and returns only whether password sign-in is available and the active OIDC button name. The client secret is never exposed.

## Mail

The Mail tab configures outgoing SMTP for invite emails, email notification channels, and test messages.

- Host, port, implicit TLS, username, and password.
- Sender name and sender email.
- The SMTP password is sealed with the instance master key.
- Send test sends a message to the signed-in admin's email.

SMTP changes apply immediately. Failed tests return the transport error in the API response. `POST /api/settings/smtp/test` sends the test to the signed-in admin and requires `settings:write`.

## Notifications

The Notifications tab manages delivery channels and shows the last 30 delivery attempts.

| Channel | Configuration |
|---|---|
| Email | One or more recipients. Uses the Mail tab SMTP transport |
| ntfy | Server URL, topic, and optional access token |
| Webhook | URL and optional bearer token. Cetus posts JSON with `event`, `title`, `message`, `stackId`, `stackName`, and `hostId` |

Each channel can subscribe to `operation.failed`, `operation.success`, and `operation.cancelled`. Leaving every event unchecked subscribes the channel to all events. Access tokens are sealed with the instance master key.

Cetus sends an alert when a deploy, update, lifecycle, or worker operation finishes. The test button sends a sample through the same delivery path. Every attempt is written to `notification_delivery` with `sent` or `failed` and the transport error.

The notification API uses `notifications:read` and `notifications:write`:

| Method | Path | Behavior |
|---|---|---|
| `GET` | `/api/notifications/channels` | List channels |
| `POST` | `/api/notifications/channels` | Create a channel |
| `PATCH` | `/api/notifications/channels/:id` | Update a channel |
| `DELETE` | `/api/notifications/channels/:id` | Remove a channel |
| `POST` | `/api/notifications/channels/:id/test` | Send a test |
| `GET` | `/api/notifications/deliveries` | Recent delivery log |

## Backups

The Backup tab lists local backups, runs one on demand, downloads an archive, and stages a restore. The schedule and retention are bootstrap values, not Settings fields. See [Backups](backups.md) for archive contents, the restore flow, and the restart boundary.

## Docker path lock

When Docker is detected, the stacks directory is locked to its boot value. This prevents a saved path from pointing outside the mounted `/opt/stacks` tree. Set `CETUS_ALLOW_STACKS_DIR_CHANGE=true` to unlock it. Settings are read before auth is created, so a public URL saved in the UI is the auth issuer after the next restart even when `CETUS_PUBLIC_URL` is absent. On a brand-new database with no saved public URL, Cetus accepts the request's own origin so you can sign in on a LAN address and set the public URL. That bootstrap exception ends as soon as the setting is saved.

## API

`GET /api/settings` requires `settings:read`. `PUT /api/settings` requires `settings:write` and accepts any subset of:

```json
{
  "publicUrl": "https://cetus.example.com",
  "stacksDir": "/opt/stacks",
  "allowedOrigins": ["https://cetus.example.com"],
  "trustProxy": true,
  "oidc": {
    "enabled": true,
    "name": "Sign in with Pocket ID",
    "discoveryUrl": "https://id.example.com/.well-known/openid-configuration",
    "clientId": "cetus",
    "scopes": ["openid", "profile", "email"],
    "autoProvision": true,
    "defaultRole": "viewer",
    "allowedDomains": ["example.com"]
  },
  "smtp": {
    "enabled": true,
    "host": "smtp.example.com",
    "port": 587,
    "secure": false,
    "username": "cetus@example.com",
    "fromName": "Cetus",
    "fromEmail": "cetus@example.com"
  }
}
```

The response includes `changed`, `reindexRequired`, and the normalized settings object. A stacks-directory change does not delete existing rows until a folder scan reindexes them. Task schedules are managed through `/api/tasks`, not `PUT /api/settings`.

## Restart boundaries

- Changing the public URL updates links immediately, but the better-auth issuer is fixed at process start. Restart to apply it.
- OIDC provider configuration is fixed at process start. Save the form, then restart the manager to apply it.
- SMTP and notification channel changes apply immediately.
- Registry credential changes, host group assignment changes, and host group deletion rewrite the Docker config and resync connected workers immediately. A worker that is offline receives the latest config on reconnect.
- User grants, key targets, and UI preferences apply immediately. Grant-based visibility updates on the next request.
- Allowed origins update Cetus origin checks immediately. Restart if a proxy or auth provider still rejects a new origin.
- Trust proxy applies immediately to audit IP capture and the Better Auth client IP rate-limit key. Cetus injects a trusted client IP header for Better Auth after resolving the forwarding headers or socket address.
- Port, bind address, data directory, database path, and secret files are bootstrap-only.
- Worker cadence variables `CETUS_WORKER_SNAPSHOT_MS` and `CETUS_WORKER_STATS_MS` are read when the worker starts. Restart the worker to apply changes.
- User passwords, API keys, hosts, stacks, host groups, operations, and audit rows already live in SQLite.
- Host renames apply immediately. Existing host ids and slugs stay unchanged.

## Related docs

- [Architecture](architecture.md) - request flow, auth, and data ownership
- [Host groups](host-groups.md) - host groups, grouped views, group targets, and access model
- [Tasks](tasks.md) - schedules, targets, run history, migration
- [API and MCP](api.md) - REST conventions, OpenAPI, and scopes
- [Backups](backups.md) - backup contents and restore
- [Development](development.md) - local setup and test gates
- [Worker mode](worker.md) - worker enrollment and remote hosts
- [Releases](releases.md) - versioning and publishing
- [Docs index](README.md) - documentation map
