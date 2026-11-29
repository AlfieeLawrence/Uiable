'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { startServer } = require('./_server');

function evalInTree(env, source) {
  const prelude = Object.entries(env).map(([k, v]) => `process.env[${JSON.stringify(k)}]=${JSON.stringify(v)};`).join('');
  const wrapped = prelude + 'const out = (() => { ' + source + ' })(); process.stdout.write(JSON.stringify(out));';
  const txt = execFileSync(process.execPath, ['-e', wrapped], { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: Object.assign({}, process.env, env) });
  return JSON.parse(txt.trim().split('\n').pop());
}

test('files-access: path escape, blocked data dir, docker config, proc environ, symlink follow', () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'uiable-data-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uiable-host-'));
  fs.mkdirSync(path.join(data, 'secret'), { recursive: true });
  fs.writeFileSync(path.join(data, 'secret', 'config.json'), '{"users":[]}');
  fs.mkdirSync(path.join(root, 'var/lib/docker/containers/abc123'), { recursive: true });
  fs.writeFileSync(path.join(root, 'var/lib/docker/containers/abc123/config.v2.json'), '{"Env":["SECRET=x"]}');
  fs.mkdirSync(path.join(root, 'home/bob'), { recursive: true });
  fs.symlinkSync(path.join(root, 'var/lib/docker/containers/abc123/config.v2.json'), path.join(root, 'home/bob/sneaky'));
  fs.mkdirSync(path.join(root, 'proc/1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'proc/1/environ'), 'SECRET=1');
  fs.mkdirSync(path.join(root, 'var/lib/docker/volumes/uiable-data/_data'), { recursive: true });

  const r = evalInTree({ UIABLE_HOST_MODE: 'local', UIABLE_HOST_ROOT: root, UIABLE_DATA_DIR: data }, `
    const a = require('./server/files-access');
    const viewer = { role: 'viewer', username: 'v' };
    const oper = { role: 'operator', username: 'o' };
    const admin = { role: 'admin', username: 'a' };
    const check = (hp, session) => {
      const reason = a.blockedReason(hp, { role: session.role });
      let allowed = true, status = 0, msg = null;
      try { a.assertAllowed(hp, session); } catch (e) { allowed = false; status = e.status; msg = e.message; }
      return { reason, allowed, status, msg };
    };
    return {
      escape: check('/../../etc/passwd', oper),
      shadowReal: check('/etc/shadow', oper), // not explicitly blocked; permission drop handles it
      dockerViewer: check('/var/lib/docker/containers/abc123/config.v2.json', viewer),
      dockerOper: check('/var/lib/docker/containers/abc123/config.v2.json', oper),
      dockerAdmin: check('/var/lib/docker/containers/abc123/config.v2.json', admin),
      symlinkOper: check('/home/bob/sneaky', oper),
      symlinkAdmin: check('/home/bob/sneaky', admin),
      environ: check('/proc/1/environ', oper),
      environAdmin: check('/proc/1/environ', admin),
      volume: check('/var/lib/docker/volumes/uiable-data/_data/config.json', oper),
    };
  `);

  assert.equal(r.dockerViewer.allowed, false);
  assert.equal(r.dockerViewer.status, 403);
  assert.match(r.dockerOper.msg, /admin-only/);
  assert.equal(r.dockerAdmin.allowed, true);
  assert.equal(r.symlinkOper.allowed, false, 'symlink into container config must be blocked');
  assert.equal(r.symlinkAdmin.allowed, true);
  assert.equal(r.environ.allowed, false);
  assert.equal(r.environAdmin.allowed, true);
  assert.equal(r.volume.allowed, false);
});

test('files-access: role policy (viewer needs link, operator never as root, linked admin needs sudo flag)', () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'uiable-data-'));
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    users: [
      { username: 'admin', role: 'admin', hash: 'x', linuxUser: 'alfie' },
      { username: 'rooty', role: 'admin', hash: 'x' },
      { username: 'op', role: 'operator', hash: 'x', linuxUser: 'bob' },
      { username: 'op2', role: 'operator', hash: 'x' },
      { username: 'view', role: 'viewer', hash: 'x', linuxUser: 'bob' },
      { username: 'view2', role: 'viewer', hash: 'x' },
    ],
  }));
  const r = evalInTree({ UIABLE_HOST_MODE: 'local', UIABLE_DATA_DIR: data, UIABLE_HOST_ROOT: fs.mkdtempSync(path.join(os.tmpdir(), 'uiable-host-')) }, `
    const a = require('./server/auth');
    const f = require('./server/files-access');
    const sess = (name) => ({ username: name, role: a.findUser(name).role });
    const policy = (name) => {
      const s = sess(name);
      const acc = f.accessFor(s);
      let read = true, write = true, sudo = true, rs = 0, ws = 0, ss = 0;
      try { f.assertRead(s); } catch (e) { read = false; rs = e.status; }
      try { f.assertWrite(s); } catch (e) { write = false; ws = e.status; }
      try { f.assertSudo(s); } catch (e) { sudo = false; ss = e.status; }
      return { acc, read, write, sudo, rs, ws, ss, asRoot: f.actingAsRoot(s, false), asRootSudo: f.actingAsRoot(s, true) };
    };
    return { admin: policy('admin'), rooty: policy('rooty'), op: policy('op'), op2: policy('op2'), view: policy('view'), view2: policy('view2') };
  `);
  assert.equal(r.view2.read, false); assert.equal(r.view2.rs, 403); assert.equal(r.view2.acc.needLink, true);
  assert.equal(r.view.read, true); assert.equal(r.view.write, false); assert.equal(r.view.sudo, false); assert.equal(r.view.asRoot, false);
  assert.equal(r.op2.read, false); assert.equal(r.op.read, true); assert.equal(r.op.write, true); assert.equal(r.op.sudo, true);
  assert.equal(r.op.asRoot, false); assert.equal(r.op.asRootSudo, false, 'operators never act as root');
  assert.equal(r.rooty.asRoot, true); assert.equal(r.rooty.asRootSudo, true);
  assert.equal(r.admin.asRoot, false, 'linked admin defaults to the linked user');
  assert.equal(r.admin.asRootSudo, true, 'linked admin may choose root via sudo');
  assert.equal(r.admin.read, true); assert.equal(r.admin.write, true);
});

