'use strict';
// Accounts (bcrypt), roles, TOTP 2FA + backup codes, session cookies, CSRF and
// login rate limiting. Everything lives in DATA_DIR (a Docker volume) as JSON.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const DATA_DIR = path.resolve(process.env.UIABLE_DATA_DIR || path.join(__dirname, '..', 'data'));
const CONFIG = path.join(DATA_DIR, 'config.json');
const SESSIONS = path.join(DATA_DIR, 'sessions.json');
const COOKIE = 'uiable_sid';
const SESSION_TTL = (Number(process.env.UIABLE_SESSION_HOURS) || 24 * 7) * 3600 * 1000;
const BCRYPT_ROUNDS = 12;
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(8).toString('hex'), BCRYPT_ROUNDS);

// Role model. Higher number = more power. Routes ask for a minimum role.
const ROLES = { viewer: 0, operator: 1, admin: 2 };
const ROLE_NAMES = Object.keys(ROLES);

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

function load(file, dflt) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return dflt; } }
function save(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

let config = load(CONFIG, { users: [], tokens: [] });
if (!Array.isArray(config.tokens)) config.tokens = [];
// migrate accounts created before roles existed: they were all admins
let migrated = false;
config.users.forEach((u) => { if (!ROLES.hasOwnProperty(u.role)) { u.role = 'admin'; migrated = true; } });
if (migrated) save(CONFIG, config);

const sessions = new Map(Object.entries(load(SESSIONS, {})));
let saveTimer = null;
function persistSessions() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const now = Date.now();
    const obj = {};
    for (const [k, v] of sessions) if (v.expires > now) obj[k] = v; else sessions.delete(k);
    save(SESSIONS, obj);
  }, 200);
}

const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const needsSetup = () => !config.users.length;
const validUser = (u) => /^[A-Za-z0-9_.\-@]{1,64}$/.test(String(u || ''));
function checkPassword(p) { if (typeof p !== 'string' || p.length < 8) throw err('Password must be at least 8 characters'); }
const findUser = (name) => config.users.find((u) => u.username.toLowerCase() === String(name || '').toLowerCase());
const adminCount = () => config.users.filter((u) => u.role === 'admin').length;

async function createUser(username, password, role = 'admin') {
  if (!validUser(username)) throw err('Username may contain letters, digits, . _ - @');
  if (!ROLES.hasOwnProperty(role)) throw err('Unknown role');
  checkPassword(password);
  if (findUser(username)) throw err('That account already exists', 409);
  const rec = { username, role, hash: await bcrypt.hash(password, BCRYPT_ROUNDS), created: new Date().toISOString() };
  // The default Linux user is only pre-selected in the first-login link dialog:
  // linking always needs that Linux user's password (see linuxauth.js).
  config.users.push(rec);
  save(CONFIG, config);
}

async function verify(username, password) {
  const u = findUser(username);
  // always run bcrypt so timing doesn't reveal which usernames exist
  const ok = await bcrypt.compare(String(password || ''), u ? u.hash : DUMMY_HASH);
  return ok && u ? u : null;
}

function killSessions(username) {
  for (const [k, s] of sessions) if (s.username === username) sessions.delete(k);
  persistSessions();
}

async function setPassword(username, password) {
  checkPassword(password);
  const u = findUser(username);
  if (!u) throw err('No such account', 404);
  u.hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  save(CONFIG, config);
  killSessions(u.username);
}

function setRole(username, role) {
  const u = findUser(username);
  if (!u) throw err('No such account', 404);
  if (!ROLES.hasOwnProperty(role)) throw err('Unknown role');
  if (u.role === 'admin' && role !== 'admin' && adminCount() <= 1) throw err('There must always be at least one admin');
  u.role = role;
  save(CONFIG, config);
}

function deleteUser(username) {
  const u = findUser(username);
  if (!u) throw err('No such account', 404);
  if (config.users.length <= 1) throw err('Cannot delete the last account');
  if (u.role === 'admin' && adminCount() <= 1) throw err('Cannot delete the last admin');
  config.users = config.users.filter((x) => x !== u);
  save(CONFIG, config);
  killSessions(u.username);
}

