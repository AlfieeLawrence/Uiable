'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../server/alerts-checks');

test('parseMdstat flags arrays with missing disks', () => {
  const text = 'Personalities : [raid1]\nmd0 : active raid1 sda1[0] sdb1[1]\n      1024 blocks [2/2] [UU]\nmd1 : active raid1 sdc1[0] sdd1[1]\n      2048 blocks [2/1] [U_]\n';
  const d = c.parseMdstat(text);
  assert.equal(d.length, 1);
  assert.equal(d[0].name, 'md1');
  assert.equal(d[0].status, 'U_');
  assert.deepEqual(c.parseMdstat('unused devices: <none>\n'), []);
});

test('parseZpoolStatus, fail2ban, cert days, container health, rule keys', () => {
  const z = c.parseZpoolStatus('  pool: tank\n state: DEGRADED\n  scan: scrub canceled on Mon\n');
  assert.equal(z.pools[0].name, 'tank');
  assert.equal(z.pools[0].state, 'DEGRADED');
  assert.equal(z.scrubFailed, true);
  const ok = c.parseZpoolStatus('all pools are healthy\n');
  assert.equal(ok.unhealthy, false);
  assert.deepEqual(c.parseFail2banStatus('Number of jail: 1\nJail list:\tsshd\nCurrently banned: 12\n'), { banned: 12, jails: ['sshd'] });
  assert.ok(c.certNotAfterToDays(new Date(Date.now() + 10 * 86400 * 1000).toUTCString()) < 11);
  const issues = c.containerHealthIssues([
    { Names: ['/web'], State: 'running', Status: 'Up 3 minutes (unhealthy)' },
    { Names: ['/api'], State: 'restarting', Status: 'Restarting (1) 2 seconds ago' },
  ]);
  assert.deepEqual(issues.unhealthy, ['web']);
  assert.deepEqual(issues.looping, ['api']);
  assert.equal(c.ruleKeyForEvent('backup:bk_1'), 'backup');
  assert.equal(c.ruleKeyForEvent('update.failure'), 'update');
  assert.equal(c.ruleKeyForEvent('bruteforce:1.2.3.4'), 'bruteForce');
  assert.equal(c.ruleKeyForEvent('ctrhealth:web'), 'containerHealth');
  const merged = c.mergeRules({ cpu: { enabled: false, above: 80 } });
  assert.equal(merged.cpu.enabled, false);
  assert.equal(merged.cpu.above, 80);
  assert.equal(merged.raid.enabled, true);
  assert.equal(merged.ssl.days, 21);
});
