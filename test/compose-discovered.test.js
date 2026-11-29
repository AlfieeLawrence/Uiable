'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { discoveredFrom } = require('../server/compose');

test('discoveredFrom lists label projects that are not in the managed set', () => {
  const ctrs = [
    { State: 'running', Labels: { 'com.docker.compose.project': 'managed', 'com.docker.compose.project.working_dir': '/opt/managed' } },
    { State: 'running', Labels: { 'com.docker.compose.project': 'other', 'com.docker.compose.project.working_dir': '/srv/other', 'com.docker.compose.project.config_files': 'compose.yml' } },
    { State: 'exited', Labels: { 'com.docker.compose.project': 'other' } },
    { State: 'running', Labels: {} },
  ];
  const d = discoveredFrom(ctrs, ['managed']);
  assert.equal(d.length, 1);
  assert.equal(d[0].name, 'other');
  assert.equal(d[0].discovered, true);
  assert.equal(d[0].state.total, 2);
  assert.equal(d[0].state.running, 1);
  assert.equal(d[0].path, '/srv/other');
});