// ---- Linux account binding
function linuxSettings() {
  const l = (config.settings && config.settings.linux) || {};
  return { defaultUser: l.defaultUser || '', allowed: Array.isArray(l.allowed) ? l.allowed : [] };
}
function setLinuxSettings({ defaultUser, allowed }) {
  config.settings = config.settings || {};
  config.settings.linux = { defaultUser: String(defaultUser || ''), allowed: [...new Set((allowed || []).map(String))].filter((n) => n !== 'root') };
  save(CONFIG, config);
  return linuxSettings();
}
// ---- Optional features (Settings → General → Features). Missing keys use the
// defaults, so existing installs keep the app store on after upgrading.
const FEATURE_DEFAULTS = { store: true };
function features() {
  const f = (config.settings && config.settings.features) || {};
  const out = {};
  for (const [k, d] of Object.entries(FEATURE_DEFAULTS)) out[k] = typeof f[k] === 'boolean' ? f[k] : d;
  return out;
}
function setFeatures(patch) {
  config.settings = config.settings || {};
  const cur = features();
  for (const k of Object.keys(FEATURE_DEFAULTS)) if (patch && typeof patch[k] === 'boolean') cur[k] = patch[k];
  config.settings.features = cur;
  save(CONFIG, config);
  return features();
}
/** Bind (or clear with '') the Linux user for an account. skip=true records "ask me later" dismissal. */
function setLinuxUser(username, linuxUser, { skip } = {}) {
  const u = findUser(username);
  if (!u) throw err('No such account', 404);
  const before = u.linuxUser || '';
  if (skip) u.bindSkipped = true;
  else { if (linuxUser) u.linuxUser = linuxUser; else delete u.linuxUser; delete u.bindSkipped; }
  save(CONFIG, config);
  return { before, after: u.linuxUser || '' };
}

function listUsers() {
  return config.users.map((u) => ({ username: u.username, displayName: u.displayName || '', linuxUser: u.linuxUser || '', needsBinding: !u.linuxUser && !u.bindSkipped, role: u.role, created: u.created, twoFactor: !!(u.totp && u.totp.enabled) }));
}

/**
 * Rename a dashboard account. Everything keyed by username inside config
 * (hash, role, 2FA secret, backup codes) lives on the user record, so it moves
 * with it. Live sessions and pending 2FA tickets are re-pointed so nobody is
 * signed out. Returns { from, to } (canonical names).
 */
function renameUser(oldName, newName) {
  newName = String(newName || '').trim();
  const u = findUser(oldName);
  if (!u) throw err('No such account', 404);
  if (!validUser(newName)) throw err('Username may contain letters, digits, . _ - @ (max 64)');
  const clash = findUser(newName);
  if (clash && clash !== u) throw err('That username is already taken', 409);
  if (u.username === newName) throw err('That is already the username');
  const from = u.username;
  const admins = adminCount();
  u.username = newName;
  u.renamed = (u.renamed || []).concat({ from, at: new Date().toISOString() }).slice(-20);
  if (admins !== adminCount() || !adminCount()) { u.username = from; throw err('There must always be at least one admin'); }
  save(CONFIG, config);
  for (const s of sessions.values()) if (s.username === from) s.username = newName;
  persistSessions();
  for (const p of pending.values()) if (p.username === from) p.username = newName;
  return { from, to: newName };
}

function setDisplayName(username, name) {
  const u = findUser(username);
  if (!u) throw err('No such account', 404);
  name = String(name || '').trim();
  if (name.length > 64 || /[<>\u0000-\u001f]/.test(name)) throw err('Display name: up to 64 characters, no < > or control characters');
  if (name) u.displayName = name; else delete u.displayName;
  save(CONFIG, config);
  return name;
}

