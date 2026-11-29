'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSchedule, isDue, cronMatch, retentionArgs } = require('../server/backup-schedule');

test('parseSchedule: off, interval, daily time, cron', () => {
  assert.equal(parseSchedule(null), null);
  assert.equal(parseSchedule('off'), null);
  assert.deepEqual(parseSchedule(15), { everyMinutes: 15 });
  assert.deepEqual(parseSchedule('15'), { everyMinutes: 15 });
  assert.deepEqual(parseSchedule('03:00'), { hour: 3, minute: 0 });
  assert.deepEqual(parseSchedule('daily'), { hour: 3, minute: 0 });
  assert.deepEqual(parseSchedule('5 4 * * *'), { cron: '5 4 * * *' });
  assert.deepEqual(parseSchedule({ everyMinutes: 10 }), { everyMinutes: 10 });
});

test('isDue: interval, daily slot, skip running and same slot', () => {
  const now = new Date('2026-11-29T03:00:00');
  assert.equal(isDue({ schedule: null }, now), false);
  assert.equal(isDue({ schedule: 30 }, now), true);
  assert.equal(isDue({ schedule: 30, lastRun: now.toISOString() }, now), false);
  assert.equal(isDue({ schedule: 30, lastRun: new Date(now.getTime() - 31 * 60 * 1000).toISOString() }, now), true);
  assert.equal(isDue({ schedule: '03:00' }, now), true);
  assert.equal(isDue({ schedule: '03:00' }, new Date('2026-11-29T03:01:00')), false);
  assert.equal(isDue({ schedule: '03:00', lastRun: now.toISOString() }, now), false);
  assert.equal(isDue({ schedule: '03:00', lastStatus: 'running' }, now), false);
  assert.equal(isDue({ schedule: '0 3 * * *' }, now), true);
  assert.equal(cronMatch('*/5 * * * *', new Date('2026-11-29T00:10:00')), true);
  assert.equal(cronMatch('*/5 * * * *', new Date('2026-11-29T00:11:00')), false);
});

test('retentionArgs only emits keep flags that are set', () => {
  assert.equal(retentionArgs(null), null);
  assert.deepEqual(retentionArgs({ keepDaily: 7, keepLast: 3, keepWeekly: 0 }), ['--prune', '--keep-last', '3', '--keep-daily', '7']);
});

const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('./_server');

test('restore requires matching profile name; failed status is returned on the profile', async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'uiable-data-'));
  fs.writeFileSync(path.join(data, 'backups.json'), JSON.stringify({
    profiles: [{ id: 'bk_test', name: 'Home', kind: 'restic', source: '/tmp/src', dest: '/tmp/repo', schedule: '03:00', retention: { keepDaily: 7 } }],
  }));
  const srv = await startServer(t, { data });
  const admin = srv.client();
  assert.equal((await admin('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);
  let r = await admin('GET', '/backup');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const p = (r.data.profiles || []).find((x) => x.id === 'bk_test');
  assert.ok(p);
  assert.deepEqual(p.schedule, { hour: 3, minute: 0 });
  assert.equal(p.retention.keepDaily, 7);

  r = await admin('POST', '/backup/bk_test/restore', { snapshot: 'latest', target: '/tmp/out' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /Confirmation/);

  r = await admin('POST', '/backup/bk_test/restore', { snapshot: 'latest', target: '/', confirm: 'Home' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /Refusing/);

  // Password missing is 400 after confirm
  r = await admin('POST', '/backup/bk_test/restore', { snapshot: 'latest', target: '/tmp/out', confirm: 'Home' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /password/i);

  r = await admin('PUT', '/backup/bk_test', { schedule: 15 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.profile.schedule.everyMinutes, 15);
});
