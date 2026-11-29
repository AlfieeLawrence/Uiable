---
title: Files
description: Host file manager with drag-and-drop upload, editor, and optional sudo for root paths.
order: 25
slug: files
---

# Files

The **Files** app browses the host filesystem (same view the container sees via the host mount / local mode).

## Who can use Files

Reads and writes run as the signed-in account's **linked Linux user** (via `nsenter` and `runuser` / `su`), not as the privileged dashboard process.

- **Viewers** can browse and download only, and only if their account is linked to a Linux user. Without a link, Files is blocked. They never get sudo or write access.
- **Operators** can read and write as their linked Linux user. **Save as sudo** / **Use sudo** works only if that Linux user can actually `sudo` on the host (passwordless `sudo -n`, or a session sudo password). They cannot act as root just because the dashboard is privileged.
- **Admins** can always use Files. If they have no linked user they act as root; if they are linked they browse as that user until they tick **Use sudo** (the explicit root choice).
- Uiable's own data directory and Docker container config paths (`/var/lib/docker/containers`, the `uiable-data` volume, process `environ` files, and the runtime secrets dir) are **admin-only**, even if a symlink points at them.

## Basics

- Browse folders; double-click a text file to edit (up to **5 MB**; binary files are refused).
- Drag files or folders onto the list to upload. **Upload files** / **Upload folder** buttons work the same way.
- New folder / new file, rename, delete, chmod, download (folders as `.tar.gz`).
- Tick **Hidden files** to show dotfiles (e.g. `.bashrc`).
- Normal **Save** keeps the original owner, group, and mode, and rewrites symlink targets without replacing the link.

## Use sudo / Save as sudo

Some paths (system configs under `/etc`, other users' homes, etc.) need root.

1. Tick **Use sudo** in the Files toolbar.
2. Enter the **host sudo password** when prompted. It is kept **in memory for this browser session only** (never written to `sessions.json` or the audit log).
3. With the box ticked, list / open / download / upload run through `sudo` on the host.
4. In the editor, open the **Save ▾** menu and choose **Save as sudo** to write as root (also available even if **Use sudo** is off, as long as a session sudo password is saved).

Clear the session password by signing out, or by calling `DELETE /api/files/sudo` (signed-in).

Passwordless `sudo -n` on the host works without saving a password.

## Related

[Security and secrets](security.md) · [Uiable Connect files](https://github.com/AlfieeLawrence/Uiable-Connect/blob/main/docs/files-sftp.md) · [Troubleshooting](troubleshooting.md)