// ------------------------------------------------------------------ TOTP (RFC 6238, SHA-1, 30 s, 6 digits)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const c of clean) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function hotp(secret, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1e6);
  return String(code).padStart(6, '0');
}
const counterNow = () => Math.floor(Date.now() / 30000);
/** Returns the matched counter (to block replay) or -1. Accepts +-1 step of clock drift. */
function checkTotp(secret, code, lastCounter = -1) {
  code = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return -1;
  const c = counterNow();
  for (const d of [0, -1, 1]) {
    const ctr = c + d;
    if (ctr <= lastCounter) continue;
    const a = Buffer.from(hotp(secret, ctr)); const b = Buffer.from(code);
    if (crypto.timingSafeEqual(a, b)) return ctr;
  }
  return -1;
}
const hashCode = (c) => crypto.createHash('sha256').update(String(c).replace(/[\s-]/g, '').toLowerCase()).digest('hex');

async function totpBegin(username, issuer) {
  const u = findUser(username); if (!u) throw err('No such account', 404);
  const secret = b32encode(crypto.randomBytes(20));
  u.totpPending = { secret, at: Date.now() };
  save(CONFIG, config);
  const label = encodeURIComponent(`${issuer}:${u.username}`);
  const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  const qr = await require('qrcode').toDataURL(uri, { margin: 1, width: 220 }); // loaded only when enrolling
  return { secret, uri, qr };
}
function totpEnable(username, code) {
  const u = findUser(username); if (!u || !u.totpPending) throw err('Start enrolment first');
  if (Date.now() - u.totpPending.at > 15 * 60 * 1000) throw err('Enrolment expired, start again');
  const ctr = checkTotp(u.totpPending.secret, code);
  if (ctr < 0) throw err('That code is not valid. Check the time on your phone and try again.');
  const codes = Array.from({ length: 10 }, () => crypto.randomBytes(5).toString('hex').replace(/(.{5})/, '$1-'));
  u.totp = { secret: u.totpPending.secret, enabled: true, last: ctr };
  u.backup = codes.map(hashCode);
  delete u.totpPending;
  save(CONFIG, config);
  return codes;
}
function totpDisable(username) {
  const u = findUser(username); if (!u) throw err('No such account', 404);
  delete u.totp; delete u.backup; delete u.totpPending;
  save(CONFIG, config);
}
function regenBackup(username) {
  const u = findUser(username); if (!u || !u.totp) throw err('2FA is not enabled');
  const codes = Array.from({ length: 10 }, () => crypto.randomBytes(5).toString('hex').replace(/(.{5})/, '$1-'));
  u.backup = codes.map(hashCode); save(CONFIG, config);
  return codes;
}
/** Second factor check: TOTP code or a one-time backup code. */
function verifySecond(u, code) {
  if (!u.totp || !u.totp.enabled) return { ok: true };
  const ctr = checkTotp(u.totp.secret, code, u.totp.last);
  if (ctr >= 0) { u.totp.last = ctr; save(CONFIG, config); return { ok: true, method: 'totp' }; }
  const h = hashCode(code);
  const i = (u.backup || []).indexOf(h);
  if (i >= 0) { u.backup.splice(i, 1); save(CONFIG, config); return { ok: true, method: 'backup', remaining: u.backup.length }; }
  return { ok: false };
}
const has2fa = (u) => !!(u && u.totp && u.totp.enabled);

// Short-lived ticket between "password OK" and "2FA code OK".
const pending = new Map();
function issueTicket(username) {
  const t = crypto.randomBytes(24).toString('base64url');
  pending.set(t, { username, exp: Date.now() + 5 * 60 * 1000, tries: 0 });
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  return t;
}
function takeTicket(t) {
  const p = pending.get(String(t || ''));
  if (!p || p.exp < Date.now()) { pending.delete(t); return null; }
  if (++p.tries > 5) { pending.delete(t); return null; }
  return p;
}
const dropTicket = (t) => pending.delete(t);

