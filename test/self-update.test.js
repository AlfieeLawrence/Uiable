'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const su = require('../server/self-update');

const SOURCE_COMPOSE = `
services:
  uiable:
    build: .
    image: uiable:local
    pull_policy: build
`;
const IMAGE_COMPOSE = `
services:
  uiable:
    image: ghcr.io/alfieelawrence/uiable:1.2.8
    pull_policy: always
`;

test('detectInstallKind: source-tree vs image, with env override', () => {
  assert.equal(su.detectInstallKind({ composeText: SOURCE_COMPOSE }), 'source');
  assert.equal(su.detectInstallKind({ composeText: IMAGE_COMPOSE }), 'image');
  assert.equal(su.detectInstallKind({ composeText: SOURCE_COMPOSE, env: { UIABLE_UPDATE_MODE: 'image' } }), 'image');
  assert.equal(su.detectInstallKind({ composeText: IMAGE_COMPOSE, env: { UIABLE_UPDATE_MODE: 'source' } }), 'source');
  assert.equal(su.detectInstallKind({ composeText: '' }), 'source');
});

test('parseImageDigest + planImageApply read a published digest and keep source zip planning separate', () => {
  const text = `
abc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abc1  uiable.zip
ghcr.io/alfieelawrence/uiable:1.2.9 sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd
`;
  assert.equal(
    su.parseImageDigest(text, { repo: 'ghcr.io/alfieelawrence/uiable', tag: '1.2.9' }),
    'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd'
  );
  const rel = { tag_name: 'v1.2.9' };
  const plan = su.planImageApply(rel, { checksumText: text });
  assert.equal(plan.latest, '1.2.9');
  assert.equal(plan.digest, 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd');
  assert.equal(plan.ref, 'ghcr.io/alfieelawrence/uiable@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd');
  const byTag = su.planImageApply(rel, { checksumText: 'no image digest here' });
  assert.equal(byTag.ref, 'ghcr.io/alfieelawrence/uiable:1.2.9');
  assert.equal(byTag.digest, null);
});

test('helperRunArgs mounts the docker socket and the compose/status paths', () => {
  const { args, name, script } = su.helperRunArgs({
    action: 'apply',
    image: 'ghcr.io/alfieelawrence/uiable:1.2.9',
    previous: 'sha256:aaa',
    expectDigest: 'sha256:bbb',
    composeDir: '/opt/uiable',
    statusFile: '/var/lib/docker/volumes/uiable-data/_data/update-status.json',
    healthUrl: 'http://127.0.0.1:8080/api/health',
    helperImage: 'docker:27-cli',
  });
  assert.match(name, /^uiable-update-helper-/);
  assert.ok(args.includes('-d'));
  assert.ok(args.includes('--rm'));
  assert.ok(args.includes('--network'));
  assert.ok(args.includes('host'));
  assert.ok(args.includes('/var/run/docker.sock:/var/run/docker.sock'));
  assert.ok(args.includes('/opt/uiable:/opt/uiable'));
  assert.ok(args.includes('UIABLE_ACTION=apply'));
  assert.ok(args.includes('UIABLE_IMAGE=ghcr.io/alfieelawrence/uiable:1.2.9'));
  assert.ok(args.includes('docker:27-cli'));
  assert.ok(args.includes('sh'));
  assert.ok(fs.existsSync(script) || script.endsWith('uiable-image-update.sh'));
});

test('image-update helper script is valid sh', () => {
  const p = path.join(__dirname, '..', 'scripts', 'uiable-image-update.sh');
  const r = spawnSync('sh', ['-n', p], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
});
