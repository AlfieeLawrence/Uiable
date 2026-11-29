---
title: Alerts
description: Email, Telegram, webhook, Discord, ntfy; quiet mode and history.
order: 31
slug: alerts
---

# Alerts

Settings → Alerts. Channels: **email**, **Telegram**, **webhook**, **Discord**, **ntfy**. Each channel has a **Test** button.

- Threshold rules for CPU, memory, disk, temperature, container-down
- **Quiet mode** doubles cooldown after each fire until the condition recovers
- **Alert history** lists recent fires in the UI (`alerts-history.jsonl`)

## Extra events

In addition to CPU, memory, disk, temperature and container-down, the 60-second loop (and a few hooks) can fire:

- Degraded RAID (`/proc/mdstat` arrays with `_`, or a ZFS pool not ONLINE)
- Failed ZFS scrub (`zpool status`)
- Backup failure (from the backup runner; `lastStatus=failed`)
- Self-update success or failure (status file after a detached or source apply)
- Brute-force logins (the address hit the 10-failures-in-15-minutes limit)
- fail2ban ban spike (if `fail2ban-client` is on the host)
- Expiring Let's Encrypt certificates under `/etc/letsencrypt/live` (default: 21 days)
- Container unhealthy health-check or a restart loop

Each has a toggle under **Settings → Alerts**. The existing per-key cooldown still applies. Events are listed at `GET /api/alerts/events` and acknowledged with `POST /api/alerts/events/:id/ack` or `POST /api/alerts/acknowledge` (see [Connect API](connect.md)).
