'use strict';
// Threshold alerts + container-down detection. Loop runs only when a channel is configured.
const express = require('express');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const stats = require('./stats');
const docker = require('./docker');
const audit = require('./audit');
const secrets = require('./secrets');
const host = require('./host');
const checks = require('./alerts-checks');
const crypto = require('crypto');

const router = express.Router();
router.use(express.json());
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

let FILE = null;
let state = {
  enabled: false,
  channels: {
    email: { enabled: false, to: '', from: '', host: '', port: 587, secure: false, user: '', pass: '' },
    telegram: { enabled: false, botToken: '', chatId: '' },
    webhook: { enabled: false, url: '', headers: {} },
    discord: { enabled: false, webhookUrl: '' },
    ntfy: { enabled: false, server: 'https://ntfy.sh', topic: '', token: '' },
  },
  rules: {
    cpu: { enabled: true, above: 90, forMinutes: 2 },
    mem: { enabled: true, above: 90, forMinutes: 2 },
    disk: { enabled: true, above: 90 },
    temp: { enabled: true, above: 85 },
    containerDown: { enabled: true, names: [] },
  },
  cooldownMinutes: 30,
};
const cooldowns = new Map();
const breaches = new Map();
const knownRunning = new Set();
let timer = null;
let lastCheck = 0;
let HISTORY_FILE = null;
const history = []; // newest last, capped
const HISTORY_MAX = 200;
// Quieter cooldowns: after a fire, next cooldown doubles up to max (per key)
const cooldownBoost = new Map();

const MASK = '••••••';
const SECRET_KEYS = {
  emailPass: 'ALERT_EMAIL_PASS',
  telegramToken: 'ALERT_TELEGRAM_BOT_TOKEN',
  ntfyToken: 'ALERT_NTFY_TOKEN',
  discordUrl: 'ALERT_DISCORD_WEBHOOK_URL',
  webhookHeaders: 'ALERT_WEBHOOK_HEADERS',
};

function isMasked(v) {
  if (v == null || v === '') return false;
  const s = String(v);
  return s === MASK || /…$/.test(s) || /^•+$/.test(s);
}

function secretVal(key, fallback) {
  const v = secrets.get(key);
  if (v != null && String(v).length) return v;
  return fallback || '';
}

function webhookHeadersFromStore(fallback) {
  const raw = secrets.get(SECRET_KEYS.webhookHeaders);
  if (raw) {
    try {
      const o = JSON.parse(raw);
      if (o && typeof o === 'object') return o;
    } catch (_) {}
  }
  return (fallback && typeof fallback === 'object') ? fallback : {};
}

function pendingSecretsFromState() {
  const c = state.channels || {};
  const updates = {};
  if (c.email && c.email.pass && !isMasked(c.email.pass)) updates[SECRET_KEYS.emailPass] = c.email.pass;
  if (c.telegram && c.telegram.botToken && !isMasked(c.telegram.botToken)) updates[SECRET_KEYS.telegramToken] = c.telegram.botToken;
  if (c.ntfy && c.ntfy.token && !isMasked(c.ntfy.token)) updates[SECRET_KEYS.ntfyToken] = c.ntfy.token;
  if (c.discord && c.discord.webhookUrl && !isMasked(c.discord.webhookUrl)) updates[SECRET_KEYS.discordUrl] = c.discord.webhookUrl;
  const hdrs = c.webhook && c.webhook.headers;
  if (hdrs && typeof hdrs === 'object' && Object.keys(hdrs).length) {
    const clean = {};
    for (const [k, v] of Object.entries(hdrs)) if (v && !isMasked(v)) clean[k] = String(v);
    if (Object.keys(clean).length) updates[SECRET_KEYS.webhookHeaders] = JSON.stringify(clean);
  }
  return updates;
}

function stripSecretsFromState() {
  if (state.channels.email) state.channels.email.pass = '';
  if (state.channels.telegram) state.channels.telegram.botToken = '';
  if (state.channels.ntfy) state.channels.ntfy.token = '';
  if (state.channels.discord) state.channels.discord.webhookUrl = '';
  if (state.channels.webhook) state.channels.webhook.headers = {};
}

