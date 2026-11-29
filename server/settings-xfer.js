'use strict';
/**
 * Settings export / import. Plain JSON never includes secrets.
 * Encrypted exports use the same OpenSSL AES-256-CBC + PBKDF2 envelope
 * as secrets.env.enc (pass file, never the passphrase on a command line).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const auth = require('./auth');
const alerts = require('./alerts');
const backup = require('./backup');

const KIND = 'uiable-settings';
const KIND_ENC = 'uiable-settings-enc';
const VERSION = 1;
const PBKDF2_ITER = Number(process.env.UIABLE_SECRETS_PBKDF2_ITER) || 600000;

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

function runOpenSsl(args) {
  return new Promise((resolve) => {
    const child = spawn('openssl', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = Buffer.alloc(0);
    let stderr = '';
    child.stdout.on('data', (d) => { stdout = Buffer.concat([stdout, d]); });
    child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += d; });
    child.on('error', (e) => resolve({ code: 127, stdout, stderr: String(e.message || e) }));
    child.on('close', (code) => resolve({ code: code == null ? 137 : code, stdout, stderr }));
    child.stdin.end();
  });
}

function shredFile(p) {
  try {
    if (!fs.existsSync(p)) return;
    const st = fs.statSync(p);
    if (st.isFile() && st.size > 0 && st.size < 8e6) {
      try { fs.writeFileSync(p, Buffer.alloc(st.size, 0)); } catch (_) {}
    }
    fs.unlinkSync(p);
  } catch (_) {}
}

async function withPassFile(passphrase, fn) {
  const pass = String(passphrase || '');
  if (!pass) throw bad('Passphrase required for an encrypted settings export');
  const pf = path.join(os.tmpdir(), 'uiable-xfer-pass-' + process.pid + '-' + Date.now());
  fs.writeFileSync(pf, pass, { mode: 0o600 });
  try {
    return await fn(pf);
  } finally {
    shredFile(pf);
  }
}

function buildPayload({ includeSecrets } = {}) {
  return {
    kind: KIND,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    settings: auth.publicSettings(),
    alerts: alerts.exportState({ includeSecrets: !!includeSecrets }),
    backups: { profiles: backup.exportProfiles() },
  };
}

async function encryptEnvelope(payload, passphrase) {
  const tmpIn = path.join(os.tmpdir(), 'uiable-xfer-in-' + process.pid + '-' + Date.now());
  const tmpOut = path.join(os.tmpdir(), 'uiable-xfer-out-' + process.pid + '-' + Date.now());
  fs.writeFileSync(tmpIn, JSON.stringify(payload), { mode: 0o600 });
  try {
    await withPassFile(passphrase, async (pf) => {
      const r = await runOpenSsl([
        'enc', '-aes-256-cbc', '-pbkdf2', '-iter', String(PBKDF2_ITER), '-salt',
        '-in', tmpIn, '-out', tmpOut, '-pass', 'file:' + pf,
      ]);
      if (r.code !== 0) throw bad('Could not encrypt export: ' + (r.stderr || '').trim().slice(0, 200), 500);
    });
    const data = fs.readFileSync(tmpOut);
    return {
      kind: KIND_ENC,
      version: VERSION,
      exportedAt: payload.exportedAt,
      cipher: 'aes-256-cbc-pbkdf2',
      iter: PBKDF2_ITER,
      data: data.toString('base64'),
    };
  } finally {
    shredFile(tmpIn);
    shredFile(tmpOut);
  }
}

async function decryptEnvelope(env, passphrase) {
  if (!env || env.kind !== KIND_ENC) throw bad('Not an encrypted Uiable settings file');
  const buf = Buffer.from(String(env.data || ''), 'base64');
  if (!buf.length) throw bad('Encrypted file is empty');
  const tmpIn = path.join(os.tmpdir(), 'uiable-xfer-enc-' + process.pid + '-' + Date.now());
  const tmpOut = path.join(os.tmpdir(), 'uiable-xfer-plain-' + process.pid + '-' + Date.now());
  fs.writeFileSync(tmpIn, buf, { mode: 0o600 });
  try {
    await withPassFile(passphrase, async (pf) => {
      const argsBase = ['enc', '-d', '-aes-256-cbc', '-pbkdf2', '-in', tmpIn, '-out', tmpOut, '-pass', 'file:' + pf];
      const iter = Number(env.iter) || PBKDF2_ITER;
      let r = await runOpenSsl(argsBase.concat(['-iter', String(iter)]));
      if (r.code !== 0) r = await runOpenSsl(argsBase); // legacy default iter
      if (r.code !== 0) throw bad('Wrong passphrase or damaged file', 400);
    });
    try {
      return JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
    } catch (_) {
      throw bad('Encrypted file did not contain settings JSON');
    }
  } finally {
    shredFile(tmpIn);
    shredFile(tmpOut);
  }
}

async function applyPayload(payload, { includeSecrets } = {}) {
  if (!payload || typeof payload !== 'object') throw bad('Not a Uiable settings export');
  if (payload.kind !== KIND) throw bad('Not a Uiable settings export');
  if (payload.version !== VERSION) throw bad('Unsupported export version');
  const result = { settings: false, alerts: false, backups: null };
  if (payload.settings && typeof payload.settings === 'object') {
    if (payload.settings.features) auth.setFeatures(payload.settings.features);
    if (payload.settings.linux) {
      const l = payload.settings.linux;
      auth.setLinuxSettings({ defaultUser: l.defaultUser || '', allowed: l.allowed || [] });
    }
    result.settings = true;
  }
  if (payload.alerts) {
    await alerts.importState(payload.alerts, { includeSecrets: !!includeSecrets });
    result.alerts = true;
  }
  if (payload.backups && payload.backups.profiles) {
    result.backups = backup.importProfiles(payload.backups.profiles);
  }
  return result;
}

module.exports = { buildPayload, encryptEnvelope, decryptEnvelope, applyPayload, KIND, KIND_ENC, VERSION };
