'use strict';
/** Pure parsers for extra alert checks (RAID, scrub, SSL, fail2ban, container health). */

function parseMdstat(text) {
  const degraded = [];
  let current = null;
  for (const line of String(text || '').split(/\n/)) {
    const name = line.match(/^(md\d+)/);
    if (name) current = name[1];
    const bits = line.match(/\[([U_]+)\]/);
    if (bits && bits[1].includes('_')) degraded.push({ name: current || 'md', status: bits[1] });
  }
  return degraded;
}

function parseZpoolStatus(text) {
  const t = String(text || '');
  const unhealthy = !/all pools are healthy/i.test(t) && /pool:/i.test(t);
  const scrubFailed = /scrub.*(?:error|cancell?ed|cannot repair)/i.test(t) && !/with 0 errors/i.test(t) || /permanent errors/i.test(t);
  const pools = [];
  let current = null;
  for (const line of t.split(/\n/)) {
    const m = line.match(/^\s*pool:\s+(\S+)/i);
    if (m) current = m[1];
    if (current && /state:\s+(DEGRADED|FAULTED|UNAVAIL|OFFLINE)/i.test(line)) {
      pools.push({ name: current, state: (line.match(/state:\s+(\w+)/i) || [])[1] });
    }
  }
  return { unhealthy, scrubFailed, pools };
}

function parseFail2banStatus(text) {
  const t = String(text || '');
  const m = t.match(/Currently banned:\s*(\d+)/i);
  const banned = m ? Number(m[1]) : 0;
  const jails = (t.match(/Jail list:\s*([^\n]+)/i) || [, ''])[1].split(',').map((s) => s.trim()).filter(Boolean);
  return { banned, jails };
}

function certNotAfterToDays(notAfter, now = Date.now()) {
  const d = Date.parse(notAfter);
  if (!Number.isFinite(d)) return null;
  return (d - now) / (86400 * 1000);
}

function parsePemExpiry(pem) {
  // Look at an openssl -enddate style line, or notAfter= in text. PEM itself needs openssl/x509.
  const m = String(pem || '').match(/notAfter=([^\n]+)/i);
  if (m) return certNotAfterToDays(m[1]);
  return null;
}

function containerHealthIssues(containers, { restarts = 5 } = {}) {
  const unhealthy = [];
  const looping = [];
  for (const c of containers || []) {
    const name = ((c.Names && c.Names[0]) || c.Name || c.Id || '').replace(/^\//, '');
    const state = String(c.State || '').toLowerCase();
    const status = String(c.Status || '');
    const health = (c.Status && /unhealthy/i.test(c.Status)) || (c.Health && /unhealthy/i.test(c.Health));
    if (health || /unhealthy/i.test(status)) unhealthy.push(name);
    const rc = Number(c.RestartCount);
    if (state === 'restarting' || /Restarting/i.test(status) || (Number.isFinite(rc) && rc >= restarts)) looping.push(name);
  }
  return { unhealthy, looping };
}

const RULE_DEFAULTS = {
  cpu: { enabled: true, above: 90, forMinutes: 2 },
  mem: { enabled: true, above: 90, forMinutes: 2 },
  disk: { enabled: true, above: 90 },
  temp: { enabled: true, above: 85 },
  containerDown: { enabled: true, names: [] },
  raid: { enabled: true },
  scrub: { enabled: true },
  backup: { enabled: true },
  update: { enabled: true },
  bruteForce: { enabled: true },
  fail2ban: { enabled: true, banned: 10 },
  ssl: { enabled: true, days: 21 },
  containerHealth: { enabled: true, restarts: 5 },
};

function mergeRules(existing) {
  const out = {};
  for (const [k, d] of Object.entries(RULE_DEFAULTS)) out[k] = Object.assign({}, d, (existing && existing[k]) || {});
  return out;
}

function ruleKeyForEvent(eventKey) {
  const k = String(eventKey || '');
  if (k.startsWith('backup:')) return 'backup';
  if (k.startsWith('update.')) return 'update';
  if (k.startsWith('bruteforce:') || k === 'bruteForce') return 'bruteForce';
  if (k.startsWith('fail2ban')) return 'fail2ban';
  if (k.startsWith('ssl:')) return 'ssl';
  if (k.startsWith('raid:')) return 'raid';
  if (k.startsWith('scrub:')) return 'scrub';
  if (k.startsWith('ctrhealth:') || k.startsWith('ctrloop:')) return 'containerHealth';
  if (k.startsWith('ctr:')) return 'containerDown';
  const head = k.split(':')[0];
  return RULE_DEFAULTS[head] ? head : head;
}

module.exports = {
  parseMdstat, parseZpoolStatus, parseFail2banStatus, certNotAfterToDays, parsePemExpiry,
  containerHealthIssues, RULE_DEFAULTS, mergeRules, ruleKeyForEvent,
};
