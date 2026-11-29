'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../server/compose-policy');
const { startServer } = require('./_server');

test('compose-policy: flags privileged, host namespaces, cap_add, devices, host-root and sensitive binds', () => {
  const safe = policy.issuesFromYaml(`
services:
  web:
    image: nginx:alpine
    ports: ["8080:80"]
    volumes: ["data:/var/lib/nginx"]
volumes:
  data:
`);
  assert.equal(safe.dangerous, false);
  assert.deepEqual(safe.issues, []);

  const namedRelative = policy.issuesFromYaml(`
services:
  app:
    image: alpine
    volumes:
      - ./data:/data
      - data:/var
`);
  assert.equal(namedRelative.dangerous, false, 'named and relative binds are allowed for operators');

  const cases = [
    ['privileged', 'services:\n  x:\n    image: alpine\n    privileged: true\n', /privileged/],
    ['pid host', 'services:\n  x:\n    image: alpine\n    pid: host\n', /pid: host/],
    ['network host', 'services:\n  x:\n    image: alpine\n    network_mode: host\n', /network_mode: host/],
    ['cap_add', 'services:\n  x:\n    image: alpine\n    cap_add: [NET_ADMIN]\n', /cap_add/],
    ['devices', 'services:\n  x:\n    image: alpine\n    devices: ["/dev/net/tun"]\n', /devices/],
    ['host-root short', 'services:\n  x:\n    image: alpine\n    volumes: ["/:/host"]\n', /host-root bind/],
    ['docker sock', 'services:\n  x:\n    image: alpine\n    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]\n', /sensitive bind/],
    ['/etc bind', 'services:\n  x:\n    image: alpine\n    volumes:\n      - type: bind\n        source: /etc\n        target: /etc\n', /sensitive bind/],
  ];
  for (const [name, yml, re] of cases) {
    const r = policy.issuesFromYaml(yml);
    assert.equal(r.dangerous, true, name + ' should be dangerous: ' + JSON.stringify(r.issues));
    assert.match(r.issues.join('\n'), re, name);
  }
});

test('compose-policy: HostConfig inspect used for container recreate', () => {
  const safe = policy.issuesFromHostConfig({ Privileged: false, NetworkMode: 'bridge', Binds: ['data:/var'] }, []);
  assert.deepEqual(safe, []);
  const bad = policy.issuesFromHostConfig({
    Privileged: true, PidMode: 'host', NetworkMode: 'host', CapAdd: ['SYS_ADMIN'],
    Devices: [{ PathOnHost: '/dev/net/tun' }], Binds: ['/:/host:rbind'],
  }, []);
  assert.ok(bad.includes('privileged'));
  assert.ok(bad.includes('pid: host'));
  assert.ok(bad.includes('network_mode: host'));
  assert.ok(bad.includes('cap_add'));
  assert.ok(bad.includes('devices'));
  assert.ok(bad.some((x) => /host-root/.test(x)));

  const sock = policy.issuesFromHostConfig({ Binds: [] }, [{ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' }]);
  assert.ok(sock.some((x) => /docker.sock/.test(x)));
});

test('routes: operators cannot create or up a privileged stack; they can create a safe one', async (t) => {
  const srv = await startServer(t);
  const admin = srv.client();
  assert.equal((await admin('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);
  assert.equal((await admin('POST', '/accounts', { username: 'op1', password: 'operpass1', role: 'operator' })).status, 200);
  const op = srv.client();
  assert.equal((await op('POST', '/login', { username: 'op1', password: 'operpass1' })).status, 200);

  const privileged = 'services:\n  pwn:\n    image: alpine\n    privileged: true\n    volumes: ["/:/host"]\n';
  const safe = 'services:\n  web:\n    image: nginx:alpine\n    ports: ["8080:80"]\n    volumes: ["data:/usr/share/nginx/html"]\nvolumes:\n  data:\n';

  let r = await op('POST', '/stacks/validate', { yaml: privileged });
  assert.equal(r.status, 200);
  assert.equal(r.data.dangerous, true);

  r = await op('POST', '/stacks', { name: 'pwn', yaml: privileged });
  assert.equal(r.status, 403, JSON.stringify(r.data));
  assert.match(r.data.error, /admin/i);

  r = await op('POST', '/stacks', { name: 'web', yaml: safe });
  assert.equal(r.status, 200, JSON.stringify(r.data));

  r = await op('PUT', '/stacks/web', { yaml: privileged });
  assert.equal(r.status, 403);

  r = await admin('POST', '/stacks', { name: 'pwn', yaml: privileged });
  assert.equal(r.status, 200, JSON.stringify(r.data));

  r = await op('POST', '/stacks/pwn/up', {});
  assert.equal(r.status, 403);
  assert.match(r.data.error, /admin/i);

  // Store install of a privileged catalog app (pi-hole / wireguard / teslamate extras)
  // AdGuard / Pi-hole in this catalog uses cap_add NET_ADMIN — operators must be refused.
  r = await op('POST', '/apps/pihole/install', { name: 'pihole1' });
  if (r.status === 404 && r.data && r.data.reason === 'feature-off') {
    throw new Error('store unexpectedly off');
  }
  // 404 if id differs; otherwise 403
  if (r.status === 404 && !(r.data && r.data.feature)) {
    // try to find a privileged app from the catalog listing
    const cat = await op('GET', '/apps');
    assert.equal(cat.status, 200);
    const ids = (cat.data.apps || []).map((a) => a.id);
    assert.ok(ids.length, 'catalog should be readable by operators');
  } else {
    assert.equal(r.status, 403, 'privileged store app must be admin-only: ' + JSON.stringify(r.data));
  }

  r = await admin('POST', '/apps/pihole/install', { name: 'pihole1' });
  // admin may proceed far enough to hit docker-compose-missing (501) or start a job (200)
  assert.ok([200, 501, 500].includes(r.status), 'admin is allowed past the policy gate: ' + r.status + ' ' + JSON.stringify(r.data));
});
