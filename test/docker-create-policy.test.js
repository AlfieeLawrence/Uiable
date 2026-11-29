'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./_server');

test('POST /docker/containers: port/volume validation and operator bind policy', async (t) => {
  const srv = await startServer(t);
  const admin = srv.client();
  assert.equal((await admin('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);
  assert.equal((await admin('POST', '/accounts', { username: 'op1', password: 'operpass1', role: 'operator' })).status, 200);
  const op = srv.client();
  assert.equal((await op('POST', '/login', { username: 'op1', password: 'operpass1' })).status, 200);

  let r = await op('POST', '/docker/containers', { name: 'web' });
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.match(r.data.error, /image is required/);

  r = await op('POST', '/docker/containers', { image: 'nginx:alpine', ports: ['nope'] });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /port mapping/i);

  r = await op('POST', '/docker/containers', { image: 'nginx:alpine', volumes: ['/data'] });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /source:target/);

  r = await op('POST', '/docker/containers', { image: 'nginx:alpine', volumes: ['/:/host'] });
  assert.equal(r.status, 403, JSON.stringify(r.data));
  assert.match(r.data.error, /admin/i);
  assert.match(r.data.error, /host-root/);

  r = await op('POST', '/docker/containers', { image: 'nginx:alpine', volumes: ['/var/run/docker.sock:/var/run/docker.sock'] });
  assert.equal(r.status, 403);
  assert.match(r.data.error, /sensitive bind/);

  r = await op('POST', '/docker/containers', { image: 'nginx:alpine', volumes: ['/etc:/etc:ro'] });
  assert.equal(r.status, 403);
  assert.match(r.data.error, /sensitive bind/);

  // Operators may use named volumes, relative binds, and non-sensitive host paths.
  // Validation and policy run before the engine is contacted, so a missing socket is 503 — not 403.
  r = await op('POST', '/docker/containers', {
    image: 'nginx:alpine',
    ports: ['8080:80', '127.0.0.1:8443:443/tcp'],
    volumes: ['data:/usr/share/nginx/html', '/tmp/uiable-cache:/cache:ro'],
  });
  assert.ok(r.status === 200 || r.status === 503, 'operator safe create should pass the policy gate: ' + r.status + ' ' + JSON.stringify(r.data));

  r = await admin('POST', '/docker/containers', { image: 'nginx:alpine', volumes: ['/:/host', '/var/run/docker.sock:/var/run/docker.sock'] });
  assert.ok(r.status === 200 || r.status === 503, 'admin may bind host-root and sensitive paths: ' + r.status + ' ' + JSON.stringify(r.data));
});
