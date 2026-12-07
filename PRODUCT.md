# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Homelab operators and small teams running roughly 2 to 20 Docker hosts, usually on home networks, VPS instances, or small private infrastructure. They may be a single operator or a small group with scoped roles. Their job is to keep self-hosted Compose services running without adopting a PaaS, a required Postgres and Traefik stack, or a paid platform tier.

## Product Purpose

Cetus is a compose-native fleet control plane. It gives one self-hosted manager for Compose stacks, multiple Docker hosts, logs, image updates, scheduled lifecycle actions, backups, access control, and an API and MCP surface with the same permissions. It exists so an operator can manage a fleet without giving up ownership of the Compose files. Success means the stack folders remain usable outside Cetus, remote hosts are reachable without inbound ports, and the same scoped capability model governs the UI, REST, OpenAPI, and MCP.

## Positioning

Cetus is file-first and free of paid feature gating. Compose folders stay on disk and remain the source of truth; SQLite is only an index. Neighboring products either own Compose content in a database, wrap it in a PaaS model, or reserve security and fleet features for a paid edition. Cetus combines file-first Compose ownership with outbound workers and one scope and target model across every surface, under the MIT license.

## Operating Context

Operators work from a browser against a self-hosted manager container that mounts the Docker socket and the stacks directory. Remote hosts run a worker that dials out over one WebSocket. Maintenance happens around image updates, service restarts, backups, log inspection, and occasional destructive actions such as stopping and removing a stack. AI clients use scoped API keys through MCP and see exactly what those keys allow.

## Capabilities and Constraints

- Compose stacks are folder-owned, with comments, quoting, and ordering preserved. SQLite stores the index, users, settings, operations, audit, and sealed secrets.
- One manager per database. Workers dial out; no inbound worker ports.
- Image update checks use registry digests, with health gates and rollback. Scheduled tasks cover update, start, stop, restart, and down across all stacks or selected stacks; down is selected-stack only and requires acknowledgement.
- Logs, backups, users, invites, OIDC, SMTP, notifications, roles, scoped API keys, audit, OpenAPI, and MCP are part of the same product.
- Distribution is one MIT-licensed container with SQLite. Postgres, Traefik, and a paid tier are not required.
- The product is not a PaaS, does not manage Swarm or Kubernetes, and does not store Compose content as the primary copy.
- Passkeys, TOTP, remote PTY terminals, and a first-party CLI are post-v1 work.

## Brand Commitments

The product name is Cetus. The public tagline is "Compose without the ceremony." The voice is plain, operator-focused, and free of marketing filler. The existing banner and product screenshots under `assets/` are the visual identity assets.

## Evidence on Hand

- `README.md` describes the product, install path, and current feature set.
- `docs/competitive.md` records the Dockge, Dokploy, Portainer, and Cetus comparison as of 2026-11-24.
- `docs/decisions.md` records locked product, architecture, security, and delivery decisions.
- `assets/` contains the banner, logo, and real product screenshots.
- There are no customer testimonials, benchmarks, case studies, or pricing claims to reuse. Do not fabricate them.

## Product Principles

1. Compose files are the product. Every feature must leave the stack folder valid and usable without Cetus.
2. One capability model. UI, REST, OpenAPI, and MCP use the same scopes and targets.
3. Keep the install small and free. One manager container, SQLite, outbound workers, no required Postgres or Traefik, no paid security tier.
4. Optimize for the operator's next action. A focused stack cockpit beats menu breadth.
5. Automate with a safety gate. Updates check digests and health, destructive actions are explicit, and scheduled work is reviewable before it runs.

## Accessibility & Inclusion

The web UI must remain keyboard-operable and pass the repository's automated accessibility checks. No additional product-specific accessibility standard has been confirmed.
