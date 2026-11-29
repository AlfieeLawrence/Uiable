'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./_server');

function tokenFromLog(out) {
  const m = String(out || '').match(/Uiable setup token[^\n]*\n\s+(\S+)/);
  return m ? m[1] : null;
}

test('setup token is printed and stored; optional on loopback; consumed after setup', async (t) => {
  const srv = await startServer(t);
  const out = srv.output();
  assert.match(out, /Uiable setup token/);
  assert.match(out, /printed always|optional on localhost|required if you bind/i);
  const file = path.join(srv.data, 'setup.token');
  assert.ok(fs.existsSync(file), 'setup.token should exist before first account');
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600, 'setup.token mode ' + mode.toString(8));
  const disk = fs.readFileSync(file, 'utf8').trim();
  const logged = tokenFromLog(out);
  assert.ok(logged); assert.equal(logged, disk);

  const st = await fetch(`http://127.0.0.1:${srv.port}/api/state`).then((r) => r.json());
  assert.equal(st.setup, true);
  assert.equal(st.setupTokenRequired, false);

  const admin = srv.client();
  const r = await admin('POST', '/setup', { username: 'admin', password: 'adminpass1' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(!fs.existsSync(file), 'setup.token is removed after first account');
  const st2 = (await admin('GET', '/state')).data;
  assert.equal(st2.setup, false);
  assert.equal(st2.setupTokenRequired, false);

  assert.equal((await admin('POST', '/setup', { username: 'other', password: 'otherpass1' })).status, 409);
});

test('setup token is required when UIABLE_REQUIRE_SETUP_TOKEN=1', async (t) => {
  const srv = await startServer(t, { env: { UIABLE_REQUIRE_SETUP_TOKEN: '1' } });
  const tok = fs.readFileSync(path.join(srv.data, 'setup.token'), 'utf8').trim();
  const st = await fetch(`http://127.0.0.1:${srv.port}/api/state`).then((r) => r.json());
  assert.equal(st.setupTokenRequired, true);
  assert.match(srv.output(), /required to create the first admin/);

  const a = srv.client();
  assert.equal((await a('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 403);
  assert.equal((await a('POST', '/setup', { username: 'admin', password: 'adminpass1', setupToken: 'wrong-token-value' })).status, 403);
  const r = await a('POST', '/setup', { username: 'admin', password: 'adminpass1', setupToken: tok });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(!fs.existsSync(path.join(srv.data, 'setup.token')));
});

test('sessions: list, current flag, revoke, revoke-others, revoke-all, isolation', async (t) => {
  const srv = await startServer(t);
  const a1 = srv.client();
  assert.equal((await a1('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);
  const a2 = srv.client();
  assert.equal((await a2('POST', '/login', { username: 'admin', password: 'adminpass1' })).status, 200);

  let r = await a1('GET', '/sessions');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const mine = r.data.sessions;
  assert.equal(mine.length, 2);
  assert.ok(mine.every((s) => /^ses_[a-f0-9]{16}$/.test(s.id)));
  assert.equal(mine.filter((s) => s.current).length, 1);
  assert.ok(mine.every((s) => s.device));
  assert.ok(mine.every((s) => s.lastSeen));
  assert.ok(!JSON.stringify(mine).includes('csrf'));

  const otherId = mine.find((s) => !s.current).id;
  // second client sees the other session as current
  const list2 = (await a2('GET', '/sessions')).data.sessions;
  assert.equal(list2.find((s) => s.id === otherId).current, true);

  assert.equal((await a1('POST', '/accounts', { username: 'viewer1', password: 'viewerpass1', role: 'viewer' })).status, 200);
  const v = srv.client();
  assert.equal((await v('POST', '/login', { username: 'viewer1', password: 'viewerpass1' })).status, 200);
  r = await v('GET', '/sessions');
  assert.equal(r.status, 200);
  assert.equal(r.data.sessions.length, 1);
  assert.equal(r.data.sessions[0].current, true);
  assert.ok(!r.data.sessions[0].username || r.data.sessions[0].username === 'viewer1');
  // ?all=1 is admin-only; viewers still only see their own
  r = await v('GET', '/sessions?all=1');
  assert.equal(r.data.sessions.length, 1);
  r = await a1('GET', '/sessions?all=1');
  assert.ok(r.data.sessions.length >= 3, JSON.stringify(r.data));
  assert.ok(r.data.sessions.some((s) => s.username === 'viewer1'));

  const viewerSes = (await v('GET', '/sessions')).data.sessions[0].id;
  assert.equal((await v('DELETE', '/sessions/' + otherId)).status, 403);
  assert.equal((await a1('DELETE', '/sessions/' + viewerSes)).status, 200, 'admin may revoke another account');

  r = await a1('DELETE', '/sessions/' + otherId);
  assert.equal(r.status, 200);
  assert.equal(r.data.current, false);
  assert.equal((await a2('GET', '/sessions')).status, 401);

  const a3 = srv.client();
  assert.equal((await a3('POST', '/login', { username: 'admin', password: 'adminpass1' })).status, 200);
  const a4 = srv.client();
  assert.equal((await a4('POST', '/login', { username: 'admin', password: 'adminpass1' })).status, 200);
  r = await a1('POST', '/sessions/revoke-others');
  assert.equal(r.status, 200);
  assert.ok(r.data.revoked >= 1);
  assert.equal((await a1('GET', '/sessions')).status, 200);
  assert.equal((await a1('GET', '/sessions')).data.sessions.length, 1);
  assert.equal((await a3('GET', '/sessions')).status, 401);
  assert.equal((await a4('GET', '/sessions')).status, 401);

  r = await a1('POST', '/sessions/revoke-all');
  assert.equal(r.status, 200);
  assert.equal((await a1('GET', '/sessions')).status, 401);
});
