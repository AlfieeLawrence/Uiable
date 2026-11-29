'use strict';
/* Docker: containers, images, volumes. */

const ctrHealth = (c) => { const s = c.Status || ''; return /\(unhealthy\)/.test(s) ? 'unhealthy' : /health: starting/.test(s) ? 'starting' : /\(healthy\)/.test(s) ? 'healthy' : null; };
const ctrLevel = (c) => { const h = ctrHealth(c); if (h === 'unhealthy') return 'bad'; if (h === 'starting' || c.State === 'restarting' || c.State === 'paused') return 'warn'; if (c.State === 'running') return 'ok'; if (c.State === 'exited' && !/\(0\)/.test(c.Status || '')) return 'bad'; return ''; };
const ctrBucket = (c) => (c.State === 'running' || c.State === 'restarting') ? 'running' : c.State === 'paused' ? 'paused' : 'stopped';
const ctrShort = (c) => { const h = ctrHealth(c); if (h && c.State === 'running') return h; const s = c.State || 'unknown'; return s.charAt(0).toUpperCase() + s.slice(1); };
const ACT_DONE = { start: 'Started', restart: 'Restarted', pause: 'Paused', unpause: 'Resumed', stop: 'Stopped' };
const CtrStats = { hist: {}, push(id, s) { const h = this.hist[id] || (this.hist[id] = { cpu: [], mem: [] }); h.cpu.push(s.cpu); h.mem.push(s.memUsed); if (h.cpu.length > 40) { h.cpu.shift(); h.mem.shift(); } h.last = s; } };

