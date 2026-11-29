'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./_server');

test('settings export omits secrets and users; import restores features; encrypted export round-trips a channel secret', async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'uiable-data-'));
  fs.writeFileSync(path.join(data, 'alerts.json'), JSON.stringify({
    enabled: true,
    cooldownMinutes: 15,
    rules: {},
    channels: {
      email: { enabled: true, to: 'ops@example.com', from: '', host: 'smtp.example.com', port: 587, secure: false, user: 'ops', pass: 'smtp-export-secret' },
    },
  }, null, 2));
  const srv = await startServer(t, { data, env: { UIABLE_SECRETS_PASSPHRASE: 'xfer-passphrase-for-tests-1' } });
  const admin = srv.client();
  assert.equal((await admin('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);

  let r, tries = 0;
  for (;;) {
    r = await admin('GET', '/alerts');
    if (r.status === 200 && r.data.channels && r.data.channels.email && r.data.channels.email.pass === '••••••') break;
    if (++tries > 40) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(r.data.channels.email.pass, '••••••');

  r = await admin('GET', '/settings/export');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const plain = r.data;
  assert.equal(plain.kind, 'uiable-settings');
  assert.equal(plain.version, 1);
  assert.ok(plain.settings && plain.settings.features);
  assert.equal(plain.settings.features.store, true);
  assert.ok(plain.alerts);
  const dumped = JSON.stringify(plain);
  assert.ok(!dumped.includes('smtp-export-secret'), 'plain export must not contain the SMTP password');
  assert.ok(!dumped.includes('adminpass1'));
  assert.ok(!plain.users && !plain.tokens && !plain.sessions);
  assert.equal((plain.alerts.channels.email.pass || ''), '');

  assert.equal((await admin('POST', '/accounts', { username: 'viewer1', password: 'viewerpass1', role: 'viewer' })).status, 200);
  const viewer = srv.client();
  assert.equal((await viewer('POST', '/login', { username: 'viewer1', password: 'viewerpass1' })).status, 200);
  assert.equal((await viewer('GET', '/settings/export')).status, 403);
  assert.equal((await viewer('POST', '/settings/import', { payload: plain })).status, 403);

  r = await admin('PUT', '/features', { store: false });
  assert.equal(r.data.store, false);
  r = await admin('POST', '/settings/import', { payload: plain });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await admin('GET', '/features')).data.store, true);

  r = await admin('POST', '/settings/export', { secrets: true });
  assert.equal(r.status, 400);

  r = await admin('POST', '/settings/export', { secrets: true, passphrase: 'export-box-passphrase-9' });
  assert.equal(r.status, 200, JSON.stringify(r.data && { kind: r.data.kind, error: r.data.error }));
  const enc = r.data;
  assert.equal(enc.kind, 'uiable-settings-enc');
  assert.ok(enc.data);
  assert.ok(!JSON.stringify(enc).includes('smtp-export-secret'));

  r = await admin('POST', '/settings/import', { payload: enc, passphrase: 'wrong-pass' });
  assert.equal(r.status, 400);

  // Change the live secret, then restore from the encrypted export
  r = await admin('PUT', '/alerts', {
    channels: { email: { enabled: true, to: 'ops@example.com', host: 'smtp.example.com', port: 587, user: 'ops', pass: 'replaced-smtp-secret' } },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));

  r = await admin('POST', '/settings/import', { payload: enc, passphrase: 'export-box-passphrase-9' });
  assert.equal(r.status, 200, JSON.stringify(r.data));

  const st = await admin('GET', '/secrets/status');
  assert.equal(st.status, 200);
  const runtime = fs.readFileSync(st.data.unlockedPath, 'utf8');
  assert.match(runtime, /smtp-export-secret/);
});

test('settings-xfer helpers: encrypt / decrypt / reject garbage', async () => {
  const xfer = require('../server/settings-xfer');
  const payload = { kind: xfer.KIND, version: xfer.VERSION, exportedAt: new Date().toISOString(), settings: { features: { store: true } }, alerts: {}, backups: { profiles: [] } };
  const enc = await xfer.encryptEnvelope(payload, 'unit-test-pass');
  assert.equal(enc.kind, xfer.KIND_ENC);
  const back = await xfer.decryptEnvelope(enc, 'unit-test-pass');
  assert.deepEqual(back.settings, payload.settings);
  await assert.rejects(() => xfer.decryptEnvelope(enc, 'nope'), /Wrong passphrase|damaged/);
});
