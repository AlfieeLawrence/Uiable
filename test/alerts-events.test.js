'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./_server');

test('alerts events: list, acknowledge one, acknowledge all; ids are stable', async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'uiable-data-'));
  const history = [
    { t: '2026-01-01T00:00:00.000Z', key: 'cpu', title: 'CPU 99%', body: 'hot' },
    { t: '2026-01-01T00:05:00.000Z', key: 'disk:/', title: 'Disk / 95%', body: 'full' },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n';
  fs.writeFileSync(path.join(data, 'alerts-history.jsonl'), history);
  fs.writeFileSync(path.join(data, 'alerts.json'), JSON.stringify({ enabled: false }));
  const srv = await startServer(t, { data });
  const admin = srv.client();
  assert.equal((await admin('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);

  let r = await admin('GET', '/alerts/events');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.events.length, 2);
  assert.ok(r.data.events.every((e) => /^alrt_/.test(e.id)));
  assert.equal(r.data.unacked, 2);
  const id = r.data.events.find((e) => e.key === 'cpu').id;

  r = await admin('POST', '/alerts/events/' + id + '/ack');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.acked, 1);
  r = await admin('GET', '/alerts/events?acked=0');
  assert.equal(r.data.events.length, 1);
  assert.equal(r.data.events[0].key, 'disk:/');
  r = await admin('GET', '/alerts/history');
  const cpu = r.data.events.find((e) => e.key === 'cpu');
  assert.equal(cpu.acked, true);
  assert.ok(cpu.ackedAt);
  assert.equal(cpu.ackedBy, 'admin');

  r = await admin('POST', '/alerts/acknowledge', { all: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.acked, 1);
  r = await admin('GET', '/alerts/events?acked=0');
  assert.equal(r.data.events.length, 0);
  r = await admin('GET', '/alerts/events?acked=1');
  assert.equal(r.data.events.length, 2);

  assert.equal((await admin('POST', '/alerts/events/ack', {})).status, 400);
});
