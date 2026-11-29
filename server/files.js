'use strict';
// SFTP-style file manager over the host filesystem.
// Reads and writes run as the signed-in account's linked Linux user (nsenter +
// runuser), not as the privileged dashboard process. Root/sudo is admin-only,
// or operator-only when that linked user can actually sudo on the host.
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const Busboy = require('busboy');
const host = require('./host');
const lu = require('./linuxusers');
const access = require('./files-access');

const MAX_EDIT = 5 * 1024 * 1024;
const router = express.Router();

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

// Session-scoped sudo passwords (never persisted with sessions.json — memory only).
const sudoPasswords = new Map(); // sessionKey -> password
function sessionKey(req) {
  return (req.session && (req.session.key || req.session.tokenId || req.session.username)) || null;
}
function wantSudo(req) {
  const q = req.query && (req.query.sudo === '1' || req.query.sudo === 'true');
  const b = req.body && (req.body.sudo === true || req.body.sudo === 1 || req.body.sudo === '1');
  return !!(q || b);
}
function getSudoPw(req) {
  const k = sessionKey(req);
  return (k && sudoPasswords.get(k)) || null;
}

/** Path to pass to host commands (host path under nsenter; mapped local path in remapped test roots). */
function cmdPath(hp) {
  if (host.MODE === 'nsenter' || host.HOST_ROOT === '/') return hp;
  return host.hostPath(hp).local;
}

async function filesUser(req) {
  if (access.actingAsRoot(req.session, wantSudo(req))) {
    return { name: 'root', uid: 0, gid: 0, home: '/root', shell: '/bin/sh' };
  }
  const name = access.linuxUserOf(req.session);
  if (!name) throw bad('Your dashboard account is not linked to a Linux user. Link one in Settings → My account to use Files.', 403);
  return lu.get(name);
}

async function userRun(req, argv, opts = {}) {
  const u = await filesUser(req);
  if (u.uid === 0) return host.run(argv[0], argv.slice(1), opts);
  const [cmd, args] = lu.asUser(u, argv, opts.extraEnv || {});
  return host.run(cmd, args, opts);
}

/** Run argv via sudo as the linked user (operators / linked admins). Root admins just run argv. */
async function sudoAsUser(req, argv, opts = {}) {
  access.assertSudo(req.session);
  const u = await filesUser(req);
  if (u.uid === 0) return host.run(argv[0], argv.slice(1), { input: opts.input, timeout: opts.timeout || 60000 });
  const pw = getSudoPw(req);
  if (pw != null) {
    const [cmd, args] = lu.asUser(u, ['sudo', '-S', '-p', '', '--', ...argv], {});
    return host.run(cmd, args, { input: pw + '\n' + (opts.input != null ? opts.input : ''), timeout: opts.timeout || 60000 });
  }
  const probe = await (async () => {
    const [cmd, args] = lu.asUser(u, ['sudo', '-n', 'true'], {});
    return host.run(cmd, args, { timeout: 5000 });
  })();
  if (probe.code !== 0) throw bad('sudo password required — save one in Files (Use sudo) first', 401);
  const [cmd, args] = lu.asUser(u, ['sudo', '-n', '--', ...argv], {});
  return host.run(cmd, args, { input: opts.input, timeout: opts.timeout || 60000 });
}

