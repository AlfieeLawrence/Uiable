'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ssh = require('../server/ssh-health');

test('ssh-health grades the same way as Connect', () => {
  const t = 'permitrootlogin no\npasswordauthentication no\nkbdinteractiveauthentication no\n';
  assert.deepEqual(ssh.parseEffective(t).permitrootlogin, 'no');
  assert.equal(ssh.grade(ssh.parseEffective(t), 'sshd').status, 'ok');
  assert.equal(ssh.grade(ssh.parseEffective('permitrootlogin yes\npasswordauthentication no\n'), 'sshd').status, 'fail');
  assert.equal(ssh.grade(ssh.parseEffective('permitrootlogin prohibit-password\npasswordauthentication yes\n'), 'file').status, 'warn');
  assert.equal(ssh.grade({}, 'none').status, 'unknown');
});
