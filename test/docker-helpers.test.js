'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const docker = require('../server/docker');

test('maskEnv hides secret-looking values and URL credentials', () => {
  const r = docker.maskEnv(['PATH=/usr/bin', 'DB_PASSWORD=hunter2', 'API_KEY=abc', 'GITHUB_TOKEN=ghp_x', 'DATABASE_URL=postgres://u:pw@db:5432/x', 'TZ=Europe/London', 'EMPTY=', 'NOEQUALS']);
  const env = Object.fromEntries(r.env.map((e) => { const i = e.indexOf('='); return i < 0 ? [e, null] : [e.slice(0, i), e.slice(i + 1)]; }));
  assert.equal(env.PATH, '/usr/bin'); assert.equal(env.TZ, 'Europe/London');
  for (const k of ['DB_PASSWORD', 'API_KEY', 'GITHUB_TOKEN']) { assert.notEqual(env[k], { DB_PASSWORD: 'hunter2', API_KEY: 'abc', GITHUB_TOKEN: 'ghp_x' }[k]); assert.ok(r.masked.includes(k)); }
  assert.ok(!env.DATABASE_URL.includes('pw')); assert.ok(env.DATABASE_URL.includes('db:5432')); assert.ok(r.masked.includes('DATABASE_URL'));
  assert.ok(!JSON.stringify(r).includes('hunter2'));
  assert.ok(!r.masked.includes('PATH'));
});

test('parseImageRef: names, tags, digests, registries; IDs are not pullable', () => {
  assert.ok(docker.parseImageRef('nginx'));
  assert.ok(docker.parseImageRef('ghcr.io/org/app:1.2'));
  assert.ok(docker.parseImageRef('localhost:5000/app'));
  assert.equal(docker.parseImageRef('sha256:' + 'a'.repeat(64)), null);
  assert.equal(docker.parseImageRef('a'.repeat(64)), null);
  assert.equal(docker.parseImageRef(''), null);
});

test('buildCreateSpec keeps settings, first network in create, the rest connected after', () => {
  const insp = {
    Id: 'abcdef1234567890', Name: '/web',
    Config: { Hostname: 'abcdef123456', Image: 'nginx:latest', Env: ['A=1'], Labels: { x: 'y' }, ExposedPorts: { '80/tcp': {} }, Cmd: ['nginx'] },
    HostConfig: { Binds: ['/srv:/usr/share/nginx/html:ro'], PortBindings: { '80/tcp': [{ HostPort: '8080' }] }, RestartPolicy: { Name: 'unless-stopped' }, NetworkMode: 'frontend' },
    NetworkSettings: { Networks: { frontend: { Aliases: ['web', 'abcdef123456'], IPAMConfig: null }, backend: { Aliases: ['web'] } } },
  };
  const { spec, extraNetworks } = docker.buildCreateSpec(insp, 'nginx:latest');
  assert.equal(spec.Image, 'nginx:latest');
  assert.equal(spec.Hostname, undefined, 'auto hostname (short id) is dropped');
  assert.deepEqual(spec.Env, ['A=1']);
  assert.deepEqual(spec.HostConfig.PortBindings, insp.HostConfig.PortBindings);
  assert.deepEqual(spec.HostConfig.Binds, insp.HostConfig.Binds);
  assert.equal(spec.HostConfig.RestartPolicy.Name, 'unless-stopped');
  assert.deepEqual(Object.keys(spec.NetworkingConfig.EndpointsConfig), ['frontend']);
  assert.deepEqual(extraNetworks.map((n) => n.name), ['backend']);

  const host = docker.buildCreateSpec(Object.assign({}, insp, { Config: Object.assign({}, insp.Config, { Hostname: 'myhost' }), HostConfig: Object.assign({}, insp.HostConfig, { NetworkMode: 'host' }) }), 'nginx:1');
  assert.equal(host.spec.Hostname, 'myhost');
  assert.equal(host.extraNetworks.length, 0);
  assert.ok(!host.spec.NetworkingConfig || !Object.keys(host.spec.NetworkingConfig.EndpointsConfig || {}).length);
});

test('applyEnvPatch merges, updates and deletes keys', () => {
  const out = require('../server/docker').applyEnvPatch(['A=1', 'B=2'], { B: '3', C: '4', A: null });
  assert.deepEqual(out.sort(), ['B=3', 'C=4'].sort());
  assert.deepEqual(require('../server/docker').applyEnvPatch([], ['X=y']), ['X=y']);
});

test('isRootUser treats empty, root and uid 0 as root', () => {
  const { isRootUser } = require('../server/docker');
  assert.equal(isRootUser(''), true);
  assert.equal(isRootUser('root'), true);
  assert.equal(isRootUser('0'), true);
  assert.equal(isRootUser('0:0'), true);
  assert.equal(isRootUser('nobody'), false);
  assert.equal(isRootUser('www-data'), false);
});

test('parsePorts accepts host:container[/proto] and optional host IP', () => {
  const { parsePorts, parsePortLine } = require('../server/docker');
  const a = parsePorts('8080:80\n127.0.0.1:8443:443/tcp\n');
  assert.deepEqual(a.ExposedPorts, { '80/tcp': {}, '443/tcp': {} });
  assert.deepEqual(a.PortBindings['80/tcp'], [{ HostPort: '8080' }]);
  assert.deepEqual(a.PortBindings['443/tcp'], [{ HostIp: '127.0.0.1', HostPort: '8443' }]);

  const v6 = parsePorts(['[::1]:5353:53/udp']);
  assert.deepEqual(v6.PortBindings['53/udp'], [{ HostIp: '::1', HostPort: '5353' }]);

  assert.equal(parsePortLine('  # comment'), null);
  assert.throws(() => parsePorts('80'), /host:container/);
  assert.throws(() => parsePorts('0:80'), /host port/);
  assert.throws(() => parsePorts('8080:65536'), /container port/);
  assert.throws(() => parsePorts('8080:80/icmp'), /protocol/);
  assert.throws(() => parsePorts('999.0.0.1:80:80'), /host IP/);
  assert.throws(() => parsePorts('::1:80:80'), /brackets/);
});

test('parseVolumes accepts named volumes and binds, including :ro', () => {
  const { parseVolumes, parseVolumeLine } = require('../server/docker');
  assert.deepEqual(parseVolumes('data:/var/lib/app\n/home/app/data:/data:ro\n'), [
    'data:/var/lib/app',
    '/home/app/data:/data:ro',
  ]);
  assert.equal(parseVolumeLine('./site:/usr/share/nginx/html').bind, true);
  assert.equal(parseVolumeLine('data:/var').bind, false);
  assert.throws(() => parseVolumes('/data'), /source:target/);
  assert.throws(() => parseVolumes('data:relative'), /absolute/);
  assert.throws(() => parseVolumes('data:/var:foo'), /mode/);
  assert.throws(() => parseVolumes('bad name:/var'), /source/);
});

test('parseCreateOptions requires an image and combines ports and volumes', () => {
  const { parseCreateOptions } = require('../server/docker');
  assert.throws(() => parseCreateOptions({}), /image is required/);
  const o = parseCreateOptions({
    image: 'nginx:alpine',
    ports: ['8080:80'],
    volumes: ['data:/usr/share/nginx/html', '/tmp/cache:/cache:ro'],
  });
  assert.equal(o.image, 'nginx:alpine');
  assert.deepEqual(o.binds, ['data:/usr/share/nginx/html', '/tmp/cache:/cache:ro']);
  assert.deepEqual(o.ports.PortBindings['80/tcp'], [{ HostPort: '8080' }]);
});
