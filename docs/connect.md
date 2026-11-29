---
title: Uiable Connect
description: Desktop/mobile companion for SSH, SFTP, tunnels, and remote install.
order: 80
slug: connect
---

# Uiable Connect

[Uiable Connect](https://github.com/AlfieeLawrence/Uiable-Connect) is the companion app (Windows, macOS, Linux/Docker, iOS/Android sideload).

- Save SSH / Telnet / serial connections
- Terminal, SFTP, port forwards
- Open this dashboard through an SSH tunnel
- Install or update Uiable on a server over SSH

Full guides: [Connect documentation](https://github.com/AlfieeLawrence/Uiable-Connect/tree/main/docs) · machine index [`manifest.json`](https://github.com/AlfieeLawrence/Uiable-Connect/blob/main/docs/manifest.json)

## Dashboard API for Connect

Connect talks to a running Uiable over the tunneled HTTP API with a session cookie or an **admin** API token (`Authorization: Bearer uk_…`). Read-scoped tokens may only call GET. The endpoints below are the contract for stacks, images, container recreate, and alerts.

### Stacks

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/stacks` | Managed stacks in the stacks directory, plus **`discovered`**: compose projects found from container labels (`com.docker.compose.project`) that are not in that directory. Each item has `name`, `state.running`, `state.total`. Discovered items also have `path`, `configFiles`, `discovered: true`. |
| GET | `/api/stacks/:name` | YAML, meta and `docker compose ps` status for a managed stack. |
| POST | `/api/stacks` | Create (body: `name`, `yaml`). Privileged / host-namespace / sensitive-bind YAML is **admin-only**; operators may create stacks that pass the server-side check. |
| POST | `/api/stacks/:name/:action` | `up`, `down`, `pull`, `restart`, … — starts a job (`{ ok, job }`). |
| GET | `/api/stacks/:name/logs` | Recent compose logs. |

### Images

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/docker/images` | `{ images: [ { Id, RepoTags, Size, Created, Containers } ] }` |
| POST | `/api/docker/images/pull` | Body `{ ref }` (for example `nginx:alpine`). Starts a job. Operator or admin. |
| DELETE | `/api/docker/images/:id` | Remove an image. |

### Recreate

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/docker/containers/:id/recreate` | Pulls (unless `pull: false`) and recreates the container with the same settings. Optional `env` object (or `KEY=value` array) replaces/merges environment variables. Privileged / host-namespace / sensitive-bind inspect is admin-only, same as stacks. Returns `{ ok, job }`. |

### Alerts: list and acknowledge

These exist so Connect can show and clear alerts. The `/api/alerts` router is **admin** (or an admin-role token).

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/alerts/events` | `{ events, unacked }`. Each event: `id` (`alrt_…`), `t`, `key`, `title`, `body`, `results`, `acked`, `ackedAt`, `ackedBy`. Query `limit` (default 50, max 200) and `acked=0` or `acked=1`. |
| GET | `/api/alerts/history` | Same event objects (older name, kept for compatibility). |
| POST | `/api/alerts/events/:id/ack` | Acknowledge one event. 404 if it is missing or already acked. |
| POST | `/api/alerts/events/ack` | Body `{ ids: ["alrt_…"] }` or `{ all: true }`. |
| POST | `/api/alerts/acknowledge` | Alias of `/events/ack` for Connect. |

`GET /api/health` stays unauthenticated (`{ ok, ts }`) for post-update health-checks.
