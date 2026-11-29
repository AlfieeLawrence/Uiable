'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./_server');

test('GET /ssh-health is available after login and returns a status', async (t) => {
  const srv = await startServer(t);
  const admin = srv.client();
  assert.equal((await admin('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);
  const r = await admin('GET', '/ssh-health');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(['ok', 'warn', 'fail', 'unknown'].includes(r.data.status));
  assert.ok(r.data.message);
});
