---
title: Getting started
description: What Uiable is, how it relates to Connect, and your first install.
order: 1
slug: getting-started
---

# Getting started

Uiable runs **on** your Linux server as a privileged Docker container and gives you a browser dashboard: stats, files, Docker/stacks, terminal, firewall, updates, alerts, and more.

[Uiable Connect](https://github.com/AlfieeLawrence/Uiable-Connect) runs on your laptop/phone. It stores SSH logins, opens tunnels to this dashboard, and can install or update Uiable over SSH.

## Pick a path

| You want… | Do this |
| --- | --- |
| Install on a server from SSH | Download `uiable.zip` from [Releases](https://github.com/AlfieeLawrence/uiable/releases), unpack, `sudo ./install.sh` — or use Connect’s **Install Uiable** action |
| Reach a localhost-bound dashboard | `ssh -L 8080:localhost:8080 you@server` or **Open Uiable dashboard** in Connect |
| Day-to-day SSH/SFTP without the dashboard | Use Connect alone |

Next: [Install](install.md).

## First-run setup

On a fresh install the log prints a **setup token** (also stored as `setup.token` in the data directory, mode 0600). Open the UI, create the admin account, and paste the token when asked.

- Bound to `127.0.0.1` / `::1` (the default): the token is printed but optional, so existing local setups keep working.
- Bound beyond localhost, or `UIABLE_REQUIRE_SETUP_TOKEN=1`: the token is required. After the first admin is created, the file is deleted.
