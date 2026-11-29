'use strict';
Pages.updates = (el) => {
  el.innerHTML = `<div class="tabs"><button data-tab="host" class="active">Host packages</button><button data-tab="images">Container images</button><button data-tab="self">Uiable</button></div>
    <div class="toolbar"><button data-refresh>${ICON.refresh} Check now</button><div class="spacer"></div><span class="muted small" data-when></span></div>
    <div data-body><div class="empty"><span class="spinner"></span></div></div>`;
  let tab = 'host';
  const body = $('[data-body]', el);
  const load = async (force) => {
    body.innerHTML = '<div class="empty"><span class="spinner"></span></div>';
    try {
      if (tab === 'host') {
        const r = await GET('/updates/host' + (force ? '?refresh=1' : ''));
        $('[data-when]', el).textContent = r.checkedAt ? 'Checked ' + fmtDate(r.checkedAt) : '';
        if (!r.available) { body.innerHTML = `<div class="notice">${esc(r.message)}</div>`; return; }
        body.innerHTML = `<div class="card"><div class="card-title">${r.updates.length} package update(s) (${esc(r.kind)}) <span class="spacer"></span>${r.updates.length ? `<button class="primary" data-apply-host>Upgrade all</button>` : ''}</div>
          ${r.updates.length ? `<div class="table-wrap"><table><thead><tr><th>Package</th><th>Current</th><th>New</th></tr></thead><tbody>${r.updates.map((u) => `<tr><td class="mono">${esc(u.name)}</td><td class="muted">${esc(u.oldVersion)}</td><td>${esc(u.newVersion)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="muted">System packages are up to date.</div>'}</div>`;
        const b = $('[data-apply-host]', body); if (b) b.onclick = async () => { if (!(await confirmDlg('Upgrade all packages?', 'Runs the system package manager upgrade. This can take a while and may restart services.', { okLabel: 'Upgrade' }))) return; const j = await act(b, () => POST('/updates/host/apply')); if (j) await watchJob(j.job, 'Host upgrade'); load(true); };
      } else if (tab === 'images') {
        const r = await GET('/updates/images' + (force ? '?refresh=1' : ''));
        $('[data-when]', el).textContent = r.checkedAt ? 'Checked ' + fmtDate(r.checkedAt) : '';
        if (!r.available) { body.innerHTML = `<div class="notice">${esc(r.message)}</div>`; return; }
        const list = r.images || [];
        body.innerHTML = `<div class="card flush"><div class="table-wrap"><table><thead><tr><th>Image</th><th>Containers</th><th>Local digest</th><th>Remote</th><th></th></tr></thead><tbody>
          ${list.map((i) => `<tr><td class="mono">${esc(i.tag)}</td><td>${esc(i.containers.join(', '))}</td>
            <td class="mono small muted">${esc((i.local || '—').slice(0, 19))}</td><td class="mono small">${i.update ? '<span class="chip warn">update</span> ' : ''}${esc((i.remote || i.error || '—').toString().slice(0, 19))}</td>
            <td>${i.update ? `<button class="sm primary" data-img="${esc(i.tag)}">Update</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No tagged images in use</td></tr>'}</tbody></table></div></div>`;
        $$('[data-img]', body).forEach((b) => b.onclick = async () => { if (!(await confirmDlg('Update ' + b.dataset.img + '?', 'Pulls the new image and recreates containers (compose projects use compose up --force-recreate).', { okLabel: 'Update' }))) return; const j = await act(b, () => POST('/updates/images/apply', { tag: b.dataset.img })); if (j) { await watchJob(j.job, 'Updating ' + b.dataset.img); load(true); } });
      } else if (tab === 'self') {
        const r = await GET('/updates/self');
        $('[data-when]', el).textContent = r.publishedAt ? ('Latest release ' + fmtDate(r.publishedAt)) : '';
        if (!r.available && !r.current) { body.innerHTML = `<div class="notice">${esc(r.message || 'Cannot check for updates')}</div>`; return; }
        body.innerHTML = `<div class="card"><div class="card-title">Uiable agent
          <span class="chip ${r.update ? 'warn' : 'ok'}">${r.update ? 'update available' : 'up to date'}</span>
          ${r.checksumAsset ? '<span class="chip ok">checksum</span>' : '<span class="chip">no checksum</span>'}
          ${r.rollbackReady ? '<span class="chip">rollback ready</span>' : ''}
          ${r.mode ? `<span class="chip">${esc(r.mode === 'image' ? 'image install' : 'source-tree install')}</span>` : ''}</div>
          <p>Current: <b class="mono">${esc(r.current || '?')}</b> · Latest: <b class="mono">${esc(r.latest || '?')}</b></p>
          <p class="muted small">Repo: ${esc(r.repo || '')}${r.url ? ` · <a href="${esc(r.url)}" target="_blank" rel="noopener">release notes</a>` : ''}</p>
          ${r.message ? `<div class="notice">${esc(r.message)}</div>` : ''}
          ${r.status && r.status.phase ? `<p class="muted small">Last updater: <b>${esc(r.status.phase)}</b>${r.status.error ? ' — ' + esc(r.status.error) : ''}${r.status.updatedAt ? ' · ' + esc(fmtDate(r.status.updatedAt)) : ''}</p>` : ''}
          <div class="row wrap" style="gap:8px;margin-top:10px">
            <input data-pin placeholder="Pin version (e.g. 1.2.0)" style="max-width:160px" value="">
            <button class="primary" data-apply-self>Update${r.update ? ' to ' + esc(r.latest) : ''}</button>
            <button data-rollback ${r.rollbackReady ? '' : 'disabled'}>Rollback</button>
          </div>
          <p class="muted small">${r.mode === 'image'
            ? 'Image-based install: a detached helper container pulls the GHCR image, health-checks this dashboard, and rolls back to the previous digest if the health-check fails. The dashboard may disconnect while the container is swapped; this page will catch up from the status file.'
            : 'Source-tree install: pins a release, requires a sha256 checksum asset, health-checks, then swaps the tree and compose-rebuilds. Unverified releases are refused. Rollback restores the previous tree.'}</p>
        </div>`;
        const waitImage = async () => {
          for (let i = 0; i < 90; i++) {
            await new Promise((res) => setTimeout(res, 2000));
            try {
              const s = await GET('/updates/self/status');
              const ph = s.status && s.status.phase;
              if (ph && ['healthy', 'failed', 'rolled-back'].includes(ph)) return s;
            } catch (_) {}
          }
          return null;
        };
        const b = $('[data-apply-self]', body);
        if (b) b.onclick = async () => {
          const pin = ($('[data-pin]', body).value || '').trim();
          const target = pin || r.latest;
          if (!(await confirmDlg('Update Uiable to ' + target + '?', r.mode === 'image' ? 'Starts a detached helper that pulls the new image, swaps the container, and rolls back if health-check fails. This dashboard may disconnect briefly.' : 'Checksum verify, health-check, then compose rebuild. Dashboard may briefly disconnect.', { okLabel: 'Update' }))) return;
          const j = await act(b, () => POST('/updates/self/apply', pin ? { version: pin } : {}));
          if (!j) return;
          if (j.mode === 'image' || !j.job) { toast('Update helper started'); await waitImage(); }
          else await watchJob(j.job, 'Uiable self-update');
          load(true);
        };
        const rb = $('[data-rollback]', body);
        if (rb) rb.onclick = async () => {
          if (!(await confirmDlg('Rollback to previous install?', r.mode === 'image' ? 'Starts a detached helper that swaps back to the previous image digest and health-checks.' : 'Restores the backup tree and rebuilds the container.', { okLabel: 'Rollback', danger: true }))) return;
          const j = await act(rb, () => POST('/updates/self/rollback'));
          if (!j) return;
          if (j.mode === 'image' || !j.job) { toast('Rollback helper started'); await waitImage(); }
          else await watchJob(j.job, 'Uiable rollback');
          load(true);
        };
      }
    } catch (e) { body.innerHTML = `<div class="notice">${esc(e.message)}</div>`; }
  };
  $$('[data-tab]', el).forEach((b) => b.onclick = () => { tab = b.dataset.tab; $$('[data-tab]', el).forEach((x) => x.classList.toggle('active', x === b)); load(false); });
  $('[data-refresh]', el).onclick = () => load(true);
  load(false);
};
