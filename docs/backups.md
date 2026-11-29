---
title: Backups
description: Restic/rsync profiles with secrets stored outside backups.json.
order: 32
slug: backups
---

# Backups

**Backups** app: restic (preferred) or rsync profiles. Destinations and schedules live in `backups.json`. Passwords and cloud keys go into encrypted secrets (see [Security](security.md)). Unlock secrets before the first restic run if the store is locked. Profile paths and schedules (not restic passwords) can be included in a settings export; see [Security](security.md).

## Schedule, retention and restore

Each profile can have a **schedule** (daily `03:00`, an interval in minutes, or a 5-field cron expression). The runner checks once a minute; a run that is already `running` is skipped. After a successful restic backup, optional **retention** is applied with `restic forget --prune` (`keepLast`, `keepHourly`, `keepDaily`, `keepWeekly`, `keepMonthly`, `keepYearly`).

If the restic repository does not exist yet, the first run (or **Init repo**) runs `restic init`. Failures set `lastStatus` to `failed`, store `lastError`, and fire an alert (`backup:<id>`).

Admins can **restore** a snapshot to a target path from the Snapshots dialog. You must type the profile name as confirmation. Restoring to `/` is refused.

`GET /api/backup` includes `lastStatus`, `lastError`, `schedule` and `retention`. `PUT /api/backup/:id` updates those fields. `POST /api/backup/:id/init` and `POST /api/backup/:id/restore` start jobs.
