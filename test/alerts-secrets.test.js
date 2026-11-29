'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./_server');

test('alert channels: secrets migrate into the store, are masked in the API, and a masked PUT keeps the value', async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'uiable-data-'));
  fs.writeFileSync(path.join(data, 'alerts.json'), JSON.stringify({
    enabled: false,
    channels: {
      email: { enabled: true, to: 'ops@example.com', from: '', host: 'smtp.example.com', port: 587, secure: false, user: 'ops', pass: 'smtp-secret-password' },
      telegram: { enabled: true, botToken: '123456:ABCDEF-telegram-token', chatId: '99' },
      webhook: { enabled: true, url: 'https://hooks.example.com/x', headers: { Authorization: 'Bearer hook-secret', 'X-Custom': 'hdr-val' } },
      discord: { enabled: true, webhookUrl: 'https://discord.com/api/webhooks/111/super-secret-discord' },
      ntfy: { enabled: true, server: 'https://ntfy.sh', topic: 'lab', token: 'ntfy-secret-token' },
    },
  }, null, 2));
  const srv = await startServer(t, { data, env: { UIABLE_SECRETS_PASSPHRASE: 'test-alerts-passphrase-1' } });
  const admin = srv.client();
  assert.equal((await admin('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);

  // migrate is async on init — wait until the store has the password
  let r, disk, tries = 0;
  for (;;) {
    r = await admin('GET', '/alerts');
    disk = JSON.parse(fs.readFileSync(path.join(data, 'alerts.json'), 'utf8'));
    if (r.status === 200 && r.data.channels.email.pass === '••••••' && !((disk.channels.email && disk.channels.email.pass) || '').includes('smtp-secret')) break;
    if (++tries > 40) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(r.status, 200);
  assert.equal(r.data.channels.email.pass, '••••••');
  assert.equal(r.data.channels.telegram.botToken, '••••••');
  assert.equal(r.data.channels.discord.webhookUrl, '••••••');
  assert.equal(r.data.channels.ntfy.token, '••••••');
  assert.equal(r.data.channels.webhook.headers.Authorization, '••••••');
  assert.equal(r.data.channels.webhook.headers['X-Custom'], '••••••');
  assert.ok(!JSON.stringify(disk).includes('smtp-secret-password'), 'plaintext SMTP password must leave alerts.json');
  assert.ok(!JSON.stringify(disk).includes('telegram-token'), 'telegram token must leave alerts.json');
  assert.ok(!JSON.stringify(disk).includes('hook-secret'), 'webhook headers must leave alerts.json');
  assert.ok(!JSON.stringify(disk).includes('super-secret-discord'));
  assert.ok(!JSON.stringify(disk).includes('ntfy-secret-token'));

  // Masked placeholder posted back must keep the stored secret
  r = await admin('PUT', '/alerts', {
    channels: {
      email: { enabled: true, to: 'ops@example.com', host: 'smtp.example.com', port: 587, user: 'ops', pass: '••••••' },
      telegram: { enabled: true, botToken: '••••••', chatId: '99' },
      webhook: { enabled: true, url: 'https://hooks.example.com/x', headers: { Authorization: '••••••', 'X-Custom': '••••••' } },
      discord: { enabled: true, webhookUrl: '••••••' },
      ntfy: { enabled: true, server: 'https://ntfy.sh', topic: 'lab', token: '••••••' },
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.channels.email.pass, '••••••');

  const st = await admin('GET', '/secrets/status');
  assert.equal(st.status, 200);
  assert.ok(st.data.unlocked, JSON.stringify(st.data));
  const keys = st.data.keys || [];
  assert.ok(keys.includes('ALERT_EMAIL_PASS'), keys.join(','));
  assert.ok(keys.includes('ALERT_TELEGRAM_BOT_TOKEN'));
  assert.ok(keys.includes('ALERT_WEBHOOK_HEADERS'));
  assert.ok(keys.includes('ALERT_DISCORD_WEBHOOK_URL'));
  assert.ok(keys.includes('ALERT_NTFY_TOKEN'));

  // The runtime file still holds the real password (never returned via API)
  const runtime = fs.readFileSync(st.data.unlockedPath, 'utf8');
  assert.match(runtime, /smtp-secret-password/);
  assert.match(runtime, /hook-secret/);
  assert.ok(!JSON.stringify(r.data).includes('smtp-secret-password'));
});