Pages.docker = (el, params) => {
  if (params[0] === 'c' && params[1]) return containerPage(el, params[1], params[2] || 'overview');
  let tab = ['containers', 'images', 'volumes', 'networks'].includes(params[0]) ? params[0] : 'containers'; let filter = ''; let stateFilter = 'all'; let timer = null; let selfName = ''; let lastCtrs = [];
  el.innerHTML = `<div data-status></div><div class="toolbar"><div class="tabs scroll-x" role="tablist" style="margin:0">${['containers', 'images', 'volumes', 'networks'].map((t) => `<button role="tab" aria-selected="${t === tab}" data-tab="${t}" class="${t === tab ? 'active' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
    <input class="search" type="search" placeholder="Filter…  ( / )" aria-label="Filter"><div class="seg" data-cfilters role="radiogroup" aria-label="Container state" ${tab === 'containers' ? '' : 'hidden'}>${[['all', 'All'], ['running', 'Running'], ['stopped', 'Stopped']].map(([id, l]) => `<button type="button" role="radio" data-cfilter="${id}" aria-checked="${id === 'all'}" class="${id === 'all' ? 'active' : ''}">${l}</button>`).join('')}</div>
    <div class="spacer"></div><span data-extra class="row"></span><button type="button" data-refresh>${ICON.refresh} Refresh</button></div><div data-body>${skel(tab === 'containers' ? 'cards' : 'rows', tab === 'containers' ? 6 : 5)}</div>`;
  const body = $('[data-body]', el);
  const status = $('[data-status]', el);

  async function checkStatus() {
    const s = await GET('/docker/status');
    if (!s.available) { status.innerHTML = ''; const cf = $('[data-cfilters]', el); if (cf) cf.hidden = true; $('[data-extra]', el).innerHTML = ''; body.innerHTML = emptyState({ icon: 'docker', title: 'Docker isn\'t available', text: esc(s.message), actions: [{ label: 'Install guide', href: 'https://docs.docker.com/engine/install/' }] }); Live.health = null; Live.paint(); return false; }
    status.innerHTML = '';
    return true;
  }

  let pending = {}; // id -> label while an undoable action waits
  function ctrActs(c, name, isSelf, op) {
    if (!op) return '';
    const self = isSelf ? ` data-self="1"` : '';
    const btn = (a, label, icon, extra = '') => `<button type="button" class="sm${a === 'start' || a === 'unpause' ? ' primary' : ''}" data-c="${c.Id}" data-a="${a}" data-name="${esc(name)}" data-state="${esc(c.State)}"${self}${extra}>${ICON[icon] || ''} ${label}</button>`;
    if (c.State === 'running') return btn('restart', 'Restart', 'restart') + btn('stop', 'Stop', 'stop') + btn('pause', 'Pause', 'pause');
    if (c.State === 'paused') return btn('unpause', 'Resume', 'play') + btn('restart', 'Restart', 'restart') + btn('stop', 'Stop', 'stop');
    return btn('start', 'Start', 'play') + btn('restart', 'Restart', 'restart');
  }
  function paintFilterCounts() {
    const box = $('[data-cfilters]', el); if (!box) return;
    box.hidden = tab !== 'containers';
    const n = lastCtrs, run = n.filter((c) => ctrBucket(c) !== 'stopped').length, stop = n.filter((c) => ctrBucket(c) === 'stopped').length;
    const labels = { all: n.length ? `All (${n.length})` : 'All', running: n.length ? `Running (${run})` : 'Running', stopped: n.length ? `Stopped (${stop})` : 'Stopped' };
    $$('[data-cfilter]', box).forEach((b) => { b.textContent = labels[b.dataset.cfilter] || b.dataset.cfilter; b.classList.toggle('active', b.dataset.cfilter === stateFilter); b.setAttribute('aria-checked', b.dataset.cfilter === stateFilter); });
  }
  function renderContainers() {
    const f = filter.toLowerCase();
    const list = lastCtrs.filter((c) => {
      if (stateFilter === 'running' && ctrBucket(c) === 'stopped') return false;
      if (stateFilter === 'stopped' && ctrBucket(c) !== 'stopped') return false;
      return !f || c.Names.join(' ').toLowerCase().includes(f) || c.Image.toLowerCase().includes(f);
    });
    list.sort((a, b) => ({ running: 0, paused: 1, stopped: 2 }[ctrBucket(a)] - { running: 0, paused: 1, stopped: 2 }[ctrBucket(b)]) || a.Names[0].localeCompare(b.Names[0]));
    const running = lastCtrs.filter((c) => c.State === 'running').length;
    const paused = lastCtrs.filter((c) => c.State === 'paused').length;
    const stopped = lastCtrs.length - running - paused;
    const unhealthy = lastCtrs.filter((c) => ctrHealth(c) === 'unhealthy').length;
    paintFilterCounts();
    $('[data-extra]', el).innerHTML = `<span class="muted small"><i class="hdot ok"></i> ${running} running${paused ? ` · ${paused} paused` : ''} · ${stopped} stopped${unhealthy ? ` · <span class="err-text">${unhealthy} unhealthy</span>` : ''}</span>${can('operator') ? '<button type="button" class="sm primary" data-create>Create</button><button type="button" class="sm" data-prune="containers">Prune stopped</button>' : ''}`;
    if (!lastCtrs.length) { body.innerHTML = emptyState({ icon: 'docker', title: 'No containers yet', text: 'Install an app, deploy a compose stack, or run something with docker run.', actions: [...(featureOn('store') ? [{ label: 'Browse the app store', href: '#/apps', primary: true, icon: 'store' }] : []), { label: 'New stack', href: '#/stacks' }] }); return; }
    if (!list.length) {
      const text = f ? `Nothing matches “${esc(filter)}”.` : stateFilter === 'running' ? 'No containers are running.' : stateFilter === 'stopped' ? 'No stopped containers.' : 'No containers match this filter.';
      body.innerHTML = emptyState({ icon: 'search', title: 'No matches', text, actions: f ? [{ label: 'Clear filter', attr: 'data-clear' }] : [{ label: 'Show all', attr: 'data-show-all' }] });
      return;
    }
    const op = can('operator');
    const groups = new Set(list.map(ctrBucket));
    const showGroups = stateFilter === 'all' && groups.size > 1;
    let lastG = '';
    const card = (c) => {
      const name = c.Names[0].replace(/^\//, '');
      const lvl = ctrLevel(c); const health = ctrHealth(c);
      const ports = [...new Set((c.Ports || []).filter((p) => p.PublicPort).map((p) => `${p.PublicPort}→${p.PrivatePort}/${p.Type}`))];
      const isSelf = selfName && (c.Id.startsWith(selfName) || name === 'uiable');
      const href = `#/docker/c/${encodeURIComponent(c.Id.slice(0, 12))}`;
      const pend = pending[c.Id];
      const extras = [ports.join(', '), c.Labels && c.Labels['com.docker.compose.project']].filter(Boolean);
      const live = c.State === 'running'
        ? `<div class="ctr-live"><canvas class="spark" data-spark="${esc(c.Id)}" aria-hidden="true"></canvas><span class="num small" data-live="${esc(c.Id)}">…</span></div>`
        : `<div class="ctr-live off muted small">${c.State === 'paused' ? 'Paused' : 'Not running'}</div>`;
      return `<article class="card ctr ${pend ? 'pending' : ''}" data-cid="${esc(c.Id)}" data-state="${esc(c.State)}" aria-label="${esc(name)}, ${esc(pend || c.Status || c.State)}${health ? ', ' + health : ''}">
        <div class="head"><a class="avatar" href="${href}" tabindex="-1" aria-hidden="true" style="background:${ctrColor(name)}">${esc(name[0] ? name[0].toUpperCase() : '?')}</a>
          <div class="grow"><a class="ctr-name ellipsis" href="${href}" title="${esc(name)}">${esc(name)}</a>${isSelf ? ' <span class="chip plain small">this app</span>' : ''}<div class="meta ellipsis" title="${esc(c.Image)}">${esc(c.Image)}</div></div>
          <span class="chip ${lvl}">${esc(ctrShort(c))}</span></div>
        <div class="ctr-status" title="${esc(c.Status || c.State)}"><i class="hdot ${lvl || 'muted'}" aria-hidden="true"></i><span>${esc(pend || c.Status || c.State)}</span></div>
        ${extras.length ? `<div class="meta ellipsis">${esc(extras.join(' · '))}</div>` : ''}
        ${live}
        <div class="btns">${ctrActs(c, name, isSelf, op)}
          <span class="spacer"></span>
          <button type="button" class="sm icon" title="Logs" data-c="${c.Id}" data-a="logs" data-name="${esc(name)}">${ICON.logs}</button>
          <a class="btn sm icon" href="${href}" title="Details">${ICON.arrowRight}</a>
          ${op ? `<button type="button" class="sm icon danger" title="Remove" data-c="${c.Id}" data-a="remove" data-name="${esc(name)}" data-self="${isSelf ? 1 : ''}">${ICON.trash}</button>` : ''}</div></article>`;
    };
    body.innerHTML = `<div class="ctr-grid">${list.map((c) => {
      const g = ctrBucket(c);
      const head = showGroups && g !== lastG ? `<div class="ctr-group" role="presentation">${g === 'running' ? 'Running' : g === 'paused' ? 'Paused' : 'Stopped'}</div>` : '';
      lastG = g;
      return head + card(c);
    }).join('')}</div>`;
    paintLive();
    loadLive();
  }
  async function containers() {
    const r = await GET('/docker/containers');
    selfName = r.self;
    lastCtrs = r.containers || [];
    Live.setContainers(lastCtrs);
    renderContainers();
  }
  function paintLive() {
    $$('[data-spark]', body).forEach((cv) => {
      const h = CtrStats.hist[cv.dataset.spark]; if (!h) return;
      sparkline(cv, [h.cpu], { colors: ['#7c5cff'] });
      const lbl = $(`[data-live="${cv.dataset.spark}"]`, body);
      if (lbl && h.last) lbl.textContent = `CPU ${fmtNum(h.last.cpu, 1)}% · ${fmtBytes(h.last.memUsed)}`;
    });
  }
  async function loadLive() {
    try { const r = await GET('/docker/stats-summary'); Object.entries(r.stats || {}).forEach(([id, st]) => CtrStats.push(id, st)); paintLive(); } catch (_) {}
  }

  async function images() {
    const r = await GET('/docker/images');
    const f = filter.toLowerCase();
    const list = r.images.filter((i) => !f || (i.RepoTags || []).join(' ').toLowerCase().includes(f) || i.Id.includes(f));
    $('[data-extra]', el).innerHTML = `<span class="muted small">${r.images.length} images · ${fmtBytes(r.images.reduce((a, i) => a + i.Size, 0))}</span>${can('operator') ? '<button class="sm primary" data-pull>Pull</button>' : ''}<button class="sm" data-prune="images">Prune dangling</button>`;
    body.innerHTML = `<div class="card flush"><div class="table-wrap"><table><thead><tr><th>Repository:Tag</th><th>ID</th><th class="right">Size</th><th>Created</th><th class="right">In use</th><th></th></tr></thead><tbody>
      ${list.map((i) => `<tr><td class="mono">${(i.RepoTags && i.RepoTags.length && i.RepoTags[0] !== '<none>:<none>' ? i.RepoTags : ['<none>']).map(esc).join('<br>')}</td><td class="mono muted">${esc(i.Id.replace('sha256:', '').slice(0, 12))}</td>
      <td class="right nowrap">${fmtBytes(i.Size)}</td><td class="muted nowrap">${timeAgo(i.Created)}</td><td class="right">${i.Containers > 0 ? i.Containers : i.Containers === 0 ? '0' : '–'}</td>
      <td><div class="actions"><button class="sm icon danger" title="Remove image" data-img="${esc(i.Id)}" data-name="${esc((i.RepoTags || [''])[0])}">${ICON.trash}</button></div></td></tr>`).join('') || '<tr><td colspan="6" class="empty">No images</td></tr>'}</tbody></table></div></div>`;
    if (!r.images.length) body.innerHTML = emptyState({ icon: 'image', title: 'No images', text: 'Images appear here after you pull one or install an app.', actions: featureOn('store') ? [{ label: 'Browse the app store', href: '#/apps' }] : [] });
  }

  async function volumes() {
    const r = await GET('/docker/volumes');
    const f = filter.toLowerCase();
    const list = (r.Volumes || []).filter((v) => !f || v.Name.toLowerCase().includes(f));
    $('[data-extra]', el).innerHTML = `<span class="muted small">${(r.Volumes || []).length} volumes</span><button class="sm" data-prune="volumes">Prune unused</button>`;
    body.innerHTML = `<div class="card flush"><div class="table-wrap"><table><thead><tr><th>Name</th><th>Driver</th><th class="hide-sm">Mountpoint</th><th>Created</th><th></th></tr></thead><tbody>
      ${list.map((v) => `<tr><td class="mono ellipsis" style="max-width:300px" title="${esc(v.Name)}">${esc(v.Name)}</td><td>${esc(v.Driver)}</td><td class="mono muted small hide-sm"><a href="#/files/${encodeURIComponent(v.Mountpoint)}">${esc(v.Mountpoint)}</a></td><td class="muted nowrap">${v.CreatedAt ? esc(fmtDate(Date.parse(v.CreatedAt))) : ''}</td>
      <td><div class="actions"><button class="sm icon danger" title="Remove volume" data-vol="${esc(v.Name)}">${ICON.trash}</button></div></td></tr>`).join('') || '<tr><td colspan="5" class="empty">No volumes</td></tr>'}</tbody></table></div></div>`;
    if (!(r.Volumes || []).length) body.innerHTML = emptyState({ icon: 'disk', title: 'No volumes', text: 'Named volumes keep container data across recreates. They show up here once a container creates one.' });
  }

  async function networks() {
    const r = await GET('/docker/networks');
    const f = filter.toLowerCase();
    const list = (r.networks || []).filter((n) => !f || (n.Name || '').toLowerCase().includes(f) || (n.Driver || '').toLowerCase().includes(f));
    $('[data-extra]', el).innerHTML = `<span class="muted small">${(r.networks || []).length} networks</span>`;
    body.innerHTML = `<div class="card flush"><div class="table-wrap"><table><thead><tr><th>Name</th><th>Driver</th><th>Scope</th><th class="hide-sm">ID</th></tr></thead><tbody>
      ${list.map((n) => `<tr><td class="mono">${esc(n.Name)}</td><td>${esc(n.Driver || '')}</td><td>${esc(n.Scope || '')}</td><td class="mono muted small hide-sm">${esc((n.Id || '').slice(0, 12))}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No networks</td></tr>'}</tbody></table></div></div>`;
  }

  const load = async () => {
    try { if (!(await checkStatus())) return; await ({ containers, images, volumes, networks }[tab])(); } catch (e) { body.innerHTML = `<div class="notice">${esc(e.message)}</div>`; }
  };

  function showLogs(id, name) {
    let t = null;
    modal({
      title: `Logs · ${name}`, full: true, log: true,
      body: `<div class="toolbar"><select data-tail style="width:auto"><option>100</option><option selected>500</option><option>2000</option></select><label class="row small"><input type="checkbox" data-follow checked> Follow</label><label class="row small"><input type="checkbox" data-ts> Timestamps</label><div class="spacer"></div><button class="sm" data-dl>${ICON.download} Save</button></div><pre class="out log-out" data-logs>Loading…</pre>`,
      onOpen: (m) => {
        const pre = $('[data-logs]', m); let raw = '';
        const fetchLogs = async () => {
          try {
            const r = await GET(`/docker/containers/${id}/logs?tail=${$('[data-tail]', m).value}`);
            raw = r.logs;
            const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
            pre.textContent = ($('[data-ts]', m).checked ? raw : raw.replace(/^\S+Z /gm, '')) || '(no output)';
            if (atBottom || pre.dataset.first !== '1') { pre.scrollTop = pre.scrollHeight; pre.dataset.first = '1'; }
          } catch (e) { pre.textContent = e.message; }
        };
        fetchLogs();
        t = setInterval(() => { if ($('[data-follow]', m).checked) fetchLogs(); }, 2000);
        $('[data-tail]', m).onchange = fetchLogs; $('[data-ts]', m).onchange = fetchLogs;
        $('[data-dl]', m).onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([raw], { type: 'text/plain' })); a.download = `${name}.log`; a.click(); };
        return () => clearInterval(t);
      },
    });
  }

  $$('[data-tab]', el).forEach((b) => (b.onclick = () => { tab = b.dataset.tab; history.replaceState(null, '', `#/docker/${tab}`); $$('[data-tab]', el).forEach((x) => { x.classList.toggle('active', x === b); x.setAttribute('aria-selected', x === b); }); const cf = $('[data-cfilters]', el); if (cf) cf.hidden = tab !== 'containers'; body.innerHTML = skel(tab === 'containers' ? 'cards' : 'rows', 5); load(); }));
  $('.search', el).oninput = (e) => { filter = e.target.value; if (tab === 'containers' && lastCtrs.length) renderContainers(); else load(); };
  $('[data-refresh]', el).onclick = load;
  $$('[data-cfilter]', el).forEach((b) => (b.onclick = () => { stateFilter = b.dataset.cfilter; if (lastCtrs.length) renderContainers(); else paintFilterCounts(); }));
  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-create]') && can('operator')) {
      const f = await formDlg('Create container', [
        { name: 'name', label: 'Name (optional)', value: '' },
        { name: 'image', label: 'Image', value: 'nginx:alpine' },
        { name: 'env', label: 'Env (KEY=value, one per line)', type: 'textarea', rows: 3, value: '', placeholder: 'APP_ENV=prod' },
        { name: 'ports', label: 'Ports (one per line, host:container[/proto], optional host IP)', type: 'textarea', rows: 3, value: '', placeholder: '8080:80\n127.0.0.1:8443:443/tcp' },
        { name: 'volumes', label: 'Volumes / binds (one per line, source:target[:ro], named volume or host path)', type: 'textarea', rows: 3, value: '', placeholder: 'data:/var/lib/app\n/home/app/data:/data:ro' },
        { name: 'cmd', label: 'Command (optional)', value: '' },
        { name: 'network', label: 'Network (optional)', value: '' },
        { name: 'restart', label: 'Restart policy', type: 'select', value: 'unless-stopped', options: ['no', 'unless-stopped', 'always', 'on-failure'] },
        { name: 'pull', label: 'Pull image first', type: 'checkbox', checked: true },
      ], 'Create');
      if (!f) return;
      const body = { name: f.name, image: f.image, restart: f.restart, pull: !!f.pull, start: true, network: f.network || undefined };
      if (f.env && f.env.trim()) body.env = f.env.split('\n').map((l) => l.trim()).filter(Boolean);
      if (f.ports && f.ports.trim()) body.ports = f.ports.split('\n').map((l) => l.trim()).filter(Boolean);
      if (f.volumes && f.volumes.trim()) body.volumes = f.volumes.split('\n').map((l) => l.trim()).filter(Boolean);
      if (f.cmd) body.cmd = f.cmd;
      const j = await act(null, () => POST('/docker/containers', body));
      if (j && j.job) await watchJob(j.job, 'Create container');
      return load();
    }
    if (e.target.closest('[data-pull]') && can('operator')) {
      const f = await formDlg('Pull image', [{ name: 'ref', label: 'Image (name:tag)', value: '' }], 'Pull');
      if (!f || !f.ref) return;
      const j = await act(null, () => POST('/docker/images/pull', { ref: f.ref }));
      if (j && j.job) await watchJob(j.job, 'Pull ' + f.ref);
      return load();
    }
    if (e.target.closest('[data-clear]')) { filter = ''; $('.search', el).value = ''; return tab === 'containers' && lastCtrs.length ? renderContainers() : load(); }
    if (e.target.closest('[data-show-all]')) { stateFilter = 'all'; return lastCtrs.length ? renderContainers() : load(); }
    const pr = e.target.closest('[data-prune]');
    if (pr) {
      const w = pr.dataset.prune;
      const ok = await typedConfirm({ title: `Prune ${w}?`, text: { containers: 'Removes <b>all stopped containers</b>.', images: 'Removes dangling (untagged) images.', volumes: 'Removes every volume not used by a container. <b>Data in them is lost.</b>' }[w], word: 'prune', okLabel: 'Prune' });
      if (!ok) return;
      const r = await act(pr, () => POST(`/docker/prune/${w}`));
      if (r) toast(`Pruned. Reclaimed ${fmtBytes(r.SpaceReclaimed || 0)}`);
      return load();
    }
    const img = e.target.closest('[data-img]');
    if (img) {
      const word = (img.dataset.name && img.dataset.name !== '<none>:<none>' ? img.dataset.name : img.dataset.img.replace('sha256:', '').slice(0, 12));
      if (!(await typedConfirm({ title: 'Remove image?', text: `Remove <span class="mono">${esc(word)}</span>? Containers using it must be removed first.`, word, okLabel: 'Remove image' }))) return;
      await act(img, () => DEL(`/docker/images/${encodeURIComponent(img.dataset.img)}`), 'Image removed');
      return load();
    }
    const vol = e.target.closest('[data-vol]');
    if (vol) {
      if (!(await typedConfirm({ title: 'Remove volume?', text: `Remove <span class="mono">${esc(vol.dataset.vol)}</span>? <b>All data in it will be lost.</b>`, word: vol.dataset.vol, okLabel: 'Remove volume' }))) return;
      await act(vol, () => DEL(`/docker/volumes/${encodeURIComponent(vol.dataset.vol)}`), 'Volume removed');
      return load();
    }
    const b = e.target.closest('[data-c]'); if (!b) return;
    const { c: id, a, name } = b.dataset;
    if (a === 'logs') return showLogs(id, name);
    if (b.dataset.self && (a === 'stop' || a === 'remove' || a === 'pause' || a === 'restart') && !(await confirmDlg('This is Uiable itself', a === 'pause' ? 'Pausing this container freezes the dashboard. You will lose access until you unpause it on the server.' : 'Stopping, restarting or removing this container interrupts this dashboard. You may lose access until it is running again on the server.', { okLabel: 'Continue', danger: true }))) return;
    if (a === 'remove') {
      if (!(await typedConfirm({ title: `Remove ${name}?`, text: `The container <b class="mono">${esc(name)}</b> is force-removed. Named volumes are kept.`, word: name, okLabel: 'Remove container' }))) return;
      await act(b, () => DEL(`/docker/containers/${id}`), 'Container removed');
      return load();
    }
    const state = b.dataset.state || (b.closest('[data-state]') && b.closest('[data-state]').dataset.state) || '';
    if ((a === 'stop' || a === 'restart') && state === 'running') {
      pending[id] = `${a === 'stop' ? 'Stopping' : 'Restarting'} in 5 s — Undo in the toast`;
      renderContainers();
      ctrAction(id, name, a, () => { delete pending[id]; load(); }).done.then((r) => { if (r !== 'ran') { delete pending[id]; load(); } });
      return;
    }
    await act(b, () => POST(`/docker/containers/${id}/${a}`), `${ACT_DONE[a] || 'Updated'} ${name}`);
    load();
  });
  load();
  timer = setInterval(() => { if (tab === 'containers' && !document.hidden && !$('.modal-bg')) load(); }, 6000);
  return () => clearInterval(timer);
};
