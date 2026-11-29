'use strict';
/** SSH hardening check, same rules as Uiable Connect's health card. */
const fs = require('fs');
const path = require('path');
const host = require('./host');

function parseEffective(text) {
  const v = {};
  for (const line of String(text || '').split(/\n/)) {
    const m = line.match(/^\s*(permitrootlogin|passwordauthentication|kbdinteractiveauthentication)\s+(\S+)/i);
    if (m) v[m[1].toLowerCase()] = m[2].toLowerCase();
  }
  return v;
}

function grade(v, src) {
  const prl = v.permitrootlogin || 'yes';
  const pa = v.passwordauthentication || 'yes';
  const kbd = v.kbdinteractiveauthentication;
  const det = [
    `PermitRootLogin ${prl}${v.permitrootlogin ? '' : ' (default)'}`,
    `PasswordAuthentication ${pa}${v.passwordauthentication ? '' : ' (default)'}`,
    src === 'sshd' ? 'Read from sshd -T (effective config)' : (src === 'file' ? 'Read from /etc/ssh/sshd_config (effective values need sshd -T)' : 'Could not read sshd config'),
  ];
  if (kbd) det.push(`KbdInteractiveAuthentication ${kbd}`);
  if (src === 'none') return { id: 'ssh', title: 'SSH config', status: 'unknown', message: "Couldn't read sshd_config", details: det };
  if (prl === 'yes') return { id: 'ssh', title: 'SSH config', status: 'fail', message: 'Root can log in with a password (PermitRootLogin yes)', details: det };
  if (pa === 'yes') return { id: 'ssh', title: 'SSH config', status: 'warn', message: 'Password logins are allowed. SSH keys only is safer', details: det };
  return { id: 'ssh', title: 'SSH config', status: 'ok', message: 'Root password login off, key-only logins', details: det };
}

async function check() {
  try {
    if (await host.has('sshd')) {
      const r = await host.run('sshd', ['-T'], { timeout: 8000 });
      if (r.code === 0 && (r.stdout || '').trim()) return grade(parseEffective(r.stdout), 'sshd');
    }
  } catch (_) {}
  try {
    const root = host.HOST_ROOT || '/';
    const files = [];
    const dir = path.join(root, 'etc/ssh/sshd_config.d');
    try { for (const n of fs.readdirSync(dir).sort()) files.push(path.join(dir, n)); } catch (_) {}
    files.push(path.join(root, 'etc/ssh/sshd_config'));
    let text = '';
    for (const f of files) { try { text += fs.readFileSync(f, 'utf8') + '\n'; } catch (_) {} }
    if (text.trim()) return grade(parseEffective(text), 'file');
  } catch (_) {}
  return grade({}, 'none');
}

module.exports = { parseEffective, grade, check };