async function migrateChannelSecrets() {
  const updates = pendingSecretsFromState();
  if (!Object.keys(updates).length) return { moved: 0 };
  try {
    if (!secrets.status().unlocked) {
      try { await secrets.unlock(null); } catch (_) {}
    }
    await secrets.setMany(updates);
    stripSecretsFromState();
    if (FILE) save();
    return { moved: Object.keys(updates).length };
  } catch (e) {
    console.error('[alerts] secret migration deferred:', e.message);
    return { moved: 0, error: e.message };
  }
}

function maskHeaders(hdrs) {
  const out = {};
  for (const [k, v] of Object.entries(hdrs || {})) out[k] = (v && String(v)) ? MASK : '';
  return out;
}

function mergeHeaders(incoming, previous) {
  const out = Object.assign({}, previous || {});
  if (!incoming || typeof incoming !== 'object') return out;
  // If the client sent a full map, start fresh then re-apply kept/masked keys
  const next = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (isMasked(v)) next[k] = out[k] != null ? out[k] : (previous && previous[k]) || '';
    else if (v == null || v === '') continue;
    else next[k] = String(v);
  }
  return next;
}

function init(dataDir) {
  FILE = path.join(dataDir, 'alerts.json');
  try {
    const loaded = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    state = Object.assign(state, loaded);
    state.channels = Object.assign({
      email: state.channels && state.channels.email,
      telegram: state.channels && state.channels.telegram,
      webhook: { enabled: false, url: '', headers: {} },
      discord: { enabled: false, webhookUrl: '' },
      ntfy: { enabled: false, server: 'https://ntfy.sh', topic: '', token: '' },
    }, loaded.channels || {});
  } catch (_) {}
  const retryMigrate = async (left) => {
    const r = await migrateChannelSecrets();
    if ((!r.moved || r.error) && left > 0 && Object.keys(pendingSecretsFromState()).length) {
      setTimeout(() => retryMigrate(left - 1).catch(() => {}), 200);
    }
  };
  retryMigrate(5).catch((e) => console.error('[alerts] migrate:', e.message));
  if (typeof state.cooldownMinutes !== 'number') state.cooldownMinutes = 30;
  if (state.quietMode == null) state.quietMode = true; // smarter cooldowns on by default
  state.rules = checks.mergeRules(state.rules);
  HISTORY_FILE = path.join(path.dirname(FILE), 'alerts-history.jsonl');
  try {
    const lines = fs.readFileSync(HISTORY_FILE, 'utf8').trim().split('\n').filter(Boolean);
    for (const line of lines.slice(-HISTORY_MAX)) {
      try { history.push(JSON.parse(line)); } catch (_) {}
    }
  } catch (_) {}
  let missing = 0;
  for (const e of history) {
    if (!e.id) { e.id = newEventId(); e.acked = !!e.acked; missing++; }
  }
  if (missing) persistHistory();
  schedule();
}
function save() {
  const disk = JSON.parse(JSON.stringify(state));
  // Once a value lives in the secret store, never write it back to alerts.json.
  if (secrets.has(SECRET_KEYS.emailPass) && disk.channels && disk.channels.email) disk.channels.email.pass = '';
  if (secrets.has(SECRET_KEYS.telegramToken) && disk.channels && disk.channels.telegram) disk.channels.telegram.botToken = '';
  if (secrets.has(SECRET_KEYS.ntfyToken) && disk.channels && disk.channels.ntfy) disk.channels.ntfy.token = '';
  if (secrets.has(SECRET_KEYS.discordUrl) && disk.channels && disk.channels.discord) disk.channels.discord.webhookUrl = '';
  if (secrets.has(SECRET_KEYS.webhookHeaders) && disk.channels && disk.channels.webhook) disk.channels.webhook.headers = {};
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(disk, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
  schedule();
}
function publicState() {
  const s = JSON.parse(JSON.stringify(state));
  const c = s.channels || {};
  if (c.email) {
    if (c.email.pass || secrets.has(SECRET_KEYS.emailPass)) c.email.pass = MASK;
  }
  if (c.telegram) {
    if (c.telegram.botToken || secrets.has(SECRET_KEYS.telegramToken)) c.telegram.botToken = MASK;
  }
  if (c.ntfy) {
    if (c.ntfy.token || secrets.has(SECRET_KEYS.ntfyToken)) c.ntfy.token = MASK;
  }
  if (c.discord) {
    if (c.discord.webhookUrl || secrets.has(SECRET_KEYS.discordUrl)) c.discord.webhookUrl = MASK;
  }
  if (c.webhook) {
    const hdrs = webhookHeadersFromStore(c.webhook.headers);
    c.webhook.headers = maskHeaders(hdrs);
  }
  s.running = !!(timer);
  s.lastCheck = lastCheck || null;
  s.quietMode = state.quietMode !== false;
  s.historyCount = history.length;
  return s;
}
function channelConfigured() {
  const c = state.channels || {};
  const e = c.email || {}, tg = c.telegram || {}, w = c.webhook || {}, d = c.discord || {}, n = c.ntfy || {};
  return (e.enabled && e.host && e.to)
    || (tg.enabled && (tg.botToken || secrets.has(SECRET_KEYS.telegramToken)) && tg.chatId)
    || (w.enabled && w.url)
    || (d.enabled && (d.webhookUrl || secrets.has(SECRET_KEYS.discordUrl)))
    || (n.enabled && n.topic);
}
function schedule() {
  const want = state.enabled && channelConfigured();
  if (want && !timer) timer = setInterval(() => tick().catch((e) => console.error('[alerts]', e.message)), 60 * 1000);
  if (!want && timer) { clearInterval(timer); timer = null; }
}

function httpJson(urlStr, { method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('Bad URL')); }
    const lib = u.protocol === 'http:' ? http : https;
    const data = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search, method,
      headers: Object.assign(
        data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
        headers
      ),
      timeout: 20000,
    }, (res) => {
      let d = '';
      res.on('data', (x) => { if (d.length < 1e6) d += x; });
      res.on('end', () => (res.statusCode < 300 ? resolve(d) : reject(new Error('HTTP ' + res.statusCode + ': ' + d.slice(0, 200)))));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (data) req.write(data);
    req.end();
  });
}

