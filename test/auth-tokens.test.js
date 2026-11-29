'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startServer } = require('./_server');

test('API token lastUsed writes are throttled (once a minute) and atomic', async (t) => {
  const srv = await startServer(t, { env: { UIABLE_TOKEN_LASTUSED_MS: '60000' } });
  const admin = srv.client();
  assert.equal((await admin('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);
  const created = await admin('POST', '/tokens', { name: 'ci', role: 'viewer', scope: 'read' });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const raw = created.data.token;
  assert.ok(raw && raw.startsWith('uk_'));
  const cfgPath = path.join(srv.data, 'config.json');

  const bearer = async () => {
    const r = await fetch(srv.base + '/docker/status', { headers: { Authorization: 'Bearer ' + raw } });
    return { status: r.status, data: await r.json() };
  };

  const first = await bearer();
  assert.equal(first.status, 200);
  const cfg1 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const tok1 = cfg1.tokens.find((x) => x.id === created.data.id);
  assert.ok(tok1.lastUsed, 'first use should persist lastUsed');
  const mtime1 = fs.statSync(cfgPath).mtimeMs;
  const size1 = fs.statSync(cfgPath).size;

  const second = await bearer();
  assert.equal(second.status, 200);
  const mtime2 = fs.statSync(cfgPath).mtimeMs;
  const size2 = fs.statSync(cfgPath).size;
  assert.equal(mtime2, mtime1, 'second use within a minute must not rewrite config.json');
  assert.equal(size2, size1);
  // File is valid JSON after writes (atomic rename)
  JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
});
