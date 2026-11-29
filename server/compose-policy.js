'use strict';
// Server-side checks for compose YAML / container HostConfig that would give
// the service a root shell on the host (privileged, host namespaces, cap_add,
// devices, or host-root / sensitive binds). Operators may only create, edit,
// up or install stacks that pass; anything flagged is admin-only.
const yaml = require('js-yaml');
const path = require('path');

const SENSITIVE_PREFIXES = [
  '/',
  '/host',
  '/etc',
  '/root',
  '/boot',
  '/proc',
  '/sys',
  '/dev',
  '/lib/modules',
  '/var/lib/docker',
  '/var/lib/containerd',
  '/var/run/docker.sock',
  '/run/docker.sock',
  '/run/podman/podman.sock',
  '/var/run/podman/podman.sock',
  '/run/uiable',
  '/dev/shm/uiable',
];

function normSrc(src) {
  if (src == null || src === '') return '';
  let s = String(src).trim();
  if (!s.startsWith('/')) return s; // relative / named volume
  s = path.posix.normalize(s).replace(/\/+$/, '') || '/';
  return s;
}

function bindDanger(source) {
  const s = normSrc(source);
  if (!s.startsWith('/')) return null;
  for (const p of SENSITIVE_PREFIXES) {
    if (s === p || (p !== '/' && s.startsWith(p + '/'))) {
      if (p === '/' && s !== '/') continue; // only exact / is "host-root"; longer paths use more specific prefixes
      if (p === '/') return 'host-root bind (' + s + ')';
      if (p === '/host' && (s === '/host' || s.startsWith('/host/'))) return 'host-root bind (' + s + ')';
      return 'sensitive bind (' + s + ')';
    }
  }
  return null;
}

function volumeEntries(vol) {
  if (typeof vol === 'string') {
    // short syntax: [source:]target[:mode]
    const parts = vol.split(':');
    // named volume "data:/x" has no leading slash on source; bind "/x:/y" does
    // "target" only (anonymous volume) has one part
    if (parts.length === 1) return { source: '', target: parts[0], bind: false };
    const source = parts[0];
    const bind = source.startsWith('/') || source.startsWith('./') || source === '.' || source.startsWith('../');
    return { source, target: parts[1], bind };
  }
  if (vol && typeof vol === 'object') {
    const type = vol.type || (vol.source && String(vol.source).startsWith('/') ? 'bind' : 'volume');
    return { source: vol.source || vol.Source || '', target: vol.target || vol.Target || '', bind: type === 'bind' };
  }
  return null;
}

function issuesFromService(name, svc) {
  const issues = [];
  if (!svc || typeof svc !== 'object') return issues;
  const tag = (msg) => issues.push((name ? name + ': ' : '') + msg);
  if (svc.privileged === true || svc.privileged === 'true' || svc.privileged === 1) tag('privileged');
  const pid = String(svc.pid || svc.pid_mode || '');
  if (pid === 'host') tag('pid: host');
  const net = String(svc.network_mode || svc.networkMode || '');
  if (net === 'host') tag('network_mode: host');
  if (svc.network === 'host') tag('network_mode: host');
  if (String(svc.ipc || '') === 'host') tag('ipc: host');
  if (String(svc.uts || '') === 'host') tag('uts: host');
  const caps = svc.cap_add || svc.capAdd || [];
  if (Array.isArray(caps) && caps.filter((c) => c && c !== 'NIL').length) tag('cap_add');
  const devs = svc.devices || [];
  if (Array.isArray(devs) && devs.length) tag('devices');
  const deployDevs = ((((svc.deploy || {}).resources || {}).reservations || {}).devices) || [];
  if (Array.isArray(deployDevs) && deployDevs.length) tag('devices');
  for (const vol of (svc.volumes || [])) {
    const e = volumeEntries(vol);
    if (!e || !e.bind) continue;
    const d = bindDanger(e.source);
    if (d) tag(d);
  }
  return issues;
}

function issuesFromYaml(src) {
  let doc;
  try { doc = yaml.load(src || ''); } catch (e) {
    return { ok: false, parseError: e.message, issues: [], dangerous: true };
  }
  if (!doc || typeof doc !== 'object') return { ok: false, parseError: 'Empty document', issues: [], dangerous: true };
  const issues = [];
  const services = doc.services || {};
  for (const [name, svc] of Object.entries(services)) issues.push(...issuesFromService(name, svc));
  return { ok: true, parseError: null, issues, dangerous: issues.length > 0, services: Object.keys(services) };
}

function issuesFromHostConfig(hc, mounts) {
  const issues = [];
  if (!hc || typeof hc !== 'object') hc = {};
  if (hc.Privileged) issues.push('privileged');
  if (String(hc.PidMode || '') === 'host') issues.push('pid: host');
  if (String(hc.NetworkMode || '') === 'host') issues.push('network_mode: host');
  if (String(hc.IpcMode || '') === 'host') issues.push('ipc: host');
  if (String(hc.UTSMode || '') === 'host') issues.push('uts: host');
  const caps = hc.CapAdd || [];
  if (Array.isArray(caps) && caps.filter((c) => c && c !== 'NIL' && c !== 'ALL=false').length) issues.push('cap_add');
  if (Array.isArray(hc.Devices) && hc.Devices.length) issues.push('devices');
  const binds = [];
  for (const b of (hc.Binds || [])) binds.push(String(b).split(':')[0]);
  for (const m of (mounts || [])) {
    if ((m.Type || m.Type === undefined && m.Source) && String(m.Type || 'bind') === 'bind') binds.push(m.Source || m.SourcePath || '');
  }
  for (const src of binds) {
    const d = bindDanger(src);
    if (d) issues.push(d);
  }
  return issues;
}

function assertSafeFor(session, yamlSrc, auth) {
  const r = issuesFromYaml(yamlSrc);
  if (r.parseError) {
    const err = Object.assign(new Error('YAML: ' + r.parseError), { status: 400 });
    throw err;
  }
  if (r.dangerous && !(auth.atLeast(session && session.role, 'admin'))) {
    throw Object.assign(new Error(
      'This compose file needs an admin: ' + r.issues.join(', ') + '. Operators cannot create, edit or start privileged stacks, host-root binds, host pid/network, cap_add or devices.'
    ), { status: 403, issues: r.issues });
  }
  return r;
}

function assertInspectSafeFor(session, inspect, auth) {
  const hc = (inspect && inspect.HostConfig) || {};
  const mounts = (inspect && inspect.Mounts) || [];
  const issues = issuesFromHostConfig(hc, mounts);
  if (issues.length && !(auth.atLeast(session && session.role, 'admin'))) {
    throw Object.assign(new Error(
      'Recreating this container needs an admin: ' + issues.join(', ') + '.'
    ), { status: 403, issues });
  }
  return issues;
}

module.exports = {
  bindDanger, volumeEntries, issuesFromService, issuesFromYaml, issuesFromHostConfig,
  assertSafeFor, assertInspectSafeFor, SENSITIVE_PREFIXES,
};