async function sendEmail(subject, text) {
  const c = state.channels.email;
  if (!c || !c.enabled || !c.host || !c.to) return;
  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({
    host: c.host, port: Number(c.port) || 587, secure: !!c.secure,
    auth: c.user ? { user: c.user, pass: secretVal(SECRET_KEYS.emailPass, c.pass) } : undefined,
  });
  await transport.sendMail({ from: c.from || c.user || 'uiable@localhost', to: c.to, subject, text });
}
function sendTelegram(text) {
  const c = state.channels.telegram;
  const token = secretVal(SECRET_KEYS.telegramToken, c.botToken);
  if (!c || !c.enabled || !token || !c.chatId) return Promise.resolve();
  return httpJson('https://api.telegram.org/bot' + token + '/sendMessage', {
    body: { chat_id: c.chatId, text, disable_web_page_preview: true },
  });
}
async function sendWebhook(title, text) {
  const c = state.channels.webhook;
  if (!c || !c.enabled || !c.url) return;
  const headers = webhookHeadersFromStore(c.headers);
  await httpJson(c.url, { headers, body: { text, title, source: 'uiable', ts: new Date().toISOString() } });
}
async function sendDiscord(title, text) {
  const c = state.channels.discord;
  const url = secretVal(SECRET_KEYS.discordUrl, c.webhookUrl);
  if (!c || !c.enabled || !url) return;
  await httpJson(url, { body: { content: '**' + title + '**\n' + text.slice(0, 1800) } });
}
async function sendNtfy(title, text) {
  const c = state.channels.ntfy;
  if (!c || !c.enabled || !c.topic) return;
  const base = String(c.server || 'https://ntfy.sh').replace(/\/$/, '');
  const headers = { 'Title': title, 'Content-Type': 'text/plain' };
  const token = secretVal(SECRET_KEYS.ntfyToken, c.token);
  if (token) headers.Authorization = 'Bearer ' + token;
  await httpJson(base + '/' + encodeURIComponent(c.topic), { method: 'POST', headers, body: text });
}