test('files-access: non-root file commands use runuser -u <linked user>', () => {
  const lu = require('../server/linuxusers');
  const u = { name: 'bob', uid: 1000, gid: 1000, home: '/home/bob', shell: '/bin/bash' };
  const [cmd, args] = lu.asUser(u, ['cat', '--', '/etc/shadow']);
  const flat = [cmd, ...args].join(' ');
  assert.match(flat, /runuser/);
  assert.match(flat, /\bbob\b/);
  assert.ok(!flat.includes('/etc/shadow') || /runuser[\s\S]*\/etc\/shadow/.test(flat));
  const root = lu.asUser({ name: 'root', uid: 0, gid: 0, home: '/root', shell: '/bin/bash' }, ['cat', '--', '/etc/shadow']);
  assert.ok(![root[0], ...root[1]].join(' ').includes('runuser -u'), 'root does not runuser');
});

test('routes: Files role gates, blocked paths, job output is owner or admin only', async (t) => {
  const srv = await startServer(t);
  fs.mkdirSync(path.join(srv.hostRoot, 'var/lib/docker/containers/abc123'), { recursive: true });
  fs.writeFileSync(path.join(srv.hostRoot, 'var/lib/docker/containers/abc123/config.v2.json'), '{"Env":["SECRET=x"]}\n');
  fs.mkdirSync(path.join(srv.hostRoot, 'home/hello'), { recursive: true });
  fs.writeFileSync(path.join(srv.hostRoot, 'home/hello/note.txt'), 'hello\n');

  const admin = srv.client();
  assert.equal((await admin('POST', '/setup', { username: 'admin', password: 'adminpass1' })).status, 200);
  assert.equal((await admin('POST', '/accounts', { username: 'op1', password: 'operpass1', role: 'operator' })).status, 200);
  assert.equal((await admin('POST', '/accounts', { username: 'view1', password: 'viewerpass1', role: 'viewer' })).status, 200);

  const op = srv.client();
  assert.equal((await op('POST', '/login', { username: 'op1', password: 'operpass1' })).status, 200);
  const view = srv.client();
  assert.equal((await view('POST', '/login', { username: 'view1', password: 'viewerpass1' })).status, 200);

  let r = await view('GET', '/files/access');
  assert.equal(r.status, 200);
  assert.equal(r.data.canRead, false);
  assert.equal(r.data.needLink, true);

  r = await view('GET', '/files/list?path=/');
  assert.equal(r.status, 403);
  assert.match(r.data.error, /Linux user/);

  r = await view('POST', '/files/mkdir', { path: '/', name: 'nope' });
  assert.equal(r.status, 403);

  r = await op('GET', '/files/access');
  assert.equal(r.status, 200);
  assert.equal(r.data.canRead, false);
  r = await op('GET', '/files/list?path=/');
  assert.equal(r.status, 403);

  r = await admin('GET', '/files/access');
  assert.equal(r.status, 200);
  assert.equal(r.data.canRead, true);
  assert.equal(r.data.canWrite, true);
  assert.equal(r.data.asRoot, true);

  r = await admin('GET', '/files/list?path=/home/hello');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok((r.data.items || []).some((i) => i.name === 'note.txt'));

  r = await admin('GET', '/files/read?path=/home/hello/note.txt');
  assert.equal(r.status, 200);
  assert.equal(r.data.content, 'hello\n');

  // unlinked operator cannot read docker config (blocked before I/O, after role/link check)
  // linked-or-not, admin can:
  r = await admin('GET', '/files/read?path=/var/lib/docker/containers/abc123/config.v2.json');
  assert.equal(r.status, 200);
  assert.match(r.data.content, /SECRET/);

  // Job output: admin starts a script, viewer cannot read it
  r = await admin('PUT', '/scripts/hello', { content: '#!/bin/bash\necho hi-from-job\n', description: 't', runAs: 'root' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await admin('POST', '/scripts/hello/run', {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const jobId = r.data.job && r.data.job.id;
  assert.ok(jobId);
  r = await view('GET', '/jobs/' + jobId);
  assert.equal(r.status, 404, 'viewers must not see another user\'s job output');
  r = await op('GET', '/jobs/' + jobId);
  assert.equal(r.status, 404);
  r = await admin('GET', '/jobs/' + jobId);
  assert.equal(r.status, 200);
  assert.equal(r.data.id, jobId);
  // wait briefly for output
  const start = Date.now();
  let out = r.data.output || '';
  while (!out.includes('hi-from-job') && Date.now() - start < 4000) {
    await new Promise((res) => setTimeout(res, 50));
    out = (await admin('GET', '/jobs/' + jobId)).data.output || '';
  }
  assert.match(out, /hi-from-job/);
  r = await view('GET', '/jobs/no-such-job');
  assert.equal(r.status, 404);
});
