'use strict';
Pages.backup = (el) => {
  el.innerHTML = `<div class="toolbar">
    <button class="primary" data-add>Add profile</button>
    <button data-secrets>Secrets status</button>
    <button data-ref>${ICON.refresh} Refresh</button>
  </div><div data-body><div class="empty"><span class="spinner"></span></div></div>`;
  const body = $('[data-body]', el);
  const load = async () => {
    try {
      const r = await GET('/backup');
      if (!r.available) { body.innerHTML = `<div class="notice">${esc(r.message || 'Install restic or rsync on the host to enable backups.')}</div>`; return; }
      const sec = r.secrets || {};
      body.innerHTML = `<div class="notice info">Available: ${r.restic ? 'restic ' : ''}${r.rsync ? 'rsync' : ''}
        · Secrets: ${sec.unlocked ? '<span class="chip ok">unlocked</span>' : (sec.encrypted ? '<span class="chip warn">locked</span>' : '<span class="chip">not set</span>')}
        <span class="muted small">(passwords live in secrets.env.enc — never in backups.json)</span></div>
        <div class="card flush"><div class="table-wrap"><table><thead><tr><th>Name</th><th>Kind</th><th>Source</th><th>Dest</th><th>Secrets</th><th>Last</th><th></th></tr></thead><tbody>
        ${(r.profiles || []).map((p) => `<tr>
          <td><b>${esc(p.name)}</b></td><td class="mono">${esc(p.kind)}</td>
          <td class="mono small">${esc(p.source)}</td><td class="mono small">${esc(p.dest)}</td>
          <td class="muted small">${p.hasPassword || (p.secrets && p.secrets.resticPassword) ? 'password ✓' : '—'}</td>
          <td class="muted small">${p.lastRun ? esc(fmtDate(p.lastRun)) : '—'} ${p.lastStatus === 'failed' ? '<span class="chip warn">failed</span>' : (p.lastStatus ? esc(p.lastStatus) : '')}${p.lastError ? ' · ' + esc(p.lastError) : ''}${p.schedule ? '<div class="muted">schedule ' + esc(typeof p.schedule === 'object' ? JSON.stringify(p.schedule) : p.schedule) + '</div>' : ''}</td>
          <td class="row"><button class="sm primary" data-run="${esc(p.id)}">Run</button>
            ${p.kind === 'restic' ? `<button class="sm" data-setpw="${esc(p.id)}">Set password</button><button class="sm" data-snap="${esc(p.id)}">Snapshots</button><button class="sm" data-init="${esc(p.id)}">Init repo</button>` : ''}
            <button class="sm" data-sched="${esc(p.id)}">Schedule</button>
            <button class="sm danger" data-del="${esc(p.id)}">Delete</button></td>
        </tr>`).join('') || '<tr><td colspan="7" class="empty">No backup profiles yet</td></tr>'}
        </tbody></table></div></div>`;
    } catch (e) { body.innerHTML = `<div class="notice">${esc(e.message)}</div>`; }
  };
  el.onclick = async (e) => {
    if (e.target.closest('[data-ref]')) return load();
    if (e.target.closest('[data-secrets]')) {
      const st = await GET('/secrets/status');
      const actn = await formDlg('Secrets', [
        { name: 'action', label: 'Action', type: 'select', value: st.unlocked ? 'lock' : 'unlock', options: ['unlock', 'lock', 'status'] },
        { name: 'passphrase', label: 'Passphrase (unlock)', type: 'password', value: '' },
      ], 'Go');
      if (!actn) return;
      if (actn.action === 'unlock') await act(null, () => POST('/secrets/unlock', { passphrase: actn.passphrase }), 'Unlocked');
      else if (actn.action === 'lock') await act(null, () => POST('/secrets/lock'), 'Locked');
      else modal({ title: 'Secrets status', body: `<pre class="mono small">${esc(JSON.stringify(st, null, 2))}</pre>` });
      return load();
    }
    if (e.target.closest('[data-add]')) {
      const f = await formDlg('Add backup profile', [
        { name: 'kind', label: 'Kind', type: 'select', value: 'restic', options: ['restic', 'rsync'] },
        { name: 'name', label: 'Name', value: 'Backup' },
        { name: 'source', label: 'Source path', value: '/home' },
        { name: 'dest', label: 'Destination (restic repo or rsync target)', value: '' },
        { name: 'password', label: 'Restic password (stored encrypted)', type: 'password', value: '' },
        { name: 'passphrase', label: 'Secrets passphrase (if locked)', type: 'password', value: '' },
        { name: 'schedule', label: 'Schedule (empty = off; 03:00 daily, minutes interval, or cron)', value: '' },
        { name: 'keepDaily', label: 'Keep daily (restic retention, optional)', value: '' },
        { name: 'keepLast', label: 'Keep last N (optional)', value: '' },
      ], 'Create');
      if (!f) return;
      const body = Object.assign({}, f);
      if (f.keepDaily || f.keepLast) body.retention = { keepDaily: Number(f.keepDaily) || undefined, keepLast: Number(f.keepLast) || undefined };
      await act(null, () => POST('/backup', body), 'Profile created');
      return load();
    }
    const setpw = e.target.closest('[data-setpw]');
    if (setpw) {
      const f = await formDlg('Set restic password', [
        { name: 'password', label: 'Restic password', type: 'password', value: '' },
        { name: 'passphrase', label: 'Secrets passphrase (if locked)', type: 'password', value: '' },
      ], 'Save');
      if (!f || !f.password) return;
      await act(null, () => api('PUT', '/backup/' + encodeURIComponent(setpw.dataset.setpw) + '/secrets', f), 'Password stored encrypted');
      return load();
    }
    const run = e.target.closest('[data-run]');
    if (run) {
      if (!(await confirmDlg('Run backup now?', 'Starts a background job.', { okLabel: 'Run' }))) return;
      const j = await act(run, () => POST('/backup/' + encodeURIComponent(run.dataset.run) + '/run'));
      if (j && j.job) await watchJob(j.job, 'Backup');
      return load();
    }
    const initb = e.target.closest('[data-init]');
    if (initb) {
      const j = await act(initb, () => POST('/backup/' + encodeURIComponent(initb.dataset.init) + '/init'));
      if (j && j.job) await watchJob(j.job, 'Init repo');
      return load();
    }
    const schedBtn = e.target.closest('[data-sched]');
    if (schedBtn) {
      const f = await formDlg('Backup schedule & retention', [
        { name: 'schedule', label: 'Schedule (empty = off; 03:00, interval minutes, or 5-field cron)', value: '' },
        { name: 'keepDaily', label: 'Keep daily', value: '7' },
        { name: 'keepWeekly', label: 'Keep weekly', value: '4' },
        { name: 'keepLast', label: 'Keep last N', value: '' },
      ], 'Save');
      if (!f) return;
      const retention = {};
      if (f.keepDaily) retention.keepDaily = Number(f.keepDaily);
      if (f.keepWeekly) retention.keepWeekly = Number(f.keepWeekly);
      if (f.keepLast) retention.keepLast = Number(f.keepLast);
      await act(null, () => api('PUT', '/backup/' + encodeURIComponent(schedBtn.dataset.sched), { schedule: f.schedule || null, retention }), 'Schedule saved');
      return load();
    }
    const snap = e.target.closest('[data-snap]');
    if (snap) {
      const id = snap.dataset.snap;
      const r = await GET('/backup/' + encodeURIComponent(id) + '/snapshots');
      const snaps = r.snapshots || [];
      const list = snaps.map((s) => `${s.short_id || s.id}  ${s.time || ''}`).join('\n') || '(none)';
      const f = await formDlg('Snapshots / restore', [
        { type: 'html', html: `<pre class="mono small out">${esc(list)}</pre>` },
        { name: 'snapshot', label: 'Snapshot id to restore (or latest)', value: (snaps[0] && (snaps[0].short_id || snaps[0].id)) || 'latest' },
        { name: 'target', label: 'Restore to path', value: '' },
        { name: 'confirm', label: 'Type the profile name to confirm restore', value: '' },
      ], 'Restore');
      if (!f || !f.target) {
        if (!f) return;
        return;
      }
      const j = await act(null, () => POST('/backup/' + encodeURIComponent(id) + '/restore', f));
      if (j && j.job) await watchJob(j.job, 'Restore');
      return load();
    }
    const del = e.target.closest('[data-del]');
    if (del) {
      if (!(await confirmDlg('Delete profile?', 'Does not delete the backup data itself.', { okLabel: 'Delete', danger: true }))) return;
      await act(del, () => api('DELETE', '/backup/' + encodeURIComponent(del.dataset.del)), 'Deleted');
      return load();
    }
  };
  load();
};