function newEventId() {
  return 'alrt_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}

function persistHistory() {
  if (!HISTORY_FILE) return;
  const tmp = HISTORY_FILE + '.tmp';
  const body = history.slice(-HISTORY_MAX).map((e) => JSON.stringify(e)).join('\n') + (history.length ? '\n' : '');
  try {
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, HISTORY_FILE);
  } catch (_) {}
}

function viewEvent(e) {
  if (!e || typeof e !== 'object') return e;
  return {
    id: e.id, t: e.t, key: e.key, title: e.title, body: e.body,
    results: e.results || [], acked: !!e.acked,
    ackedAt: e.ackedAt || null, ackedBy: e.ackedBy || null,
    test: !!e.test,
  };
}

function listEvents({ limit, acked } = {}) {
  let ev = history.slice();
  if (acked === 0 || acked === false || acked === '0' || acked === 'false') ev = ev.filter((e) => !e.acked);
  if (acked === 1 || acked === true || acked === '1' || acked === 'true') ev = ev.filter((e) => e.acked);
  const n = Math.min(HISTORY_MAX, Math.max(1, Number(limit) || 50));
  return ev.slice(-n).reverse().map(viewEvent);
}

function acknowledge({ ids, all, user } = {}) {
  const want = new Set((ids || []).map(String).filter(Boolean));
  if (!all && !want.size) throw bad('Provide ids or all=true');
  const now = new Date().toISOString();
  let n = 0;
  const seen = [];
  for (const e of history) {
    if (!e.id) e.id = newEventId();
    if (e.acked) continue;
    if (all || want.has(e.id)) {
      e.acked = true; e.ackedAt = now; e.ackedBy = user || null;
      n++; seen.push(e.id);
    }
  }
  if (n) persistHistory();
  return { ok: true, acked: n, ids: seen };
}

function pushHistory(entry) {
  if (!entry.id) entry.id = newEventId();
  if (entry.acked == null) entry.acked = false;
  history.push(entry);
  while (history.length > HISTORY_MAX) history.shift();
  if (HISTORY_FILE) {
    try { fs.appendFileSync(HISTORY_FILE, JSON.stringify(entry) + '\n', { mode: 0o600 }); } catch (_) {}
  }
}

function shouldFire(eventKey) {
  const rk = checks.ruleKeyForEvent(eventKey);
  const r = state.rules && state.rules[rk];
  if (r && r.enabled === false) return false;
  return true;
}

async function fire(key, title, body) {
  if (!shouldFire(key)) return false;
  const base = (state.cooldownMinutes || 30) * 60 * 1000;
  const boost = state.quietMode === false ? 1 : (cooldownBoost.get(key) || 1);
  const cd = base * boost;
  if (Date.now() - (cooldowns.get(key) || 0) < cd) return false;
  cooldowns.set(key, Date.now());
  if (state.quietMode !== false) cooldownBoost.set(key, Math.min(8, boost * 2));
  const text = 'Uiable alert: ' + title + '\n\n' + body + '\n\nHost: ' + ((await stats.snapshot().catch(() => ({ info: {} }))).info.hostname || '?');
  const results = [];
  try { await sendEmail('[Uiable] ' + title, text); results.push('email:ok'); } catch (e) { results.push('email:' + e.message); }
  try { await sendTelegram(text); results.push('telegram:ok'); } catch (e) { results.push('telegram:' + e.message); }
  try { await sendWebhook(title, text); results.push('webhook:ok'); } catch (e) { results.push('webhook:' + e.message); }
  try { await sendDiscord(title, text); results.push('discord:ok'); } catch (e) { results.push('discord:' + e.message); }
  try { await sendNtfy(title, text); results.push('ntfy:ok'); } catch (e) { results.push('ntfy:' + e.message); }
  const entry = { t: new Date().toISOString(), key, title, body: String(body).slice(0, 500), results, cooldownBoost: boost };
  pushHistory(entry);
  audit.write({ user: 'system', action: 'alerts.fired', details: { key, title, results } });
  return true;
}

/** Used by integrity / other modules — respects cooldowns. */
async function notify(key, title, body) {
  return fire(key, title, body);
}

