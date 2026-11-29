'use strict';
// Interactive container exec over WebSocket. Operators may not exec as root.
const http = require('http');
const docker = require('./docker');
const auth = require('./auth');

function attach(ws, url, session) {
  const cid = url.searchParams.get('id') || url.searchParams.get('cid');
  if (!cid || !/^[\w.\-]+$/.test(cid)) { ws.close(1008, 'bad container id'); return; }
  if (!auth.atLeast(session.role, 'operator')) { ws.close(1008, 'operator required'); return; }
  const requested = url.searchParams.get('user');
  const user = requested != null && requested !== '' ? requested : (auth.atLeast(session.role, 'admin') ? '' : 'nobody');
  if (docker.isRootUser(user) && !auth.atLeast(session.role, 'admin')) {
    ws.close(1008, 'Operators cannot open a root shell in a container');
    return;
  }
  const cmdParam = url.searchParams.get('cmd');
  const cmd = cmdParam ? [cmdParam] : ['/bin/sh', '-lc', 'if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi'];
  const body = { AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Cmd: cmd };
  if (user) body.User = user;

  const go = async () => {
    const created = await docker._request('POST', '/containers/' + encodeURIComponent(cid) + '/exec', { body });
    if (!created || !created.Id) throw new Error('exec create failed');
    const execId = created.Id;
    const req = http.request({
      socketPath: docker.SOCK,
      path: '/exec/' + encodeURIComponent(execId) + '/start',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: 'docker', Connection: 'Upgrade', Upgrade: 'tcp' },
    });
    req.on('upgrade', (res, sock) => {
      sock.on('data', (d) => { if (ws.readyState === 1) ws.send(d.toString('utf8')); });
      sock.on('close', () => { if (ws.readyState === 1) ws.close(); });
      sock.on('error', () => { if (ws.readyState === 1) ws.close(); });
      ws.on('message', (m) => { try { sock.write(typeof m === 'string' ? m : Buffer.from(m)); } catch (_) {} });
      ws.on('close', () => { try { sock.end(); } catch (_) {} });
    });
    req.on('error', (e) => { if (ws.readyState === 1) { try { ws.send('\r\n' + e.message); } catch (_) {} ws.close(); } });
    // Some engines just return 200 and stream on the response (no upgrade)
    req.on('response', (res) => {
      res.on('data', (d) => { if (ws.readyState === 1) ws.send(d.toString('utf8')); });
      res.on('end', () => { if (ws.readyState === 1) ws.close(); });
      ws.on('message', (m) => { try { req.socket.write(typeof m === 'string' ? m : Buffer.from(m)); } catch (_) {} });
      ws.on('close', () => { try { req.destroy(); } catch (_) {} });
    });
    req.end(JSON.stringify({ Detach: false, Tty: true }));
  };
  go().catch((e) => { try { if (ws.readyState === 1) { ws.send(String(e.message || e)); ws.close(); } } catch (_) {} });
}

module.exports = attach;
