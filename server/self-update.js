'use strict';
/**
 * Install-kind detection and the detached image-based self-updater.
 * Source-tree / zip installs keep using the existing apply path in updates.js.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const IMAGE_REPO = () => process.env.UIABLE_IMAGE_REPO || 'ghcr.io/alfieelawrence/uiable';
const HELPER_IMAGE = () => process.env.UIABLE_UPDATE_HELPER_IMAGE || 'docker:27-cli';
const SCRIPT_NAME = 'uiable-image-update.sh';

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

function installDir() { return process.env.UIABLE_DIR || '/opt/uiable'; }
function backupDir() { return process.env.UIABLE_BACKUP_DIR || (installDir() + '.bak'); }
function statusFileName() { return 'update-status.json'; }
function previousFileName() { return 'update-previous.json'; }

function detectInstallKind({ composeText, env, cwd } = {}) {
  const mode = String((env || process.env).UIABLE_UPDATE_MODE || '').toLowerCase();
  if (mode === 'image' || mode === 'source') return mode;
  let y = composeText;
  if (y == null) {
    const dir = cwd || installDir();
    try { y = fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8'); } catch (_) { y = ''; }
  }
  if (!y) return 'source';
  const imgLine = (y.match(/^\s+image:\s*(\S+)/m) || [])[1] || '';
  const img = imgLine.replace(/['"]/g, '');
  const pullBuild = /pull_policy:\s*build\b/i.test(y);
  const localTag = /^uiable:local$/.test(img) || img === 'uiable';
  const registry = /ghcr\.io\//i.test(img) || /\/uiable(:|@|$)/i.test(img) && img.includes('/') && !localTag;
  if (pullBuild || localTag) return 'source';
  if (registry) return 'image';
  // `build: .` without a registry image is a source-tree install
  if (/^\s+build:/m.test(y) && !registry) return 'source';
  if (img.includes('/')) return 'image';
  return 'source';
}

/** Parse an image digest out of checksums.txt / a release body. */
function parseImageDigest(text, { repo, tag } = {}) {
  if (!text) return null;
  const repoName = repo || IMAGE_REPO();
  const wantTag = tag ? String(tag).replace(/^v/, '') : null;
  const re = new RegExp(
    String(repoName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
    '(?::([v\\w][\\w.-]*))?(?:@|\\s+)(sha256:[a-f0-9]{64})',
    'ig'
  );
  let found = null, m;
  const src = String(text);
  while ((m = re.exec(src))) {
    const t = (m[1] || '').replace(/^v/, '');
    if (wantTag && t && t !== wantTag && t !== 'latest') continue;
    found = m[2].toLowerCase();
    if (wantTag && (t === wantTag || !t)) break;
  }
  if (found) return found;
  // bare: "image sha256:..."
  const bare = src.match(/(?:image|digest)\s*[:=]?\s*(sha256:[a-f0-9]{64})/i);
  return bare ? bare[1].toLowerCase() : null;
}

function planImageApply(rel, { current, pin, checksumText } = {}) {
  const latest = String((rel && (rel.tag_name || rel.name)) || pin || '').replace(/^v/, '');
  if (!latest) throw bad('No release tag');
  const repo = IMAGE_REPO();
  const image = repo + ':' + latest;
  const digest = parseImageDigest(checksumText, { repo, tag: latest });
  // Digest is required only when the release published one — otherwise we pull by tag.
  return { latest, repo, image, digest, ref: digest ? (repo + '@' + digest) : image, requireDigest: !!digest };
}

function statusPath(dataDir) {
  return path.join(dataDir, statusFileName());
}
function previousPath(dataDir) {
  return path.join(dataDir, previousFileName());
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; }
}
function writeJson(p, obj) {
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function readStatus(dataDir) { return readJson(statusPath(dataDir)); }

function readLiveStatus(dataDir) {
  const host = (() => { try { return require('./host'); } catch (_) { return { HOST_ROOT: '/' }; } })();
  const inst = path.join(installDir(), statusFileName());
  const viaHost = host.HOST_ROOT && host.HOST_ROOT !== '/' ? path.join(host.HOST_ROOT, inst) : inst;
  const candidates = [statusPath(dataDir), inst, viaHost];
  let best = null;
  for (const p of candidates) {
    const j = readJson(p);
    if (!j) continue;
    if (!best || String(j.updatedAt || '') > String(best.updatedAt || '')) best = j;
  }
  return best;
}
function writeStatus(dataDir, obj) {
  const cur = readStatus(dataDir) || {};
  writeJson(statusPath(dataDir), Object.assign({}, cur, obj, { updatedAt: new Date().toISOString() }));
  return readStatus(dataDir);
}
function readPrevious(dataDir) { return readJson(previousPath(dataDir)); }
function writePrevious(dataDir, obj) { writeJson(previousPath(dataDir), obj); }

function scriptHostPath() {
  // Prefer the file shipped next to this module (image / zip tree), then the install dir.
  const bundled = path.join(__dirname, '..', 'scripts', SCRIPT_NAME);
  if (fs.existsSync(bundled)) return bundled;
  const inst = path.join(installDir(), 'scripts', SCRIPT_NAME);
  return inst;
}

/**
 * Build the `docker run` argv for the detached helper (no execution).
 * hostPaths are paths the *engine* sees (host namespace).
 */
function helperRunArgs({
  action = 'apply',
  image, previous, expectDigest,
  composeDir, service = 'uiable',
  statusFile, healthUrl,
  scriptPath, helperImage,
} = {}) {
  if (!composeDir) throw bad('compose dir required');
  if (!statusFile) throw bad('status file required');
  const script = scriptPath || scriptHostPath();
  const helper = helperImage || HELPER_IMAGE();
  const env = [
    'UIABLE_COMPOSE_DIR=' + composeDir,
    'UIABLE_SERVICE=' + service,
    'UIABLE_IMAGE=' + (image || ''),
    'UIABLE_PREV_IMAGE=' + (previous || ''),
    'UIABLE_EXPECT_DIGEST=' + (expectDigest || ''),
    'UIABLE_ACTION=' + action,
    'UIABLE_HEALTH_URL=' + (healthUrl || 'http://127.0.0.1:8080/api/health'),
    'UIABLE_STATUS_FILE=' + statusFile,
  ];
  const name = 'uiable-update-helper-' + crypto.randomBytes(3).toString('hex');
  const args = [
    'run', '-d', '--rm', '--name', name, '--network', 'host',
    '-v', '/var/run/docker.sock:/var/run/docker.sock',
    '-v', composeDir + ':' + composeDir,
    '-v', path.dirname(statusFile) + ':' + path.dirname(statusFile),
  ];
  const scriptDir = path.dirname(script);
  if (scriptDir !== composeDir) args.push('-v', scriptDir + ':' + scriptDir + ':ro');
  for (const e of env) args.push('-e', e);
  args.push(helper, 'sh', script);
  return { name, args, env, script, helper };
}

module.exports = {
  IMAGE_REPO, HELPER_IMAGE, detectInstallKind, parseImageDigest, planImageApply,
  installDir, backupDir, statusPath, previousPath, readStatus, writeStatus,
  readLiveStatus, readPrevious, writePrevious, scriptHostPath, helperRunArgs, statusFileName,
};