function spawnUser(u, argv) {
  if (!u || u.uid === 0) {
    const [c, a] = host.hostSpawnArgs(argv[0], argv.slice(1));
    return spawn(c, a, { env: host.hostEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  }
  const [cmd, args] = lu.asUser(u, argv, {});
  const [c, a] = host.hostSpawnArgs(cmd, args);
  return spawn(c, a, { env: host.hostEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Run a host command via sudo as the linked user (or as root for unlinked/sudo admins). */
async function sudoHost(req, args, opts = {}) {
  return sudoAsUser(req, args, opts);
}

function gateFiles(req, { write = false, sudo = false } = {}) {
  if (sudo) access.assertSudo(req.session);
  else if (write) access.assertWrite(req.session);
  else access.assertRead(req.session);
}

function gatePath(req, hp) {
  access.assertAllowed(hp, req.session);
}

function asRoot(req) {
  return access.actingAsRoot(req.session, wantSudo(req));
}

function safeName(n) {
  n = String(n || '');
  if (!n || n === '.' || n === '..' || n.includes('/') || n.includes('\0')) throw bad('Invalid name');
  return n;
}

let passwd = { at: 0, users: {}, groups: {} };
async function idMaps() {
  if (Date.now() - passwd.at < 30000) return passwd;
  const users = {}; const groups = {};
  try { (await fsp.readFile(path.join(host.HOST_ROOT, 'etc/passwd'), 'utf8')).split('\n').forEach((l) => { const p = l.split(':'); if (p.length > 2) users[p[2]] = p[0]; }); } catch (_) {}
  try { (await fsp.readFile(path.join(host.HOST_ROOT, 'etc/group'), 'utf8')).split('\n').forEach((l) => { const p = l.split(':'); if (p.length > 2) groups[p[2]] = p[0]; }); } catch (_) {}
  passwd = { at: Date.now(), users, groups };
  return passwd;
}

router.get('/access', (req, res) => {
  const a = access.accessFor(req.session);
  res.json({
    canRead: a.canRead, canWrite: a.canWrite, canSudo: a.canSudo,
    needLink: !!a.needLink, linuxUser: a.linuxUser || '',
    asRoot: access.actingAsRoot(req.session, false),
    home: null,
    error: a.error || null,
  });
});

router.get('/sudo', (req, res) => {
  const k = sessionKey(req);
  const a = access.accessFor(req.session);
  res.json({ saved: !!(k && sudoPasswords.has(k)), canSudo: !!a.canSudo });
});
router.post('/sudo', express.json(), (req, res) => {
  access.assertSudo(req.session);
  const k = sessionKey(req);
  if (!k) throw bad('Not signed in', 401);
  const pw = req.body && req.body.password;
  if (typeof pw !== 'string' || !pw) throw bad('Password required');
  sudoPasswords.set(k, pw);
  // Never echo or log the password
  res.json({ ok: true, saved: true });
});
router.delete('/sudo', (req, res) => {
  const k = sessionKey(req);
  if (k) sudoPasswords.delete(k);
  res.json({ ok: true, saved: false });
});

router.get('/list', wrap(async (req, res) => {
  gateFiles(req, { sudo: wantSudo(req) });
  const { host: hp, local } = host.hostPath(req.query.path || '/');
  gatePath(req, hp);
  const maps = await idMaps();
  let items;
  if (wantSudo(req) && !asRoot(req)) {
    const fmt = '%f\t%y\t%s\t%T@\t%u\t%g\t%m\n';
    const r = await sudoHost(req, ['find', cmdPath(hp), '-maxdepth', '1', '-mindepth', '1', '-printf', fmt], { timeout: 60000 });
    if (r.code) throw bad((r.stderr || r.stdout || 'sudo list failed').trim().split('\n').pop() || 'sudo list failed', r.code === 1 ? 403 : 500);
    items = String(r.stdout || '').trim().split('\n').filter(Boolean).map((line) => {
      const [name, y, size, mtime, uid, gid, mode] = line.split('\t');
      const type = y === 'd' ? 'dir' : y === 'l' ? 'link' : y === 'f' ? 'file' : 'other';
      return {
        name, type, targetDir: false, target: null,
        size: Number(size) || 0, mtime: (Number(mtime) || 0) * 1000,
        mode: String(parseInt(mode, 8) & 0o7777).padStart(4, '0'),
        owner: maps.users[uid] || String(uid), group: maps.groups[gid] || String(gid),
      };
    });
  } else if (!asRoot(req)) {
    const fmt = '%f\t%y\t%s\t%T@\t%u\t%g\t%m\n';
    const r = await userRun(req, ['find', cmdPath(hp), '-maxdepth', '1', '-mindepth', '1', '-printf', fmt], { timeout: 60000 });
    if (r.code) throw bad((r.stderr || r.stdout || 'list failed').trim().split('\n').pop() || 'list failed', r.code === 1 ? 403 : 500);
    items = String(r.stdout || '').trim().split('\n').filter(Boolean).map((line) => {
      const [name, y, size, mtime, uid, gid, mode] = line.split('\t');
      const type = y === 'd' ? 'dir' : y === 'l' ? 'link' : y === 'f' ? 'file' : 'other';
      return {
        name, type, targetDir: false, target: null,
        size: Number(size) || 0, mtime: (Number(mtime) || 0) * 1000,
        mode: String(parseInt(mode, 8) & 0o7777).padStart(4, '0'),
        owner: maps.users[uid] || String(uid), group: maps.groups[gid] || String(gid),
      };
    });
  } else {
    const dirents = await fsp.readdir(local, { withFileTypes: true });
    items = await Promise.all(dirents.map(async (d) => {
      const full = path.join(local, d.name);
      try {
        const st = await fsp.lstat(full);
        let target = null; let targetDir = false;
        if (st.isSymbolicLink()) {
          target = await fsp.readlink(full).catch(() => null);
          if (target) {
            const abs = target.startsWith('/') ? target : path.posix.join(hp, target);
            try { gatePath(req, abs); } catch (_) { /* still show the link, not its contents */ }
            targetDir = await fsp.stat(host.hostPath(abs).local).then((s) => s.isDirectory()).catch(() => false);
          }
        }
        return {
          name: d.name,
          type: st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : st.isFile() ? 'file' : 'other',
          targetDir, target,
          size: st.size, mtime: st.mtimeMs,
          mode: (st.mode & 0o7777).toString(8).padStart(4, '0'),
          owner: maps.users[st.uid] || String(st.uid), group: maps.groups[st.gid] || String(st.gid),
        };
      } catch (e) {
        return { name: d.name, type: 'other', size: 0, mtime: 0, mode: '0000', owner: '?', group: '?', error: e.code };
      }
    }));
  }
  items.sort((a, b) => {
    const ad = a.type === 'dir' || a.targetDir; const bd = b.type === 'dir' || b.targetDir;
    return ad === bd ? a.name.localeCompare(b.name) : ad ? -1 : 1;
  });
  res.json({ path: hp, items, sudo: wantSudo(req) });
}));

router.get('/download', wrap(async (req, res) => {
  gateFiles(req, { sudo: wantSudo(req) });
  const { host: hp, local } = host.hostPath(req.query.path);
  gatePath(req, hp);
  const base = path.posix.basename(hp) || 'root';
  const u = await filesUser(req);
  if (wantSudo(req) && !asRoot(req)) {
    const st = await sudoHost(req, ['stat', '-c', '%F %s', cmdPath(hp)], { timeout: 15000 });
    if (st.code) throw bad((st.stderr || 'stat failed').trim(), 403);
    const parts = String(st.stdout).trim().split(/\s+/);
    const kind = parts.slice(0, -1).join(' ');
    if (/directory/i.test(kind)) {
      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(base)}.tar.gz`);
      const child = spawnUser(u, ['sudo', getSudoPw(req) ? '-S' : '-n', '-p', '', '--', 'tar', '-czf', '-', '-C', path.posix.dirname(cmdPath(hp)), path.posix.basename(hp)]);
      if (getSudoPw(req)) child.stdin.end(getSudoPw(req) + '\n'); else child.stdin.end();
      child.stdout.pipe(res);
      child.stderr.resume();
      req.on('close', () => child.kill());
      return;
    }
    const child = spawnUser(u, ['sudo', getSudoPw(req) ? '-S' : '-n', '-p', '', '--', 'cat', '--', cmdPath(hp)]);
    if (getSudoPw(req)) child.stdin.end(getSudoPw(req) + '\n'); else child.stdin.end();
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(base)}`);
    res.setHeader('Content-Type', 'application/octet-stream');
    child.stdout.pipe(res);
    child.stderr.resume();
    req.on('close', () => child.kill());
    return;
  }
  if (!asRoot(req)) {
    const st = await userRun(req, ['stat', '-c', '%F %s', cmdPath(hp)], { timeout: 15000 });
    if (st.code) throw bad((st.stderr || 'stat failed').trim(), 403);
    const parts = String(st.stdout).trim().split(/\s+/);
    const kind = parts.slice(0, -1).join(' ');
    if (/directory/i.test(kind)) {
      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(base)}.tar.gz`);
      const child = spawnUser(u, ['tar', '-czf', '-', '-C', path.posix.dirname(cmdPath(hp)), path.posix.basename(hp)]);
      child.stdin.end();
      child.stdout.pipe(res);
      child.stderr.resume();
      req.on('close', () => child.kill());
      return;
    }
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(base)}`);
    res.setHeader('Content-Type', 'application/octet-stream');
    const child = spawnUser(u, ['cat', '--', cmdPath(hp)]);
    child.stdin.end();
    child.stdout.pipe(res);
    child.stderr.resume();
    req.on('close', () => child.kill());
    return;
  }
  const st = await fsp.stat(local);
  if (st.isDirectory()) {
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(base)}.tar.gz`);
    const tar = spawn('tar', ['-czf', '-', '-C', path.dirname(local), path.basename(local)]);
    tar.stdout.pipe(res);
    tar.stderr.resume();
    req.on('close', () => tar.kill());
    return;
  }
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(base)}`);
  res.setHeader('Content-Length', st.size);
  res.setHeader('Content-Type', 'application/octet-stream');
  fs.createReadStream(local).on('error', (e) => res.destroy(e)).pipe(res);
}));

router.get('/read', wrap(async (req, res) => {
  gateFiles(req, { sudo: wantSudo(req) });
  const { host: hp, local } = host.hostPath(req.query.path);
  gatePath(req, hp);
  const run = (wantSudo(req) && !asRoot(req)) ? (args, o) => sudoHost(req, args, o) : (!asRoot(req) ? (args, o) => userRun(req, args, o) : null);
  if (run) {
    const st = await run(['stat', '-c', '%s %Y', cmdPath(hp)], { timeout: 15000 });
    if (st.code) throw bad((st.stderr || 'stat failed').trim(), 403);
    const [sz, mt] = String(st.stdout).trim().split(/\s+/);
    const size = Number(sz);
    if (!(size >= 0)) throw bad('Could not read file size');
    if (size > MAX_EDIT) throw bad('File is too large to edit in the browser (max 5 MB)');
    const r = await run(['cat', '--', cmdPath(hp)], { timeout: 60000 });
    if (r.code) throw bad((r.stderr || 'read failed').trim(), 403);
    const buf = Buffer.from(r.stdout, 'utf8');
    if (buf.subarray(0, Math.min(8000, buf.length)).includes(0)) throw bad('This looks like a binary file');
    return res.json({ content: buf.toString('utf8'), size, mtime: (Number(mt) || 0) * 1000, sudo: wantSudo(req) });
  }
  const st = await fsp.stat(local);
  if (!st.isFile()) throw bad('Not a regular file');
  if (st.size > MAX_EDIT) throw bad('File is too large to edit in the browser (max 5 MB)');
  const buf = await fsp.readFile(local);
  if (buf.subarray(0, 8000).includes(0)) throw bad('This looks like a binary file');
  res.json({ content: buf.toString('utf8'), size: st.size, mtime: st.mtimeMs });
}));

router.post('/write', express.json({ limit: '8mb' }), wrap(async (req, res) => {
  gateFiles(req, { write: true, sudo: wantSudo(req) });
  const { host: hp, local } = host.hostPath(req.body.path);
  gatePath(req, hp);
  if (typeof req.body.content !== 'string') throw bad('Missing content');
  if (wantSudo(req) && !asRoot(req)) {
    const name = 'uiable-w-' + process.pid + '-' + Date.now();
    const tmpHost = '/tmp/' + name;
    const tmpLocal = host.hostPath(tmpHost).local;
    try {
      await fsp.writeFile(tmpLocal, req.body.content);
      const u = await filesUser(req);
      try { await fsp.chown(tmpLocal, u.uid, u.gid); } catch (_) {}
      const r = await sudoHost(req, ['cp', '-f', '--', cmdPath(tmpHost), cmdPath(hp)], { timeout: 60000 });
      if (r.code) throw bad((r.stderr || r.stdout || 'sudo write failed').trim().split('\n').pop() || 'sudo write failed', 403);
    } finally {
      await fsp.unlink(tmpLocal).catch(() => {});
    }
    return res.json({ ok: true, sudo: true, preserved: null });
  }
  if (!asRoot(req)) {
    const name = 'uiable-w-' + process.pid + '-' + Date.now();
    const tmpHost = '/tmp/' + name;
    const tmpLocal = host.hostPath(tmpHost).local;
    try {
      await fsp.writeFile(tmpLocal, req.body.content);
      const u = await filesUser(req);
      try { await fsp.chown(tmpLocal, u.uid, u.gid); } catch (_) {}
      const r = await userRun(req, ['cp', '-f', '--', cmdPath(tmpHost), cmdPath(hp)], { timeout: 60000 });
      if (r.code) throw bad((r.stderr || r.stdout || 'write failed').trim().split('\n').pop() || 'write failed', 403);
    } finally {
      await fsp.unlink(tmpLocal).catch(() => {});
    }
    return res.json({ ok: true, sudo: false, preserved: null });
  }

  // Resolve symlinks so we rewrite the *target* and leave the link itself alone.
  // Absolute symlink targets are host paths — map them through HOST_ROOT when containerised.
  let target = local;
  let st;
  try {
    const lst = await fsp.lstat(local);
    if (lst.isSymbolicLink()) {
      let dest = await fsp.readlink(local);
      if (!path.isAbsolute(dest)) dest = path.posix.join(path.posix.dirname(req.body.path || '/'), dest);
      // dest is a host path (e.g. /home/box/.bashrc); map into our view
      gatePath(req, dest);
      target = host.hostPath(dest).local;
    }
    st = await fsp.stat(target);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (st && !st.isFile()) throw bad('Not a regular file');
  // Prefer writing in place through the original path when it is a symlink: open follows the link.
  if (st && target !== local) {
    // Write via temp next to the real file, then rename onto the real file (symlink untouched).
    const tmp = target + '.uiable-tmp-' + process.pid;
    await fsp.writeFile(tmp, req.body.content);
    await fsp.chmod(tmp, st.mode & 0o7777);
    try { await fsp.chown(tmp, st.uid, st.gid); } catch (_) {}
    await fsp.rename(tmp, target);
  } else if (st) {
    // Regular file: temp + rename on the same path, preserving owner/mode.
    const tmp = local + '.uiable-tmp-' + process.pid;
    await fsp.writeFile(tmp, req.body.content);
    await fsp.chmod(tmp, st.mode & 0o7777);
    try { await fsp.chown(tmp, st.uid, st.gid); } catch (_) {}
    await fsp.rename(tmp, local);
  } else {
    await fsp.writeFile(local, req.body.content);
  }
  res.json({ ok: true, preserved: st ? { uid: st.uid, gid: st.gid, mode: (st.mode & 0o7777).toString(8) } : null });
}));

router.post('/mkdir', express.json(), wrap(async (req, res) => {
  gateFiles(req, { write: true, sudo: wantSudo(req) });
  const parts = req.body.recursive ? String(req.body.name || '').split('/').filter(Boolean).map(safeName) : [safeName(req.body.name)];
  if (!parts.length) throw bad('Invalid name');
  const dest = host.hostPath(path.posix.join(req.body.path || '/', ...parts));
  gatePath(req, dest.host);
  if (!asRoot(req)) {
    const run = wantSudo(req) ? (a, o) => sudoHost(req, a, o) : (a, o) => userRun(req, a, o);
    const args = req.body.recursive ? ['mkdir', '-p', '--', cmdPath(dest.host)] : ['mkdir', '--', cmdPath(dest.host)];
    const r = await run(args, { timeout: 15000 });
    if (r.code) throw bad((r.stderr || r.stdout || 'mkdir failed').trim().split('\n').pop() || 'mkdir failed', 403);
    return res.json({ ok: true });
  }
  await fsp.mkdir(dest.local, { recursive: !!req.body.recursive });
  res.json({ ok: true });
}));

router.post('/touch', express.json(), wrap(async (req, res) => {
  gateFiles(req, { write: true, sudo: wantSudo(req) });
  const dest = host.hostPath(path.posix.join(req.body.path || '/', safeName(req.body.name)));
  gatePath(req, dest.host);
  if (!asRoot(req)) {
    const run = wantSudo(req) ? (a, o) => sudoHost(req, a, o) : (a, o) => userRun(req, a, o);
    const r = await run(['bash', '-c', 'set -C; : > "$1"', 'uiable-touch', cmdPath(dest.host)], { timeout: 15000 });
    if (r.code) throw bad((r.stderr || r.stdout || 'create failed').trim().split('\n').pop() || 'create failed', 403);
    return res.json({ ok: true });
  }
  await fsp.writeFile(dest.local, '', { flag: 'wx' });
  res.json({ ok: true });
}));

router.post('/rename', express.json(), wrap(async (req, res) => {
  gateFiles(req, { write: true, sudo: wantSudo(req) });
  const from = host.hostPath(req.body.from);
  const to = host.hostPath(req.body.to);
  gatePath(req, from.host); gatePath(req, to.host);
  if (from.host === '/') throw bad('Refusing to rename /');
  if (!asRoot(req)) {
    const run = wantSudo(req) ? (a, o) => sudoHost(req, a, o) : (a, o) => userRun(req, a, o);
    const exists = await run(['test', '-e', cmdPath(to.host)], { timeout: 10000 });
    if (exists.code === 0) throw bad('Destination already exists', 409);
    const r = await run(['mv', '--', cmdPath(from.host), cmdPath(to.host)], { timeout: 30000 });
    if (r.code) throw bad((r.stderr || r.stdout || 'rename failed').trim().split('\n').pop() || 'rename failed', 403);
    return res.json({ ok: true });
  }
  try { await fsp.access(to.local); throw bad('Destination already exists', 409); } catch (e) { if (e.status) throw e; }
  await fsp.rename(from.local, to.local);
  res.json({ ok: true });
}));

router.post('/delete', express.json(), wrap(async (req, res) => {
  gateFiles(req, { write: true, sudo: wantSudo(req) });
  const paths = Array.isArray(req.body.paths) ? req.body.paths : [req.body.path];
  for (const p of paths) {
    const { host: hp, local } = host.hostPath(p);
    gatePath(req, hp);
    if (hp === '/' || hp === '') throw bad('Refusing to delete /');
    if (!asRoot(req)) {
      const run = wantSudo(req) ? (a, o) => sudoHost(req, a, o) : (a, o) => userRun(req, a, o);
      const r = await run(['rm', '-rf', '--', cmdPath(hp)], { timeout: 60000 });
      if (r.code) throw bad((r.stderr || r.stdout || 'delete failed').trim().split('\n').pop() || 'delete failed', 403);
    } else {
      await fsp.rm(local, { recursive: true, force: false });
    }
  }
  res.json({ ok: true });
}));

router.post('/chmod', express.json(), wrap(async (req, res) => {
  gateFiles(req, { write: true, sudo: wantSudo(req) });
  const { host: hp, local } = host.hostPath(req.body.path);
  gatePath(req, hp);
  const m = String(req.body.mode || '');
  if (!/^[0-7]{3,4}$/.test(m)) throw bad('Mode must be octal, e.g. 755 or 0644');
  const mode = parseInt(m, 8);
  if (!asRoot(req)) {
    const run = wantSudo(req) ? (a, o) => sudoHost(req, a, o) : (a, o) => userRun(req, a, o);
    const args = req.body.recursive ? ['chmod', '-R', m, '--', cmdPath(hp)] : ['chmod', m, '--', cmdPath(hp)];
    const r = await run(args, { timeout: 60000 });
    if (r.code) throw bad((r.stderr || r.stdout || 'chmod failed').trim().split('\n').pop() || 'chmod failed', 403);
    return res.json({ ok: true });
  }
  if (req.body.recursive) {
    const walk = async (p) => {
      const st = await fsp.lstat(p);
      if (st.isSymbolicLink()) return;
      await fsp.chmod(p, mode);
      if (st.isDirectory()) for (const n of await fsp.readdir(p)) await walk(path.join(p, n));
    };
    await walk(local);
  } else {
    await fsp.chmod(local, mode);
  }
  res.json({ ok: true });
}));

// Multipart upload. Each file's "filename" may contain a relative path
// (e.g. "photos/2024/a.jpg") so whole folders can be dropped in.
router.post('/upload', (req, res, next) => {
  Promise.resolve().then(() => gateFiles(req, { write: true, sudo: wantSudo(req) })).then(() => {
  let target;
  try { target = host.hostPath(req.query.path || '/'); gatePath(req, target.host); } catch (e) { return next(e); }
  const useSudo = req.query.sudo === '1' || req.query.sudo === 'true';
  let bb;
  try { bb = Busboy({ headers: req.headers, preservePath: true, limits: { fileSize: Number(process.env.UIABLE_MAX_UPLOAD || 0) || Infinity } }); } catch (e) { return next(bad(e.message)); }
  const pending = [];
  const saved = [];
  let failed = null;
  const overwrite = req.query.overwrite === '1';
  const bound = lu.boundOf(req.session);
  const ownerP = bound ? lu.get(bound).catch(() => null) : Promise.resolve(null);
  const chownTo = async (localFile, firstNewDir) => {
    const o = await ownerP;
    if (!o || o.uid === 0) return;
    const hp = localFile.slice(host.HOST_ROOT === '/' ? 0 : host.HOST_ROOT.length) || '/';
    if (!(hp === o.home || hp.startsWith(o.home.replace(/\/$/, '') + '/'))) return;
    const chain = [localFile];
    if (firstNewDir) for (let d = path.dirname(localFile); d.length >= firstNewDir.length; d = path.dirname(d)) chain.push(d);
    for (const p of chain) await fsp.chown(p, o.uid, o.gid).catch(() => {});
  };
  bb.on('file', (_field, stream, info) => {
    const rel = String(info.filename || '').replace(/\\/g, '/');
    const parts = rel.split('/').filter((x) => x && x !== '.');
    if (!parts.length || parts.some((x) => x === '..')) { stream.resume(); failed = failed || bad('Invalid file name: ' + rel); return; }
    let dest;
    try { dest = host.hostPath(path.posix.join(target.host, ...parts)); gatePath(req, dest.host); } catch (e) { stream.resume(); failed = e; return; }
    const p = (async () => {
      if (useSudo && !asRoot(req)) {
        const stageHost = '/tmp/uiable-up-' + process.pid + '-' + Date.now() + '-' + parts[parts.length - 1].replace(/[^a-zA-Z0-9._-]/g, '_');
        const stageLocal = host.hostPath(stageHost).local;
        await new Promise((resolve, reject) => {
          const ws = fs.createWriteStream(stageLocal, { flags: 'w' });
          ws.on('error', (e) => { stream.resume(); reject(e); });
          ws.on('finish', resolve);
          stream.on('limit', () => reject(bad('File too large', 413)));
          stream.pipe(ws);
        });
        try {
          const u = await filesUser(req);
          try { await fsp.chown(stageLocal, u.uid, u.gid); } catch (_) {}
          if (!overwrite) {
            const exists = await sudoHost(req, ['test', '-e', cmdPath(dest.host)], { timeout: 10000 });
            if (exists.code === 0) throw bad(`${parts.join('/')} already exists`, 409);
          }
          await sudoHost(req, ['mkdir', '-p', '--', path.posix.dirname(cmdPath(dest.host))], { timeout: 15000 });
          const r = await sudoHost(req, ['cp', '-f', '--', cmdPath(stageHost), cmdPath(dest.host)], { timeout: 300000 });
          if (r.code) throw bad((r.stderr || r.stdout || 'sudo upload failed').trim().split('\n').pop() || 'sudo upload failed', 403);
        } finally {
          await fsp.unlink(stageLocal).catch(() => {});
        }
        saved.push(dest.host);
        return;
      }
      if (!asRoot(req)) {
        const stageHost = '/tmp/uiable-up-' + process.pid + '-' + Date.now() + '-' + parts[parts.length - 1].replace(/[^a-zA-Z0-9._-]/g, '_');
        const stageLocal = host.hostPath(stageHost).local;
        await new Promise((resolve, reject) => {
          const ws = fs.createWriteStream(stageLocal, { flags: 'w' });
          ws.on('error', (e) => { stream.resume(); reject(e); });
          ws.on('finish', resolve);
          stream.on('limit', () => reject(bad('File too large', 413)));
          stream.pipe(ws);
        });
        try {
          const u = await filesUser(req);
          try { await fsp.chown(stageLocal, u.uid, u.gid); } catch (_) {}
          if (!overwrite) {
            const exists = await userRun(req, ['test', '-e', cmdPath(dest.host)], { timeout: 10000 });
            if (exists.code === 0) throw bad(`${parts.join('/')} already exists`, 409);
          }
          await userRun(req, ['mkdir', '-p', '--', path.posix.dirname(cmdPath(dest.host))], { timeout: 15000 });
          const r = await userRun(req, ['cp', '-f', '--', cmdPath(stageHost), cmdPath(dest.host)], { timeout: 300000 });
          if (r.code) throw bad((r.stderr || r.stdout || 'upload failed').trim().split('\n').pop() || 'upload failed', 403);
        } finally {
          await fsp.unlink(stageLocal).catch(() => {});
        }
        saved.push(dest.host);
        return;
      }
      const firstNew = await fsp.mkdir(path.dirname(dest.local), { recursive: true });
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(dest.local, { flags: overwrite ? 'w' : 'wx' });
        ws.on('error', (e) => { stream.resume(); reject(e.code === 'EEXIST' ? bad(`${parts.join('/')} already exists`, 409) : e); });
        ws.on('finish', resolve);
        stream.on('limit', () => reject(bad('File too large', 413)));
        stream.pipe(ws);
      });
      await chownTo(dest.local, firstNew);
      saved.push(dest.host);
    })().catch((e) => { failed = failed || e; });
    pending.push(p);
  });
  bb.on('error', (e) => { failed = failed || e; });
  bb.on('close', async () => {
    await Promise.all(pending);
    if (failed) return next(Object.assign(failed, { saved }));
    res.json({ ok: true, saved });
  });
  req.pipe(bb);
  }).catch(next);
});

module.exports = router;