function sustained(key, minutes, active) {
  if (!active) {
    breaches.delete(key);
    // Recovering: ease cooldown boost back down
    if (cooldownBoost.has(key)) cooldownBoost.set(key, Math.max(1, Math.floor((cooldownBoost.get(key) || 1) / 2)));
    return false;
  }
  if (!breaches.has(key)) breaches.set(key, Date.now());
  return Date.now() - breaches.get(key) >= (minutes || 0) * 60 * 1000;
}

async function tick() {
  if (!state.enabled || !channelConfigured()) return;
  lastCheck = Date.now();
  let snap;
  try { snap = await stats.snapshot(); } catch (_) { return; }
  const r = state.rules;
  if (r.cpu.enabled && sustained('cpu', r.cpu.forMinutes, snap.cpu.usage >= r.cpu.above)) {
    await fire('cpu', 'CPU ' + snap.cpu.usage.toFixed(0) + '%', 'CPU has been at or above ' + r.cpu.above + '% for ' + r.cpu.forMinutes + ' minute(s). Load: ' + snap.load.join(', '));
  }
  const memPct = snap.memory.total ? (snap.memory.used / snap.memory.total) * 100 : 0;
  if (r.mem.enabled && sustained('mem', r.mem.forMinutes, memPct >= r.mem.above)) {
    await fire('mem', 'Memory ' + memPct.toFixed(0) + '%', 'RAM has been at or above ' + r.mem.above + '% for ' + r.mem.forMinutes + ' minute(s).');
  }
  if (r.disk.enabled) {
    for (const d of snap.disks) {
      const p = d.size ? (d.used / d.size) * 100 : 0;
      if (p >= r.disk.above) await fire('disk:' + d.mount, 'Disk ' + d.mount + ' ' + p.toFixed(0) + '%', d.mount + ' (' + d.fs + ') is ' + p.toFixed(0) + '% full.');
    }
  }
  if (r.temp.enabled) {
    for (const t of snap.temps || []) {
      if (t.celsius >= r.temp.above) await fire('temp:' + t.sensor, 'Temperature ' + t.celsius.toFixed(0) + 'C', t.sensor + ' ' + t.label + ' is ' + t.celsius.toFixed(1) + 'C.');
    }
  }
  if (r.containerDown.enabled && docker.available()) {
    try {
      const list = await docker.containers();
      const running = new Set(list.filter((c) => c.State === 'running').map((c) => c.Names[0].replace(/^\//, '')));
      const watch = (r.containerDown.names && r.containerDown.names.length) ? r.containerDown.names : [...knownRunning];
      for (const n of running) knownRunning.add(n);
      for (const n of watch) {
        if (knownRunning.has(n) && !running.has(n)) await fire('ctr:' + n, 'Container down: ' + n, n + ' was running and is now not.');
      }
      if (r.containerHealth && r.containerHealth.enabled !== false) {
        const issues = checks.containerHealthIssues(list, { restarts: r.containerHealth.restarts || 5 });
        for (const n of issues.unhealthy) await fire('ctrhealth:' + n, 'Container unhealthy: ' + n, n + ' reported an unhealthy health-check.');
        for (const n of issues.looping) await fire('ctrloop:' + n, 'Container restart loop: ' + n, n + ' is restarting repeatedly.');
      }
    } catch (_) {}
  }
  await extraChecks(r);
}

let lastFail2banBanned = 0;
async function extraChecks(r) {
  try {
    if (r.raid && r.raid.enabled !== false) {
      const mdPath = require('path').join(host.HOST_ROOT || '/', 'proc/mdstat');
      try {
        const md = require('fs').readFileSync(mdPath, 'utf8');
        for (const a of checks.parseMdstat(md)) {
          await fire('raid:' + a.name, 'RAID degraded: ' + a.name, 'Array ' + a.name + ' has missing disks (' + a.status + ').');
        }
      } catch (_) {}
      if (await host.has('zpool')) {
        const z = await host.run('zpool', ['status'], { timeout: 20000 });
        const parsed = checks.parseZpoolStatus((z.stdout || '') + (z.stderr || ''));
        for (const pool of parsed.pools) {
          await fire('raid:' + pool.name, 'ZFS pool ' + pool.state + ': ' + pool.name, 'zpool status reports ' + pool.name + ' is ' + pool.state + '.');
        }
        if (r.scrub && r.scrub.enabled !== false && parsed.scrubFailed) {
          await fire('scrub:zfs', 'ZFS scrub failed', ((z.stdout || '') + '').slice(0, 400));
        }
      }
    } else if (r.scrub && r.scrub.enabled !== false && await host.has('zpool')) {
      const z = await host.run('zpool', ['status'], { timeout: 20000 });
      const parsed = checks.parseZpoolStatus((z.stdout || '') + (z.stderr || ''));
      if (parsed.scrubFailed) await fire('scrub:zfs', 'ZFS scrub failed', ((z.stdout || '') + '').slice(0, 400));
    }
  } catch (_) {}
  try {
    if (r.fail2ban && r.fail2ban.enabled !== false && await host.has('fail2ban-client')) {
      const fb = await host.run('fail2ban-client', ['status'], { timeout: 15000 });
      const parsed = checks.parseFail2banStatus((fb.stdout || '') + (fb.stderr || ''));
      const threshold = Number(r.fail2ban.banned) || 10;
      if (parsed.banned >= threshold && parsed.banned >= lastFail2banBanned + 3) {
        await fire('fail2ban', 'fail2ban banned ' + parsed.banned + ' address(es)', 'Jails: ' + (parsed.jails.join(', ') || 'unknown'));
      }
      lastFail2banBanned = parsed.banned;
    }
  } catch (_) {}
  try {
    if (r.ssl && r.ssl.enabled !== false) {
      const daysNeed = Number(r.ssl.days) || 21;
      const found = [];
      const root = host.HOST_ROOT || '/';
      const live = require('path').join(root, 'etc/letsencrypt/live');
      try {
        for (const d of require('fs').readdirSync(live, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          for (const name of ['fullchain.pem', 'cert.pem']) {
            const fp = require('path').join(live, d.name, name);
            if (require('fs').existsSync(fp)) { found.push({ label: d.name, path: fp }); break; }
          }
        }
      } catch (_) {}
      for (const c of found) {
        const hostPath = c.path.startsWith(root) && root !== '/' ? c.path.slice(root.length) || c.path : c.path;
        const out = await host.run('openssl', ['x509', '-enddate', '-noout', '-in', hostPath], { timeout: 8000 });
        const days = checks.parsePemExpiry((out.stdout || '') + (out.stderr || ''));
        if (days != null && days <= daysNeed) {
          await fire('ssl:' + c.label, 'Certificate expiring: ' + c.label, c.label + ' expires in ' + Math.floor(days) + ' day(s).');
        }
      }
    }
  } catch (_) {}
}

router.get('/', wrap(async (req, res) => res.json(publicState())));
router.put('/', wrap(async (req, res) => {
  const b = req.body || {};
  if (typeof b.enabled === 'boolean') state.enabled = b.enabled;
  if (b.cooldownMinutes != null) state.cooldownMinutes = Math.max(1, Number(b.cooldownMinutes) || 30);
  if (typeof b.quietMode === 'boolean') state.quietMode = b.quietMode;
  if (b.rules) {
    for (const k of Object.keys(checks.mergeRules(state.rules))) {
      if (!b.rules[k]) continue;
      state.rules[k] = Object.assign({}, state.rules[k] || {}, b.rules[k]);
    }
    state.rules = checks.mergeRules(state.rules);
  }
  if (b.channels) {
    if (b.channels.email) {
      const e = b.channels.email;
      Object.assign(state.channels.email, {
        enabled: !!e.enabled, to: e.to || '', from: e.from || '', host: e.host || '', port: Number(e.port) || 587, secure: !!e.secure, user: e.user || '',
      });
      if (e.pass && !isMasked(e.pass)) state.channels.email.pass = e.pass;
    }
    if (b.channels.telegram) {
      const tg = b.channels.telegram;
      Object.assign(state.channels.telegram, { enabled: !!tg.enabled, chatId: tg.chatId || '' });
      if (tg.botToken && !isMasked(tg.botToken)) state.channels.telegram.botToken = tg.botToken;
    }
    if (b.channels.webhook) {
      const w = b.channels.webhook;
      const prev = webhookHeadersFromStore(state.channels.webhook.headers);
      Object.assign(state.channels.webhook, {
        enabled: !!w.enabled, url: w.url || '',
        headers: (w.headers && typeof w.headers === 'object') ? mergeHeaders(w.headers, prev) : prev,
      });
    }
    if (b.channels.discord) {
      const d = b.channels.discord;
      Object.assign(state.channels.discord, { enabled: !!d.enabled });
      if (d.webhookUrl && !isMasked(d.webhookUrl)) state.channels.discord.webhookUrl = d.webhookUrl;
    }
    if (b.channels.ntfy) {
      const n = b.channels.ntfy;
      Object.assign(state.channels.ntfy, {
        enabled: !!n.enabled, server: n.server || 'https://ntfy.sh', topic: n.topic || '',
      });
      if (n.token && !isMasked(n.token)) state.channels.ntfy.token = n.token;
    }
  }
  await migrateChannelSecrets();
  save();
  audit.write({ user: req.session.username, action: 'alerts.save' });
  res.json(publicState());
}));

router.get('/history', wrap(async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  res.json({ events: listEvents({ limit, acked: req.query.acked }) });
}));

// Connect (and the dashboard) list / acknowledge fired alerts.
router.get('/events', wrap(async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const events = listEvents({ limit, acked: req.query.acked });
  res.json({ events, unacked: history.filter((e) => !e.acked).length });
}));
router.post('/events/ack', wrap(async (req, res) => {
  const b = req.body || {};
  const ids = Array.isArray(b.ids) ? b.ids : (b.id ? [b.id] : []);
  const out = acknowledge({ ids, all: !!b.all, user: req.session && req.session.username });
  audit.write({ user: req.session.username, role: req.session.role, ip: req.socket && req.socket.remoteAddress, action: 'alerts.ack', ok: true, details: { acked: out.acked, all: !!b.all } });
  res.json(out);
}));
router.post('/events/:id/ack', wrap(async (req, res) => {
  const out = acknowledge({ ids: [req.params.id], user: req.session && req.session.username });
  if (!out.acked) return res.status(404).json({ error: 'No such event (or already acknowledged)' });
  audit.write({ user: req.session.username, role: req.session.role, ip: req.socket && req.socket.remoteAddress, action: 'alerts.ack', ok: true, details: { id: req.params.id } });
  res.json(out);
}));
// Alias used in Connect docs
router.post('/acknowledge', wrap(async (req, res) => {
  const b = req.body || {};
  const ids = Array.isArray(b.ids) ? b.ids : (b.id ? [b.id] : []);
  const out = acknowledge({ ids, all: !!b.all, user: req.session && req.session.username });
  audit.write({ user: req.session.username, role: req.session.role, ip: req.socket && req.socket.remoteAddress, action: 'alerts.ack', ok: true, details: { acked: out.acked, all: !!b.all } });
  res.json(out);
}));

router.post('/test', wrap(async (req, res) => {
  const which = (req.body && req.body.channel) || 'all';
  const results = {};
  const title = 'Uiable test alert';
  const text = 'This is a test from Uiable.';
  async function one(name, fn) {
    if (which !== 'all' && which !== name) return;
    try { await fn(); results[name] = 'sent'; } catch (e) { results[name] = e.message; }
  }
  await one('email', () => sendEmail('[Uiable] Test alert', text));
  await one('telegram', () => sendTelegram(text));
  await one('webhook', () => sendWebhook(title, text));
  await one('discord', () => sendDiscord(title, text));
  await one('ntfy', () => sendNtfy(title, text));
  pushHistory({ t: new Date().toISOString(), key: 'test:' + which, title, body: text, results: Object.entries(results).map(([k,v]) => k + ':' + v), test: true });
  res.json({ ok: true, results });
}));

function exportState({ includeSecrets } = {}) {
  const s = JSON.parse(JSON.stringify({
    enabled: state.enabled, cooldownMinutes: state.cooldownMinutes, quietMode: state.quietMode, rules: state.rules,
    channels: state.channels,
  }));
  if (includeSecrets) {
    const c = s.channels || {};
    if (c.email) c.email.pass = secretVal(SECRET_KEYS.emailPass, c.email.pass) || '';
    if (c.telegram) c.telegram.botToken = secretVal(SECRET_KEYS.telegramToken, c.telegram.botToken) || '';
    if (c.ntfy) c.ntfy.token = secretVal(SECRET_KEYS.ntfyToken, c.ntfy.token) || '';
    if (c.discord) c.discord.webhookUrl = secretVal(SECRET_KEYS.discordUrl, c.discord.webhookUrl) || '';
    if (c.webhook) c.webhook.headers = webhookHeadersFromStore(c.webhook.headers);
  } else if (s.channels) {
    if (s.channels.email) s.channels.email.pass = '';
    if (s.channels.telegram) s.channels.telegram.botToken = '';
    if (s.channels.ntfy) s.channels.ntfy.token = '';
    if (s.channels.discord) s.channels.discord.webhookUrl = '';
    if (s.channels.webhook) s.channels.webhook.headers = {};
  }
  return s;
}

async function importState(incoming, { includeSecrets } = {}) {
  if (!incoming || typeof incoming !== 'object') return;
  if (typeof incoming.enabled === 'boolean') state.enabled = incoming.enabled;
  if (incoming.cooldownMinutes != null) state.cooldownMinutes = Math.max(1, Number(incoming.cooldownMinutes) || 30);
  if (typeof incoming.quietMode === 'boolean') state.quietMode = incoming.quietMode;
  if (incoming.rules) {
    for (const k of Object.keys(checks.mergeRules(state.rules))) {
      if (incoming.rules[k] && typeof incoming.rules[k] === 'object') state.rules[k] = Object.assign({}, state.rules[k] || {}, incoming.rules[k]);
    }
    state.rules = checks.mergeRules(state.rules);
  }
  if (incoming.channels) {
    const ch = incoming.channels;
    if (ch.email) Object.assign(state.channels.email, { enabled: !!ch.email.enabled, to: ch.email.to || '', from: ch.email.from || '', host: ch.email.host || '', port: Number(ch.email.port) || 587, secure: !!ch.email.secure, user: ch.email.user || '' });
    if (ch.telegram) Object.assign(state.channels.telegram, { enabled: !!ch.telegram.enabled, chatId: ch.telegram.chatId || '' });
    if (ch.webhook) Object.assign(state.channels.webhook, { enabled: !!ch.webhook.enabled, url: ch.webhook.url || '' });
    if (ch.discord) Object.assign(state.channels.discord, { enabled: !!ch.discord.enabled });
    if (ch.ntfy) Object.assign(state.channels.ntfy, { enabled: !!ch.ntfy.enabled, server: ch.ntfy.server || 'https://ntfy.sh', topic: ch.ntfy.topic || '' });
    if (includeSecrets) {
      if (ch.email && ch.email.pass && !isMasked(ch.email.pass)) state.channels.email.pass = ch.email.pass;
      if (ch.telegram && ch.telegram.botToken && !isMasked(ch.telegram.botToken)) state.channels.telegram.botToken = ch.telegram.botToken;
      if (ch.ntfy && ch.ntfy.token && !isMasked(ch.ntfy.token)) state.channels.ntfy.token = ch.ntfy.token;
      if (ch.discord && ch.discord.webhookUrl && !isMasked(ch.discord.webhookUrl)) state.channels.discord.webhookUrl = ch.discord.webhookUrl;
      if (ch.webhook && ch.webhook.headers) state.channels.webhook.headers = ch.webhook.headers;
    }
  }
  if (includeSecrets) await migrateChannelSecrets();
  save();
}

module.exports = Object.assign(router, { init, tick, schedule, notify, fire, recent: (n = 50) => listEvents({ limit: n }), listEvents, acknowledge, channelConfigured: () => !!channelConfigured(), isEnabled: () => !!state.enabled, migrateChannelSecrets, isMasked, SECRET_KEYS, publicState, MASK, exportState, importState, shouldFire, mergeRules: checks.mergeRules });
