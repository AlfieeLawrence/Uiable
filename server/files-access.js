'use strict';
// Files access policy: role gates, blocked paths, and whether to act as root.
const fs = require('fs');
const path = require('path');
const host = require('./host');
const auth = require('./auth');

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

function normHost(p) {
  return path.posix.normalize('/' + String(p || '/')).replace(/\/+$/, '') || '/';
}

const PROC_SENSITIVE = /^(environ|mem|fd|cwd|root|maps|cmdline|attr|mounts|exe|fdinfo)$/;

function isProcSensitive(hp) {
  const parts = normHost(hp).split('/').filter(Boolean);
  if (parts[0] !== 'proc' || parts.length < 3) return false;
  if (!/^\d+$/.test(parts[1]) && parts[1] !== 'self') return false;
  return PROC_SENSITIVE.test(parts[2]);
}

function isDockerContainerPath(hp) {
  const n = normHost(hp);
  return n === '/var/lib/docker/containers' || n.startsWith('/var/lib/docker/containers/');
}

function isUiableVolumePath(hp) {
  return /(^|\/)var\/lib\/docker\/volumes\/[^/]*uiable-data(\/|$)/.test(normHost(hp));
}

function resolveLocal(local) {
  try { return fs.realpathSync(local); } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'EACCES' || e.code === 'EPERM')) {
      let dir = local;
      while (dir !== path.dirname(dir)) {
        const parent = path.dirname(dir);
        try {
          const realDir = fs.realpathSync(dir);
          return path.join(realDir, path.relative(dir, local));
        } catch (_) {}
        dir = parent;
      }
      return path.resolve(local);
    }
    throw e;
  }
}

function dataDirReals() {
  const out = [];
  const add = (p) => {
    if (!p) return;
    try { out.push(fs.realpathSync(p)); } catch (_) { out.push(path.resolve(p)); }
  };
  add(auth.DATA_DIR);
  if (process.env.UIABLE_DATA_DIR) add(process.env.UIABLE_DATA_DIR);
  return [...new Set(out)];
}

function isUnder(real, root) {
  const a = path.resolve(real);
  const b = path.resolve(root);
  return a === b || a.startsWith(b + path.sep);
}

/**
 * Why a host path is blocked for this role, or null if allowed.
 * Resolves symlinks so a link in a home directory cannot reach a blocked tree.
 */
function blockedReason(hp, { role } = {}) {
  const n = normHost(hp);
  let local;
  try { local = host.hostPath(n).local; } catch (e) {
    if (e && e.status) return e.message || 'Path escapes host root';
    throw e;
  }
  let real;
  try { real = resolveLocal(local); } catch (e) {
    if (e && e.status) return e.message;
    throw e;
  }
  if (host.HOST_ROOT !== '/' && real !== host.HOST_ROOT && !real.startsWith(host.HOST_ROOT + path.sep)) {
    return 'Path escapes host root';
  }
  if (auth.atLeast(role, 'admin')) return null;
  if (isDockerContainerPath(n)) return 'Docker container config is admin-only';
  if (n === '/run/uiable' || n.startsWith('/run/uiable/')) return 'Uiable runtime files are admin-only';
  if (n === '/dev/shm/uiable' || n.startsWith('/dev/shm/uiable/')) return 'Uiable runtime files are admin-only';
  if (isProcSensitive(n)) return 'Process memory and environment are admin-only';
  if (isUiableVolumePath(n)) return 'Uiable data is admin-only';
  for (const d of dataDirReals()) {
    if (isUnder(real, d)) return 'Uiable data is admin-only';
  }
  // Symlink landed on a blocked host path even if the original didn't look like one
  let realHost = real;
  if (host.HOST_ROOT !== '/' && (real === host.HOST_ROOT || real.startsWith(host.HOST_ROOT + path.sep))) {
    realHost = real.slice(host.HOST_ROOT.length) || '/';
    if (!realHost.startsWith('/')) realHost = '/' + realHost;
    realHost = realHost.split(path.sep).join('/');
  }
  if (isDockerContainerPath(realHost) || isUiableVolumePath(realHost) || isProcSensitive(realHost)) {
    if (isDockerContainerPath(realHost)) return 'Docker container config is admin-only';
    if (isUiableVolumePath(realHost)) return 'Uiable data is admin-only';
    return 'Process memory and environment are admin-only';
  }
  return null;
}

function assertAllowed(hp, session) {
  const reason = blockedReason(hp, { role: session && session.role });
  if (!reason) return true;
  throw bad(reason, reason === 'Path escapes host root' ? 400 : 403);
}

function linuxUserOf(session) {
  return (auth.findUser(session && session.username) || {}).linuxUser || '';
}

/**
 * What this dashboard session may do in Files.
 * Viewers: read-only, and only if linked to a Linux user.
 * Operators: read/write as their linked user; sudo only if the host allows it.
 * Admins: always; act as root when unlinked, or when they explicitly ask for sudo.
 */
function accessFor(session) {
  const role = session && session.role;
  const linuxUser = linuxUserOf(session);
  const isAdmin = auth.atLeast(role, 'admin');
  const isOperator = auth.atLeast(role, 'operator');
  if (!auth.atLeast(role, 'viewer')) {
    return { canRead: false, canWrite: false, canSudo: false, needLink: false, linuxUser: '', asRootDefault: false, error: 'Not signed in' };
  }
  if (!isAdmin && !linuxUser) {
    return {
      canRead: false, canWrite: false, canSudo: false, needLink: true, linuxUser: '', asRootDefault: false,
      error: 'Your dashboard account is not linked to a Linux user. Link one in Settings → My account to use Files.',
    };
  }
  return {
    canRead: true,
    canWrite: isOperator,
    canSudo: isAdmin || isOperator,
    needLink: false,
    linuxUser,
    asRootDefault: isAdmin && !linuxUser,
    error: null,
  };
}

function assertRead(session) {
  const a = accessFor(session);
  if (!a.canRead) throw bad(a.error || 'Files is not available for this account', 403);
  return a;
}
function assertWrite(session) {
  const a = assertRead(session);
  if (!a.canWrite) throw bad('Viewers have read-only access to Files', 403);
  return a;
}
function assertSudo(session) {
  const a = assertRead(session);
  if (!a.canSudo) throw bad('sudo in Files is limited to admins, and to operators when their linked user can sudo on the host', 403);
  if (!a.canWrite && !auth.atLeast(session.role, 'admin')) {
    throw bad('sudo in Files is limited to admins, and to operators when their linked user can sudo on the host', 403);
  }
  return a;
}

/** Admin acting as root: unlinked, or linked and they asked for sudo. Operators never run as root. */
function actingAsRoot(session, sudoFlag) {
  if (!auth.atLeast(session && session.role, 'admin')) return false;
  const linuxUser = linuxUserOf(session);
  if (!linuxUser) return true;
  return !!sudoFlag;
}

module.exports = {
  bad, normHost, blockedReason, assertAllowed, accessFor, assertRead, assertWrite, assertSudo,
  actingAsRoot, linuxUserOf, isDockerContainerPath, isProcSensitive, resolveLocal, dataDirReals,
};
