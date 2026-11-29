'use strict';
// Backup orchestration: restic (preferred) or rsync profiles in DATA_DIR/backups.json.
// Secrets (restic password, S3/B2 keys) live in encrypted secrets.env.enc — never in backups.json.
const express = require('express');
const fs = require('fs');
const path = require('path');
const host = require('./host');
const jobs = require('./jobs');
const audit = require('./audit');
const secrets = require('./secrets');
const alerts = require('./alerts');
const sched = require('./backup-schedule');

const router = express.Router();
router.use(express.json({ limit: '1mb' }));
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

let FILE = null;
let state = { profiles: [] };

function init(dataDir) {
  FILE = path.join(dataDir, 'backups.json');
  try { state = Object.assign({ profiles: [] }, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (_) {}
  // Migrate any leftover plaintext passwords out of backups.json when secrets can unlock
  const hadPlain = (state.profiles || []).some((p) => p.password || p.awsSecretAccessKey || p.b2Key);
  if (hadPlain) {
    secrets.migrateFromBackupProfiles(state.profiles, null).then((r) => {
      if (r.moved) { save(); console.log('[backup] migrated', r.moved, 'secret(s) → secrets.env.enc'); }
    }).catch((e) => {
      console.error('[backup] secrets migrate deferred:', e.message);
      // Strip plaintext from disk even if encrypt failed — require re-entry via UI
      let stripped = 0;
      for (const p of state.profiles) {
        if (p.password || p.awsSecretAccessKey || p.b2Key) {
          delete p.password; delete p.awsSecretAccessKey; delete p.b2Key;
          stripped += 1;
        }
      }
      if (stripped) {
        save();
        console.error('[backup] stripped', stripped, 'plaintext secret(s) from backups.json — re-enter via UI after secrets unlock');
      }
    });
  }
  startScheduler();
}
let schedTimer = null;
function startScheduler() {
  if (schedTimer) return;
  schedTimer = setInterval(() => tickSchedules().catch((e) => console.error('[backup] schedule:', e.message)), 60 * 1000);
  // first pass shortly after boot so tests can also call tickSchedules()
  setTimeout(() => tickSchedules().catch((e) => console.error('[backup] schedule:', e.message)), 1500);
}
async function tickSchedules() {
  for (const p of state.profiles || []) {
    if (!sched.isDue(p)) continue;
    const job = jobs.runFn('Scheduled backup ' + p.name, 'system', (append) => executeProfile(p, append));
    void job;
  }
}
function save() {
  // Never persist password fields
  for (const p of state.profiles || []) {
    delete p.password; delete p.awsSecretAccessKey; delete p.b2Key;
  }
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
function publicProfiles() {
  return (state.profiles || []).map((p) => ({
    id: p.id, name: p.name, kind: p.kind, source: p.source, dest: p.dest,
    schedule: p.schedule || null, exclude: p.exclude || [],
    passwordEnv: p.passwordEnv || null,
    secrets: secrets.configuredFlags(p.id),
    hasPassword: !!(secrets.configuredFlags(p.id).resticPassword || p.passwordEnv),
    lastRun: p.lastRun || null, lastStatus: p.lastStatus || null, lastError: p.lastError || null,
    retention: p.retention || null, schedule: sched.parseSchedule(p.schedule) || p.schedule || null,
  }));
}
function find(id) { return state.profiles.find((p) => p.id === id); }

router.get('/', wrap(async (req, res) => {
  const restic = await host.has('restic');
  const rsync = await host.has('rsync');
  res.json({
    available: restic || rsync, restic, rsync, profiles: publicProfiles(),
    secrets: secrets.status(),
  });
}));

router.post('/', wrap(async (req, res) => {
  const b = req.body || {};
  const kind = b.kind === 'rsync' ? 'rsync' : 'restic';
  if (!(await host.has(kind))) throw bad(kind + ' is not installed on the host', 501);
  const name = String(b.name || '').trim().slice(0, 64) || 'backup';
  const source = String(b.source || '').trim();
  const dest = String(b.dest || '').trim();
  if (!source || !dest) throw bad('source and dest required');
  if (/\n|\0/.test(source + dest)) throw bad('Invalid path');
  const id = 'bk_' + Date.now().toString(36);
  const profile = {
    id, name, kind, source, dest,
    exclude: Array.isArray(b.exclude) ? b.exclude.map(String).slice(0, 50) : [],
    passwordEnv: kind === 'restic' ? String(b.passwordEnv || '') : '',
    schedule: sched.parseSchedule(b.schedule) || b.schedule || null,
    retention: b.retention && typeof b.retention === 'object' ? b.retention : null,
    created: new Date().toISOString(),
  };
  state.profiles.push(profile);
  save();
  // Store restic password / cloud keys in encrypted secrets — never in backups.json
  if (kind === 'restic' && b.password) {
    const key = secrets.backupSecretKey(id, 'restic');
    try {
      await secrets.setMany({ [key]: String(b.password) }, b.passphrase || null);
    } catch (e) {
      // Profile kept; operator must unlock secrets and set password
      audit.write({ user: req.session.username, action: 'backup.create', details: { id, name, kind, secretsDeferred: e.message } });
      return res.status(201).json({
        ok: true, profile: publicProfiles().find((p) => p.id === id),
        warning: 'Profile saved but password not stored: ' + e.message + '. Unlock secrets then set password.',
      });
    }
  }
  if (b.awsSecretAccessKey) {
    await secrets.setMany({ [secrets.backupSecretKey(id, 'aws')]: String(b.awsSecretAccessKey) }, b.passphrase || null).catch(() => {});
  }
  audit.write({ user: req.session.username, action: 'backup.create', details: { id, name, kind } });
  res.json({ ok: true, profile: publicProfiles().find((p) => p.id === id) });
}));

router.put('/:id', wrap(async (req, res) => {
  const p = find(req.params.id);
  if (!p) throw bad('No such profile', 404);
  const b = req.body || {};
  if (b.name != null) p.name = String(b.name).slice(0, 64);
  if (b.source != null) p.source = String(b.source);
  if (b.dest != null) p.dest = String(b.dest);
  if (b.exclude) p.exclude = Array.isArray(b.exclude) ? b.exclude.map(String).slice(0, 50) : p.exclude;
  if ('schedule' in b) p.schedule = sched.parseSchedule(b.schedule);
  if ('retention' in b) p.retention = b.retention && typeof b.retention === 'object' ? b.retention : null;
  save();
  audit.write({ user: req.session.username, action: 'backup.update', details: { id: p.id, name: p.name } });
  res.json({ ok: true, profile: publicProfiles().find((x) => x.id === p.id) });
}));

router.put('/:id/secrets', wrap(async (req, res) => {
  const p = find(req.params.id);
  if (!p) throw bad('No such profile', 404);
  const b = req.body || {};
  const updates = {};
  if (b.password != null) updates[secrets.backupSecretKey(p.id, 'restic')] = b.password;
  if (b.awsSecretAccessKey != null) updates[secrets.backupSecretKey(p.id, 'aws')] = b.awsSecretAccessKey;
  if (b.b2Key != null) updates[secrets.backupSecretKey(p.id, 'b2')] = b.b2Key;
  if (!Object.keys(updates).length) throw bad('No secrets provided');
  await secrets.setMany(updates, b.passphrase || null);
  audit.write({ user: req.session.username, action: 'backup.secrets.set', details: { id: p.id, keys: Object.keys(updates).map((k) => k.replace(/_[A-Z0-9]+$/, '_…')) } });
  res.json({ ok: true, profile: publicProfiles().find((x) => x.id === p.id) });
}));

router.delete('/:id', wrap(async (req, res) => {
  const i = state.profiles.findIndex((p) => p.id === req.params.id);
  if (i < 0) throw bad('No such profile', 404);
  const [gone] = state.profiles.splice(i, 1);
  save();
  // Clear associated secrets
  try {
    await secrets.setMany({
      [secrets.backupSecretKey(gone.id, 'restic')]: '',
      [secrets.backupSecretKey(gone.id, 'aws')]: '',
      [secrets.backupSecretKey(gone.id, 'b2')]: '',
    }, null);
  } catch (_) {}
  audit.write({ user: req.session.username, action: 'backup.delete', details: { id: gone.id, name: gone.name } });
  res.json({ ok: true });
}));

async function executeProfile(p, append) {
  append('Starting ' + p.kind + ' backup: ' + p.source + ' -> ' + p.dest + '\n');
  p.lastStatus = 'running';
  p.lastError = '';
  save();
  try {
    let r;
    if (p.kind === 'restic') {
      const env = secrets.envForBackup(p);
      if (!env.RESTIC_PASSWORD && !p.passwordEnv) {
        throw new Error('Restic password not configured — unlock secrets and set password for this profile');
      }
      await ensureResticRepo(p, env, append);
      const args = ['backup', p.source, '-r', p.dest];
      for (const ex of p.exclude || []) args.push('--exclude', ex);
      r = await host.run('restic', args, { timeout: 60 * 60 * 1000, env });
      append((r.stdout || '') + (r.stderr || ''));
      if (r.code !== 0) throw new Error(p.kind + ' exited ' + r.code);
      const forget = sched.retentionArgs(p.retention);
      if (forget) {
        append('Applying retention: restic forget ' + forget.join(' ') + '\n');
        const f = await host.run('restic', ['forget', '-r', p.dest, ...forget], { timeout: 30 * 60 * 1000, env });
        append((f.stdout || '') + (f.stderr || ''));
        if (f.code !== 0) throw new Error('restic forget exited ' + f.code);
      }
    } else {
      const args = ['-aH', '--delete', '--info'];
      for (const ex of p.exclude || []) args.push('--exclude', ex);
      args.push(p.source.endsWith('/') ? p.source : p.source + '/', p.dest);
      r = await host.run('rsync', args, { timeout: 60 * 60 * 1000 });
      append((r.stdout || '') + (r.stderr || ''));
      if (r.code !== 0) throw new Error(p.kind + ' exited ' + r.code);
    }
    p.lastRun = new Date().toISOString();
    p.lastStatus = 'ok';
    p.lastError = '';
    save();
  } catch (e) {
    p.lastRun = new Date().toISOString();
    p.lastStatus = 'failed';
    p.lastError = String(e.message || e).slice(0, 500);
    save();
    try { await alerts.notify('backup:' + p.id, 'Backup failed: ' + p.name, p.lastError); } catch (_) {}
    throw e;
  }
}

async function ensureResticRepo(p, env, append) {
  const snap = await host.run('restic', ['snapshots', '-r', p.dest, '--json'], { timeout: 120000, env });
  const text = (snap.stderr || '') + (snap.stdout || '');
  if (snap.code === 0) return;
  if (!/Is there a repository|does not exist|not exist|config file/i.test(text) && snap.code !== 10) {
    // restic uses exit 10 for "no repo" in some versions; also match text
    if (!/repository/i.test(text)) throw new Error((text || 'restic snapshots failed').trim().slice(0, 400));
  }
  append('Repository missing — running restic init\n');
  const init = await host.run('restic', ['init', '-r', p.dest], { timeout: 120000, env });
  append((init.stdout || '') + (init.stderr || ''));
  if (init.code !== 0) throw new Error('restic init failed: ' + ((init.stderr || init.stdout || '').trim().slice(0, 400)));
}

router.post('/:id/run', wrap(async (req, res) => {
  const p = find(req.params.id);
  if (!p) throw bad('No such profile', 404);
  const job = jobs.runFn('Backup ' + p.name, req.session.username, (append) => executeProfile(p, append));
  audit.write({ user: req.session.username, action: 'backup.run', details: { id: p.id, name: p.name, job: job.id } });
  res.json({ ok: true, job: jobs.view(job) });
}));

router.post('/:id/init', wrap(async (req, res) => {
  const p = find(req.params.id);
  if (!p) throw bad('No such profile', 404);
  if (p.kind !== 'restic') throw bad('init is only for restic profiles');
  const env = secrets.envForBackup(p);
  if (!env.RESTIC_PASSWORD && !p.passwordEnv) throw bad('Restic password not configured', 400);
  const job = jobs.runFn('Init restic repo ' + p.name, req.session.username, async (append) => {
    await ensureResticRepo(p, env, append);
  });
  audit.write({ user: req.session.username, action: 'backup.init', details: { id: p.id, name: p.name, job: job.id } });
  res.json({ ok: true, job: jobs.view(job) });
}));

router.post('/:id/restore', wrap(async (req, res) => {
  const p = find(req.params.id);
  if (!p) throw bad('No such profile', 404);
  if (p.kind !== 'restic') throw bad('Restore is only for restic profiles');
  const b = req.body || {};
  const snapshot = String(b.snapshot || b.id || 'latest').trim();
  const target = String(b.target || '').trim();
  const confirm = String(b.confirm || '');
  if (!target) throw bad('target path required');
  if (/\n|\0/.test(target) || target === '/') throw bad('Refusing to restore to that target');
  if (confirm !== p.name) throw bad('Confirmation does not match the profile name');
  const env = secrets.envForBackup(p);
  if (!env.RESTIC_PASSWORD && !p.passwordEnv) throw bad('Restic password not configured', 400);
  const job = jobs.runFn('Restore ' + p.name, req.session.username, async (append) => {
    append('restic restore ' + snapshot + ' → ' + target + '\n');
    const r = await host.run('restic', ['restore', snapshot, '-r', p.dest, '--target', target], { timeout: 60 * 60 * 1000, env });
    append((r.stdout || '') + (r.stderr || ''));
    if (r.code !== 0) throw new Error('restic restore exited ' + r.code);
  });
  audit.write({ user: req.session.username, action: 'backup.restore', details: { id: p.id, name: p.name, snapshot, target, job: job.id } });
  res.json({ ok: true, job: jobs.view(job) });
}));

router.get('/:id/snapshots', wrap(async (req, res) => {
  const p = find(req.params.id);
  if (!p) throw bad('No such profile', 404);
  if (p.kind !== 'restic') return res.json({ available: false, message: 'Snapshots only for restic profiles', snapshots: [] });
  const env = secrets.envForBackup(p);
  const r = await host.run('restic', ['snapshots', '-r', p.dest, '--json'], { timeout: 120000, env });
  if (r.code !== 0) throw bad((r.stderr || r.stdout || 'restic failed').trim(), 500);
  let snapshots = [];
  try { snapshots = JSON.parse(r.stdout || '[]'); } catch (_) {}
  res.json({ available: true, snapshots });
}));

function exportProfiles() {
  return publicProfiles().map((p) => {
    const row = Object.assign({}, p);
    delete row.secrets;
    return row;
  });
}

function importProfiles(list) {
  if (!Array.isArray(list)) return { added: 0, updated: 0 };
  let added = 0, updated = 0;
  for (const inc of list) {
    if (!inc || typeof inc !== 'object') continue;
    const id = String(inc.id || '').slice(0, 64);
    const existing = id && find(id);
    const fields = {
      name: String(inc.name || (existing && existing.name) || 'backup').slice(0, 64),
      kind: inc.kind === 'rsync' ? 'rsync' : 'restic',
      source: String(inc.source || (existing && existing.source) || ''),
      dest: String(inc.dest || (existing && existing.dest) || ''),
      exclude: Array.isArray(inc.exclude) ? inc.exclude.map(String).slice(0, 50) : ((existing && existing.exclude) || []),
      passwordEnv: inc.passwordEnv != null ? String(inc.passwordEnv) : ((existing && existing.passwordEnv) || ''),
      schedule: inc.schedule != null ? (sched.parseSchedule(inc.schedule) || inc.schedule) : ((existing && existing.schedule) || null),
      retention: inc.retention != null ? inc.retention : ((existing && existing.retention) || null),
    };
    if (!fields.source || !fields.dest) continue;
    if (existing) { Object.assign(existing, fields); updated++; }
    else {
      state.profiles.push(Object.assign({ id: id || ('bk_' + Date.now().toString(36) + added), created: new Date().toISOString() }, fields));
      added++;
    }
  }
  if (added || updated) save();
  return { added, updated };
}

module.exports = Object.assign(router, { init, profileCount: () => ((state && state.profiles) || []).length, exportProfiles, importProfiles, publicProfiles, tickSchedules, executeProfile, startScheduler });
