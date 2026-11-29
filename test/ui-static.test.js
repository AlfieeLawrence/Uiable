'use strict';
// Static checks for front-end behaviour that has no DOM test runner here (verified in a browser too).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('modals lock page scrolling (iOS-safe) and restore it on close', () => {
  const core = read('js/core.js'); const css = read('style.css');
  assert.match(core, /function lockScroll\(\)[\s\S]*body\.style\.top = `-\$\{lockedY\}px`[\s\S]*classList\.add\('modal-open'\)/);
  assert.match(core, /function unlockScroll\(\)[\s\S]*classList\.remove\('modal-open'\)[\s\S]*window\.scrollTo\(0, lockedY\)/);
  assert.match(core, /openModals\.add\(close\); lockScroll\(\);/);
  assert.match(core, /openModals\.delete\(close\);[^\n]*unlockScroll\(\)/);
  assert.match(css, /html\.modal-open, html\.modal-open body \{ overflow: hidden; \}/);
  assert.match(css, /html\.modal-open body \{ position: fixed;/);
  assert.match(css, /\.modal-bg \{ overscroll-behavior: contain; \}/);
});

test('Wi-Fi card has Diagnostics; connect errors show the log in a dialog', () => {
  const s = read('js/settings.js');
  assert.match(s, /data-diag/);
  assert.match(s, /\/system\/network\/diagnostics/);
  assert.match(s, /Couldn't connect to/);
  assert.match(s, /up to ~60s/);
});

test('1.2.8 UI: scripts loaded in order, no inline handlers (CSP), key behaviours wired', () => {
  const html = read('index.html');
  const order = ['/js/core.js', '/js/undo.js', '/js/ux.js', '/js/main.js'].map((s) => html.indexOf(s));
  assert.ok(order.every((i) => i > 0) && order.every((i, k) => !k || i > order[k - 1]), 'core → undo → ux → main');
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'public', 'js')).filter((x) => x.endsWith('.js')).map((x) => 'js/' + x)) {
    assert.doesNotMatch(read(f), /\son(click|load|error|input|change|keydown)="/, `${f}: inline handler would be blocked by CSP`);
  }
  const ux = read('js/ux.js');
  assert.match(ux, /e\.key === 'k' \|\| e\.key === 'K'|key\.toLowerCase\(\) === 'k'|\(e\.ctrlKey \|\| e\.metaKey\)/, 'Ctrl/Cmd-K palette');
  assert.match(ux, /function typedConfirm/);
  const docker = read('js/docker.js');
  assert.match(docker, /typedConfirm\(\{ title: `Remove \$\{name\}\?`/, 'container remove needs typed confirmation');
  assert.match(docker, /word: 'prune'/, 'prune needs typed confirmation');
  assert.match(docker, /ctrAction\(id, name, a/, 'stop/restart are undoable');
  const core = read('js/core.js');
  assert.match(core, /appEnabled\(appDef\)/, 'router blocks disabled features');
  assert.match(core, /docker: \['\/js\/docker\.js', '\/js\/container\.js'\]/);
  const css = read('style.css');
  assert.match(css, /prefers-reduced-motion: reduce\)\s*\{\s*\*, \*::before, \*::after/);
  assert.match(css, /:focus-visible \{ outline: 2px solid var\(--accent\)/);
  assert.match(css, /\.tabbar \{ display: grid;/);
});

test('Docker list shows all states, a state filter, and the right actions', () => {
  const docker = read('js/docker.js');
  const container = read('js/container.js');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server', 'docker.js'), 'utf8');
  assert.match(server, /\/containers\/json\?all=1/, 'list uses Docker all=1 so exited/created/paused/dead are included');
  assert.match(server, /filter\(\(c\) => c\.State === 'running'\)/, 'stats-summary only fetches running containers');
  assert.match(docker, /\['all', 'All'\], \['running', 'Running'\], \['stopped', 'Stopped'\]/);
  assert.match(docker, /data-cfilter="\$\{id\}"/);
  assert.match(docker, /stateFilter = 'all'/, 'filter defaults to All');
  assert.match(docker, /ctr-status/);
  assert.match(docker, /c\.Status \|\| c\.State/);
  assert.match(docker, /btn\('pause', 'Pause', 'pause'\)/);
  assert.match(docker, /btn\('unpause', 'Resume', 'play'\)/);
  assert.match(docker, /btn\('start', 'Start', 'play'\) \+ btn\('restart', 'Restart', 'restart'\)/, 'stopped containers get Start and Restart');
  assert.match(docker, /btn\('restart', 'Restart', 'restart'\) \+ btn\('stop', 'Stop', 'stop'\) \+ btn\('pause', 'Pause', 'pause'\)/, 'running containers get Stop, Restart and Pause');
  assert.match(docker, /typedConfirm\(\{ title: `Remove \$\{name\}\?`/);
  assert.match(container, /data-ha="pause"/);
  assert.match(container, /data-ha="unpause"/);
  assert.match(container, /data-ha="restart"/);
  assert.match(container, /data-ha="start"/);
  assert.match(read('js/ux.js'), /pause: svg\(/);
  assert.match(read('js/ux.js'), /Pause \$\{name\}/);
  assert.match(read('js/ux.js'), /Restart \$\{name\}/);
  assert.match(read('js/home.js'), /label: 'Restart'/);
  assert.match(read('style.css'), /\.ctr-status \{/);
  assert.match(read('style.css'), /\.ctr-group \{/);
});

test('dock/tab bar clearance: measured --dock-space is used for page, toasts and modals', () => {
  const css = read('style.css');
  const ux = read('js/ux.js');
  const html = read('index.html');
  assert.match(html, /viewport-fit=cover/);
  assert.match(css, /--dock-h:/);
  assert.match(css, /--dock-offset:/);
  assert.match(css, /--dock-gap:/);
  assert.match(css, /--dock-space: calc\(var\(--dock-h\) \+ var\(--dock-offset\) \+ var\(--dock-gap\) \+ var\(--sab\)\)/);
  assert.match(css, /\.page \{[^}]*padding: 22px 22px var\(--dock-space\)/);
  assert.match(css, /scroll-padding-bottom: var\(--dock-space\)/);
  assert.match(css, /#toasts \{[^}]*bottom: var\(--dock-space\)/);
  assert.match(css, /\.modal-bg \{[^}]*max\(20px, var\(--dock-space\)\)/);
  assert.match(css, /\.dock \{[^}]*bottom: calc\(var\(--dock-offset\) \+ var\(--sab\)\)/);
  assert.match(ux, /function syncDockSpace\(\)/);
  assert.match(ux, /function watchDockSpace\(\)/);
  assert.match(ux, /window\.innerHeight - r\.top/);
  assert.match(ux, /setProperty\('--dock-space'/);
  assert.match(ux, /watchDockSpace\(\)/);
  assert.match(ux, /ResizeObserver/);
  assert.match(ux, /rebuildDock = function \(\) \{ orig\(\); watchDockSpace\(\); \}/);
});