// ------------------------------------------------------------------ sessions
function describeDevice(ua) {
  const s = String(ua || '');
  let browser = 'Browser';
  if (/Uiable Connect/i.test(s)) browser = 'Connect';
  else if (/Edg\//.test(s)) browser = 'Edge';
  else if (/Chrome\//.test(s)) browser = 'Chrome';
  else if (/Firefox\//.test(s)) browser = 'Firefox';
  else if (/Safari\//.test(s) && !/Chrome/.test(s)) browser = 'Safari';
  let os = '';
  if (/Windows NT/i.test(s)) os = 'Windows';
  else if (/Mac OS X/i.test(s)) os = 'macOS';
  else if (/iPhone|iPad/i.test(s)) os = 'iOS';
  else if (/Android/i.test(s)) os = 'Android';
  else if (/Linux/i.test(s)) os = 'Linux';
  if (!s) return 'Unknown device';
  return os ? browser + ' on ' + os : browser;
}

const SESSION_LASTSEEN_MS = Math.max(1000, Number(process.env.UIABLE_SESSION_LASTSEEN_MS) || 60 * 1000);

function createSession(res, username, req) {
  const token = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  const id = 'ses_' + crypto.randomBytes(8).toString('hex');
  const ua = (req && req.headers && req.headers['user-agent']) || '';
  const ip = (req && req.socket && req.socket.remoteAddress) || '';
  const now = Date.now();
  sessions.set(hashToken(token), {
    id, username, csrf, created: now, expires: now + SESSION_TTL,
    ip, userAgent: String(ua).slice(0, 300), device: describeDevice(ua), lastSeen: now,
  });
  persistSessions();
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL / 1000)}${process.env.UIABLE_SECURE_COOKIE === '1' ? '; Secure' : ''}`);
  return csrf;
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}

/** Returns the session with the user's *current* role (role changes apply immediately). */
function getSession(req) {
  const t = parseCookies(req.headers.cookie)[COOKIE];
  if (!t) return null;
  const key = hashToken(t);
  const s = sessions.get(key);
  if (!s) return null;
  if (s.expires < Date.now()) { sessions.delete(key); persistSessions(); return null; }
  const u = config.users.find((x) => x.username === s.username);
  if (!u) return null;
  if (!s.id) { s.id = 'ses_' + crypto.randomBytes(8).toString('hex'); persistSessions(); }
  const now = Date.now();
  if (!s.lastSeen || now - s.lastSeen >= SESSION_LASTSEEN_MS) { s.lastSeen = now; persistSessions(); }
  return Object.assign({ key, role: u.role }, s);
}

function viewSession(s, currentKey, { includeUser } = {}) {
  const row = {
    id: s.id,
    device: s.device || describeDevice(s.userAgent),
    ip: s.ip || '',
    created: s.created || null,
    lastSeen: s.lastSeen || s.created || null,
    current: !!(currentKey && currentKey === (s.key || null)),
  };
  if (includeUser) row.username = s.username;
  return row;
}

function listSessions(username, { currentKey, all } = {}) {
  const now = Date.now();
  const out = [];
  for (const [key, s] of sessions) {
    if (s.expires < now) continue;
    if (!all && s.username !== username) continue;
    if (!s.id) { s.id = 'ses_' + crypto.randomBytes(8).toString('hex'); persistSessions(); }
    out.push(viewSession(Object.assign({ key }, s), currentKey, { includeUser: !!all }));
  }
  out.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  return out;
}

function revokeSession(id, { username, isAdmin, currentKey } = {}) {
  for (const [key, s] of sessions) {
    if (s.id !== id) continue;
    if (!isAdmin && s.username !== username) throw err('Not your session', 403);
    sessions.delete(key);
    persistSessions();
    return { ok: true, current: !!(currentKey && currentKey === key) };
  }
  throw err('No such session', 404);
}

function revokeOtherSessions(username, currentKey) {
  let n = 0;
  for (const [key, s] of sessions) {
    if (s.username === username && key !== currentKey) { sessions.delete(key); n++; }
  }
  if (n) persistSessions();
  return { ok: true, revoked: n };
}

function revokeAllSessions(username) {
  let n = 0;
  for (const [key, s] of sessions) {
    if (s.username === username) { sessions.delete(key); n++; }
  }
  if (n) persistSessions();
  return { ok: true, revoked: n };
}

function destroySession(req, res) {
  const s = getSession(req);
  if (s) { sessions.delete(s.key); persistSessions(); }
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

function sameOrigin(req) {
  const src = req.headers.origin || req.headers.referer;
  if (!src) return true;
  try { return new URL(src).host === req.headers.host; } catch (_) { return false; }
}

// --- login rate limiting: 10 failures per 15 minutes per IP
const attempts = new Map();
function rateLimited(ip) {
  const a = attempts.get(ip);
  if (!a) return false;
  if (Date.now() - a.first > 15 * 60 * 1000) { attempts.delete(ip); return false; }
  return a.count >= 10;
}
function recordFailure(ip) {
  const a = attempts.get(ip);
  if (!a || Date.now() - a.first > 15 * 60 * 1000) attempts.set(ip, { first: Date.now(), count: 1 }); else a.count++;
  if (rateLimited(ip)) {
    try {
      const alerts = require('./alerts');
      if (alerts.shouldFire && alerts.shouldFire('bruteforce:' + ip)) {
        alerts.notify('bruteforce:' + ip, 'Repeated failed sign-ins', 'Address ' + ip + ' hit the login rate limit (10 failures in 15 minutes).').catch(() => {});
      }
    } catch (_) {}
  }
}
function clearFailures(ip) { attempts.delete(ip); }

// ---- First-run setup token (printed to logs; required when bound beyond localhost)
const SETUP_TOKEN_FILE = path.join(DATA_DIR, 'setup.token');

function isLoopbackBind(bind) {
  const b = String(bind == null ? '127.0.0.1' : bind).trim().toLowerCase().replace(/^\[|\]$/g, '');
  return b === '127.0.0.1' || b === '::1' || b === 'localhost' || b === '::ffff:127.0.0.1' || b === '';
}

function setupTokenRequired(bind) {
  const env = String(process.env.UIABLE_REQUIRE_SETUP_TOKEN || '').toLowerCase();
  if (env === '1' || env === 'true' || env === 'yes') return true;
  if (env === '0' || env === 'false') return false;
  return !isLoopbackBind(bind);
}

function readSetupToken() {
  try { return fs.readFileSync(SETUP_TOKEN_FILE, 'utf8').trim() || null; } catch (_) { return null; }
}

function ensureSetupToken() {
  if (!needsSetup()) {
    try { if (fs.existsSync(SETUP_TOKEN_FILE)) fs.unlinkSync(SETUP_TOKEN_FILE); } catch (_) {}
    return null;
  }
  let tok = readSetupToken();
  if (!tok) {
    tok = crypto.randomBytes(18).toString('base64url');
    fs.writeFileSync(SETUP_TOKEN_FILE, tok, { mode: 0o600 });
    try { fs.chmodSync(SETUP_TOKEN_FILE, 0o600); } catch (_) {}
  }
  return tok;
}

function clearSetupToken() {
  try { if (fs.existsSync(SETUP_TOKEN_FILE)) fs.unlinkSync(SETUP_TOKEN_FILE); } catch (_) {}
}

function consumeSetupToken(provided, bind) {
  if (!setupTokenRequired(bind)) return true;
  const want = ensureSetupToken();
  const a = Buffer.from(String(want || ''));
  const b = Buffer.from(String(provided || ''));
  if (!a.length || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  return true;
}

function logSetupToken(bind) {
  const tok = ensureSetupToken();
  if (!tok) return;
  const need = setupTokenRequired(bind);
  console.log('================================================================');
  console.log('Uiable setup token' + (need ? ' (required to create the first admin account):' : ' (printed always; required if you bind beyond localhost):'));
  console.log('  ' + tok);
  console.log('Keep this log private. The token is also stored in ' + SETUP_TOKEN_FILE);
  console.log('================================================================');
}

function publicSettings() {
  const s = JSON.parse(JSON.stringify(config.settings || {}));
  s.features = features();
  s.linux = linuxSettings();
  return s;
}

/** Express middleware: requires a session; enforces CSRF on unsafe methods. */

// -------- API tokens (Bearer). Stored hashed; plaintext shown once at creation.
function listTokens() {
  const now = Date.now();
  return (config.tokens || []).map((x) => {
    const expired = !!(x.expiresAt && Date.parse(x.expiresAt) < now);
    return {
      id: x.id, name: x.name, role: x.role,
      scope: x.scope || (x.role === 'viewer' ? 'read' : 'operator'),
      created: x.created, lastUsed: x.lastUsed || null,
      expiresAt: x.expiresAt || null, expired,
      prefix: x.prefix || '',
    };
  });
}
function createApiToken({ name, role = 'viewer', scope, expiresInDays } = {}) {
  // scope: 'read' (GET-ish) or 'operator' (writes). role still used for requireAuth role checks.
  let sc = scope === 'read' || scope === 'operator' ? scope : null;
  if (!sc) sc = (role === 'viewer') ? 'read' : 'operator';
  // Map scope → minimum role if role not explicitly higher
  let useRole = role;
  if (!ROLES.hasOwnProperty(useRole)) throw err('Unknown role');
  if (sc === 'read' && (ROLES[useRole] ?? -1) > ROLES.viewer) {
    // keep elevated role if admin explicitly chose it, but scope still gates writes below
  }
  if (sc === 'operator' && (ROLES[useRole] ?? -1) < ROLES.operator) useRole = 'operator';
  const label = String(name || '').trim().slice(0, 64) || 'token';
  const raw = 'uk_' + crypto.randomBytes(24).toString('base64url');
  const id = 'tok_' + crypto.randomBytes(6).toString('hex');
  let expiresAt = null;
  const days = Number(expiresInDays);
  if (Number.isFinite(days) && days > 0) {
    expiresAt = new Date(Date.now() + Math.min(3650, days) * 86400 * 1000).toISOString();
  }
  const rec = {
    id, name: label, role: useRole, scope: sc,
    hash: hashToken(raw),
    prefix: raw.slice(0, 8),
    created: new Date().toISOString(),
    lastUsed: null,
    expiresAt,
  };
  if (!Array.isArray(config.tokens)) config.tokens = [];
  config.tokens.push(rec);
  save(CONFIG, config);
  return { token: raw, ...listTokens().find((x) => x.id === id) };
}
function revokeApiToken(id) {
  const before = config.tokens.length;
  config.tokens = (config.tokens || []).filter((x) => x.id !== id);
  if (config.tokens.length === before) throw err('No such token', 404);
  save(CONFIG, config);
}
function revokeAllApiTokens() {
  const n = (config.tokens || []).length;
  config.tokens = [];
  save(CONFIG, config);
  return { revoked: n };
}
const TOKEN_LASTUSED_MS = Math.max(1000, Number(process.env.UIABLE_TOKEN_LASTUSED_MS) || 60 * 1000);
const tokenWriteAt = new Map(); // token id -> ms of last disk write
const tokenDirty = new Map(); // token id -> lastUsed ISO waiting for flush
let tokenFlushTimer = null;
let saveChain = Promise.resolve();

function persistConfig() {
  // Serialise config.json writes on the event loop; each write is atomic (tmp + rename).
  saveChain = saveChain.then(() => { save(CONFIG, config); }).catch((e) => { console.error('[auth] config write failed:', e.message); });
  return saveChain;
}
// Immediate synchronous write used by account changes (must land before the response).
function persistConfigNow() {
  save(CONFIG, config);
}

function flushTokenLastUsed() {
  if (tokenFlushTimer) { clearTimeout(tokenFlushTimer); tokenFlushTimer = null; }
  if (!tokenDirty.size) return { wrote: false };
  const now = Date.now();
  for (const [id, iso] of tokenDirty) {
    const rec = (config.tokens || []).find((x) => x.id === id);
    if (rec) rec.lastUsed = iso;
    tokenWriteAt.set(id, now);
  }
  tokenDirty.clear();
  persistConfigNow();
  return { wrote: true };
}

function touchTokenLastUsed(rec) {
  const now = Date.now();
  rec.lastUsed = new Date(now).toISOString();
  const prev = tokenWriteAt.get(rec.id) || 0;
  if (prev && now - prev < TOKEN_LASTUSED_MS) {
    tokenDirty.set(rec.id, rec.lastUsed);
    const wait = TOKEN_LASTUSED_MS - (now - prev);
    if (!tokenFlushTimer) tokenFlushTimer = setTimeout(flushTokenLastUsed, wait);
    return { wrote: false };
  }
  tokenWriteAt.set(rec.id, now);
  tokenDirty.delete(rec.id);
  persistConfigNow();
  return { wrote: true };
}

function verifyApiToken(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const h = hashToken(raw);
  const rec = (config.tokens || []).find((x) => x.hash === h);
  if (!rec) return null;
  if (rec.expiresAt && Date.parse(rec.expiresAt) < Date.now()) return null;
  touchTokenLastUsed(rec);
  const scope = rec.scope || (rec.role === 'viewer' ? 'read' : 'operator');
  return { id: rec.id, name: rec.name, role: rec.role, scope, username: 'token:' + rec.name };
}

function requireAuth(req, res, next) {
  const s = getSession(req);
  if (s) {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const tok = Buffer.from(String(req.headers['x-csrf-token'] || ''));
      const want = Buffer.from(s.csrf);
      if (tok.length !== want.length || !crypto.timingSafeEqual(tok, want) || !sameOrigin(req)) {
        return res.status(403).json({ error: 'CSRF check failed. Reload the page.' });
      }
    }
    req.session = s;
    return next();
  }
  // Machine auth: Authorization: Bearer uk_...
  const authz = String(req.headers.authorization || '');
  const m = authz.match(/^Bearer\s+(.+)$/i);
  if (m) {
    const rec = verifyApiToken(m[1].trim());
    if (rec) {
      if (rec.scope === 'read' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        return res.status(403).json({ error: 'This API token is read-scoped (GET only)' });
      }
      req.session = { username: rec.username, role: rec.role, via: 'token', tokenId: rec.id, scope: rec.scope };
      req.apiToken = rec;
      return next();
    }
  }
  return res.status(401).json({ error: 'Not signed in' });
}

const atLeast = (role, min) => (ROLES[role] ?? -1) >= ROLES[min];
/** Middleware: require at least `min` role. */
const role = (min) => (req, res, next) => (req.session && atLeast(req.session.role, min) ? next() : res.status(403).json({ error: `This needs the ${min} role` }));
/** Middleware: GET/HEAD need `readMin`, anything else needs `writeMin`. */
const rw = (readMin, writeMin) => (req, res, next) => role(['GET', 'HEAD'].includes(req.method) ? readMin : writeMin)(req, res, next);

module.exports = {
  DATA_DIR, ROLES, ROLE_NAMES, needsSetup, createUser, verify, setPassword, setRole, deleteUser, listUsers, findUser, renameUser, setDisplayName, linuxSettings, setLinuxSettings, setLinuxUser, features, setFeatures, FEATURE_DEFAULTS,
  createSession, getSession, destroySession, requireAuth, sameOrigin, killSessions,
  describeDevice, listSessions, revokeSession, revokeOtherSessions, revokeAllSessions,
  isLoopbackBind, setupTokenRequired, ensureSetupToken, consumeSetupToken, clearSetupToken, logSetupToken, SETUP_TOKEN_FILE, publicSettings,
  listTokens, createApiToken, revokeApiToken, revokeAllApiTokens, verifyApiToken, flushTokenLastUsed, TOKEN_LASTUSED_MS, touchTokenLastUsed,
  rateLimited, recordFailure, clearFailures, atLeast, role, rw,
  totpBegin, totpEnable, totpDisable, regenBackup, verifySecond, has2fa, issueTicket, takeTicket, dropTicket,
  _hotp: hotp, _counterNow: counterNow,
};
