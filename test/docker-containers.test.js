'use strict';
// Fake Docker Engine over a unix socket: the list endpoint must use all=1
// (otherwise stopped containers are missing) and stats must skip them.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./_server');

const CTRS = [
  { Id: 'aa1111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', Names: ['/web'], Image: 'nginx:latest', State: 'running', Status: 'Up 3 days (healthy)', Ports: [{ IP: '0.0.0.0', PublicPort: 8080, PrivatePort: 80, Type: 'tcp' }], Labels: {} },
  { Id: 'bb2222222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', Names: ['/worker'], Image: 'app:1', State: 'exited', Status: 'Exited (0) 2 hours ago', Ports: [], Labels: {} },
  { Id: 'cc3333333333cccccccccccccccccccccccccccccccccccccccccc', Names: ['/failed'], Image: 'app:1', State: 'exited', Status: 'Exited (1) 5 minutes ago', Ports: [], Labels: {} },
  { Id: 'dd4444444444dddddddddddddddddddddddddddddddddddddddddd', Names: ['/paused'], Image: 'redis:7', State: 'paused', Status: 'Up 1 day (Paused)', Ports: [], Labels: {} },
  { Id: 'ee5555555555eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', Names: ['/newone'], Image: 'alpine', State: 'created', Status: 'Created', Ports: [], Labels: {} },
  { Id: 'ff6666666666ffffffffffffffffffffffffffffffffffffffffff', Names: ['/ghost'], Image: 'alpine', State: 'dead', Status: 'Dead', Ports: [], Labels: {} },
];

function startFakeDocker(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uiable-dock-'));
  const sock = path.join(dir, 'docker.sock');
  const hits = { list: [], listAll: 0, listRunningOnly: 0, stats: [] };
  const live = CTRS.map((c) => Object.assign({}, c));
  const server = http.createServer((req, res) => {
    const url = req.url || '';
    const send = (code, body) => { res.statusCode = code; if (body == null) return res.end(); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && url.startsWith('/info')) {
      return send(200, { ServerVersion: '27.0-fake', Containers: live.length, ContainersRunning: live.filter((c) => c.State === 'running').length, Images: 3 });
    }
    if (req.method === 'GET' && url.startsWith('/containers/json')) {
      const all = /[?&]all=(1|true|True)\b/.test(url);
      hits.list.push(url);
      if (all) hits.listAll++; else hits.listRunningOnly++;
      return send(200, all ? live : live.filter((c) => c.State === 'running'));
    }
    const stats = url.match(/^\/containers\/([^/?]+)\/stats/);
    if (req.method === 'GET' && stats) {
      const id = decodeURIComponent(stats[1]);
      hits.stats.push(id);
      const c = live.find((x) => x.Id === id || x.Id.startsWith(id));
      if (!c) return send(404, { message: 'no such container' });
      return send(200, { cpu_stats: { cpu_usage: { total_usage: 20 }, system_cpu_usage: 100, online_cpus: 2 }, precpu_stats: { cpu_usage: { total_usage: 10 }, system_cpu_usage: 80 }, memory_stats: { usage: 1024, limit: 4096 } });
    }
    const act = url.match(/^\/containers\/([^/?]+)\/(start|stop|restart|pause|unpause)(?:\?|$)/);
    if (req.method === 'POST' && act) {
      const c = live.find((x) => x.Id === decodeURIComponent(act[1]) || x.Id.startsWith(decodeURIComponent(act[1])));
      if (!c) return send(404, { message: 'no such container' });
      const a = act[2];
      if (a === 'start' || a === 'restart' || a === 'unpause') { c.State = 'running'; c.Status = 'Up 1 second'; }
      else if (a === 'stop') { c.State = 'exited'; c.Status = 'Exited (0) 1 second ago'; }
      else if (a === 'pause') { c.State = 'paused'; c.Status = 'Up 1 second (Paused)'; }
      return send(204);
    }
    send(404, { message: 'not mocked: ' + req.method + ' ' + url });
  });
  return new Promise((resolve, reject) => {
    server.listen(sock, () => {
      t.after(() => new Promise((res) => server.close(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} res(); })));
      resolve({ sock, hits, live });
    });
    server.on('error', reject);
  });
}

test('GET /docker/containers returns running, exited, paused, created and dead', async (t) => {
  const fake = await startFakeDocker(t);
  const srv = await startServer(t, { env: { DOCKER_SOCK: fake.sock, PODMAN_SOCK: path.join(path.dirname(fake.sock), 'no-podman.sock') } });
  const api = srv.client();
  assert.equal((await api('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);

  const status = await api('GET', '/docker/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.available, true);
  assert.equal(status.data.engine, 'docker');

  const r = await api('GET', '/docker/containers');
  assert.equal(r.status, 200);
  const states = r.data.containers.map((c) => c.State).sort();
  assert.deepEqual(states, ['created', 'dead', 'exited', 'exited', 'paused', 'running']);
  assert.ok(r.data.containers.find((c) => c.Status === 'Exited (0) 2 hours ago'));
  assert.ok(fake.hits.listAll >= 1, 'list called with all=1');
  assert.equal(fake.hits.listRunningOnly, 0, 'must not list running-only');

  const sum = await api('GET', '/docker/stats-summary');
  assert.equal(sum.status, 200);
  assert.deepEqual(Object.keys(sum.data.stats), [CTRS[0].Id]);
  assert.deepEqual(fake.hits.stats, [CTRS[0].Id], 'stats were not fetched for stopped or paused containers');

  const start = await api('POST', '/docker/containers/' + CTRS[1].Id + '/start');
  assert.equal(start.status, 200);
  assert.equal(fake.live.find((c) => c.Id === CTRS[1].Id).State, 'running');

  const pause = await api('POST', '/docker/containers/' + CTRS[0].Id + '/pause');
  assert.equal(pause.status, 200);
  assert.equal(fake.live.find((c) => c.Id === CTRS[0].Id).State, 'paused');
});
