---
title: Updates and releases
description: GitHub Releases, self-updater, checksums, and rollback.
order: 11
slug: updates
---

# Updates and releases

## GitHub Releases

Tag pushes (`v*`) run [.github/workflows/release.yml](../.github/workflows/release.yml):

- `uiable.zip` / `uiable.tar.gz` (and versioned copies) with top-level `uiable/`
- `checksums.txt` (sha256)
- Multi-arch image on GHCR: `ghcr.io/alfieelawrence/uiable:<version>` and `:latest`

## On the server

```bash
cd /opt/uiable
sudo ./install.sh       # foreground; rebuilds uiable:local
```

Or use **Updates → Uiable** in the dashboard (self-updater). The path depends on how this copy was installed:

- **Source-tree / zip installs** (the default `install.sh` path: `build: .`, `image: uiable:local`): pins a release, **requires** a sha256 checksum asset (`checksums.txt` or `*.sha256`), health-checks, swaps the tree, and keeps a backup directory for **Rollback**. Releases without a checksum — and the old source-tarball fallback — are refused.
- **Image-based installs** (compose uses a registry image such as `ghcr.io/alfieelawrence/uiable:<version>`): a **detached one-off helper container** (`scripts/uiable-image-update.sh`, default helper image `docker:27-cli`) pulls the new image, records the previous digest, swaps the `uiable` service, health-checks `GET /api/health`, and rolls back to the previous digest if the health-check fails. Progress is written to `update-status.json` in the data directory (and polled at `GET /api/updates/self/status`) so the dashboard can recover after it is itself replaced. If the release publishes an image digest in `checksums.txt` or the release body (`ghcr.io/alfieelawrence/uiable:1.2.9 sha256:…`), a mismatch is refused. Set `UIABLE_UPDATE_MODE=image` or `source` to force a path.

## From Connect

Connect can detect Uiable over SSH and offer Install / Update. See [Connect’s install-uiable guide](https://github.com/AlfieeLawrence/Uiable-Connect/blob/main/docs/install-uiable.md).
