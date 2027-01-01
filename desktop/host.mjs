// Private line-delimited JSON helper for the native Plumb window.
//
// Run: bun desktop/host.mjs [--qa]
// One JSON request per line on stdin, one JSON reply per line on stdout.
// Requests and replies never contain protocol logging; use stderr only for
// fatal startup errors. All replies omit null/undefined fields.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDialogs } from './dialogs.mjs';

const require = createRequire(import.meta.url);
const { openStore } = require('./store.cjs');
const { createShare } = require('./share.cjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WASM_PATH = path.join(ROOT, 'target', 'plumb.wasm');
const ENGINE_PATH = path.join(ROOT, 'platform', 'engine.mjs');
const RASTER_PATH = path.join(ROOT, 'desktop', 'raster.mjs');
const CHAT_HOST_PATH = path.join(ROOT, 'desktop', 'chat-host.mjs');
const SEARCH_PATH = path.join(ROOT, 'desktop', 'search.mjs');

const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 225 * 1024 * 1024;
const MAX_GUIDE_TEXT_BYTES = 2000;
const MAX_GUIDE_OUTPUT_BYTES = 32 * 1024;
const MAX_GUIDE_STDERR_BYTES = 8 * 1024;
const CLASSIFY_TIMEOUT_MS = 20_000;
const REVIEW_TIMEOUT_MS = 35_000;
const KILL_GRACE_MS = 1500;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_:-]{1,64}$/;
const DB_FILENAME = 'plumb.sqlite';

const GUIDE_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG',
  'LC_ALL', 'SYSTEMROOT', 'COMSPEC', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'CURL_CA_BUNDLE', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy',
  'http_proxy', 'no_proxy', 'TYPESAFE_API_KEY', 'TINKER_URL', 'TINKER_MODEL',
  'TINKER_PROTOCOL', 'TINKER_HEADERS', 'TINKER_MAX_TOKENS', 'TINKER_API_KEY',
  'TINKER_ALLOW_HTTP',
];

const READ_ONLY_ACTIONS = new Set([
  'read', 'form', 'csv', 'tiles', 'search', 'find-symbols', 'suggest', 'detail-links',
  'validate', 'sample', 'rate-template', 'exchange', 'sync-choice',
  'chat-context', 'chat', 'workbook', 'estimate-pdf', 'page-range', 'trace-rooms', 'propose', 'takeoff-context',
  'survey-context', 'drawing-anchors', 'full-takeoff', 'survey-step',
]);

const RENDER_MODES = new Set(['base', 'both', 'revision']);

let qa = false;
let profileDir = '';
let dbPath = '';
let renderRoot = '';
const tempFiles = new Set();
const tempDirs = [];
let lastRenderFile = null;
let shutdownRequested = false;
let searchModulePromise = null;
let store = null;
let run = null;
let runPromise = null;
let rasterPromise = null;
let sharing = null;
let sharingPromise = null;
let chatHost = null;
let chatHostPromise = null;
let dialogs = null;
let currentId = null;
let guideChild = null;
const undoStacks = new Map();

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fieldsOf(req) {
  return isPlainObject(req.fields) ? req.fields : {};
}

function fieldString(req, key, fallback = '') {
  const value = fieldsOf(req)[key];
  return typeof value === 'string' ? value : fallback;
}

function cleanReply(reply) {
  if (!isPlainObject(reply)) return { error: 'Invalid helper reply' };
  const out = {};
  for (const [key, value] of Object.entries(reply)) {
    if (value === undefined || value === null) continue;
    out[key] = value;
  }
  return out;
}

function safeError(err) {
  const raw = err && typeof err.message === 'string' ? err.message : 'Operation failed';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 512);
  return cleaned || 'Operation failed';
}

function fail(message) {
  throw new Error(message);
}

function requireId(req) {
  const id = req && req.id;
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) fail('Project id is required');
  return id;
}

function optionalId(req) {
  if (req && typeof req.id === 'string' && req.id.length > 0) return req.id;
  return currentId;
}

function requireCurrentOrReqId(req) {
  const id = optionalId(req);
  if (!id) fail('Project id is required');
  return id;
}

function parseRevisionValue(value, label = 'revision') {
  let number = value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) number = Number(value.trim());
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
    fail(`Invalid ${label}`);
  }
  return number;
}

function parseRevision(req) {
  if (req.rev === undefined || req.rev === null) fail('Revision is required');
  return parseRevisionValue(req.rev);
}

function parseOptionalRevision(req) {
  if (req.rev === undefined || req.rev === null) return null;
  return parseRevisionValue(req.rev);
}

function parseInteger(value, label, { min = 0 } = {}) {
  let number = value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) number = Number(value.trim());
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < min) {
    fail(`Invalid ${label}`);
  }
  return number;
}

function parseSheet(req, { positive = true } = {}) {
  if (req.sheet === undefined || req.sheet === null) {
    if (positive) fail('Sheet is required');
    return 0;
  }
  return parseInteger(req.sheet, 'sheet', { min: positive ? 1 : 0 });
}

function parseNumberList(value, label) {
  let list;
  if (Array.isArray(value)) list = value;
  else if (typeof value === 'string') {
    const raw = value.trim();
    if (!raw) fail(`Invalid ${label}`);
    if (raw.startsWith('[')) {
      try { list = JSON.parse(raw); } catch { fail(`Invalid ${label}`); }
      if (!Array.isArray(list)) fail(`Invalid ${label}`);
    } else {
      list = raw.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
    }
  } else {
    fail(`Invalid ${label}`);
  }
  if (list.length === 0) fail(`Invalid ${label}`);
  const result = [];
  for (const item of list) {
    const n = parseInteger(item, label, { min: 1 });
    if (!result.includes(n)) result.push(n);
  }
  return result;
}

function parsePathList(value, label = 'path') {
  if (Array.isArray(value)) {
    return value.map((item) => validatePath(item, label));
  }
  if (typeof value !== 'string') fail(`${label} is required`);
  const trimmed = value.trim();
  if (!trimmed) fail(`${label} is required`);
  if (trimmed.startsWith('[')) {
    let list;
    try { list = JSON.parse(trimmed); } catch { fail(`Invalid ${label} list`); }
    if (!Array.isArray(list) || list.length === 0) fail(`Invalid ${label} list`);
    return list.map((item) => validatePath(item, label));
  }
  return [validatePath(value, label)];
}

function validatePath(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || value.includes('\0')) {
    fail(`Invalid ${label}`);
  }
  if (!path.isAbsolute(value)) fail(`${label} must be absolute`);
  return value;
}

function sanitizeFileName(value, fallback = 'plumb', maxLength = 120) {
  let name = typeof value === 'string' ? value : '';
  name = name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
  name = name.replace(/^\.+/, '').slice(0, maxLength).replace(/[. ]+$/, '');
  return name || fallback;
}

function exportName(project, sheet, extension, separator = ' - ') {
  const left = sanitizeFileName(project && project.name, 'Plumb', 70);
  const right = sheet ? sanitizeFileName(sheet.name, `Sheet ${sheet.id}`, 70) : '';
  return `${right ? left + separator + right : left}.${extension}`;
}

function trackFile(filePath) {
  if (typeof filePath === 'string' && filePath.length > 0) tempFiles.add(filePath);
}

function trackDir(dirPath) {
  if (typeof dirPath === 'string' && dirPath.length > 0) tempDirs.push(dirPath);
}

function ensureTempRoot(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  trackDir(dir);
  return dir;
}

function ensureRenderRoot() {
  if (!renderRoot) renderRoot = ensureTempRoot('plumb-native-render-');
  return renderRoot;
}

function recyclePreviousRender() {
  if (!lastRenderFile) return;
  const previous = lastRenderFile;
  lastRenderFile = null;
  tempFiles.delete(previous);
  try { fs.unlinkSync(previous); } catch { /* already removed */ }
}

function writePrivateFile(filePath, bytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600);
    fs.writeFileSync(fd, bytes);
    try { fs.fchmodSync(fd, 0o600); } catch { /* best effort */ }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function writeOutputFile(target, bytes) {
  const resolved = path.resolve(target);
  let fd;
  try {
    fd = fs.openSync(resolved, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600);
    fs.writeFileSync(fd, bytes);
    try { fs.fchmodSync(fd, 0o600); } catch { /* best effort */ }
  } catch (err) {
    if (err && (err.code === 'EISDIR' || err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'ENOTDIR')) {
      fail('Unable to write export file');
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return resolved;
}

function defaultUserDataDir() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Plumb');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Plumb');
  }
  const configHome = process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME)
    ? process.env.XDG_CONFIG_HOME
    : path.join(home, '.config');
  return path.join(configHome, 'Plumb');
}

function trackProfileFiles() {
  if (!qa) return;
  for (const name of [
    DB_FILENAME,
    `${DB_FILENAME}-wal`,
    `${DB_FILENAME}-shm`,
    'conversations.sqlite',
    'conversations.sqlite-wal',
    'conversations.sqlite-shm',
    'share-bindings.json',
    'share-bindings.pending.json',
  ]) {
    trackFile(path.join(profileDir, name));
  }
}

function initializePaths() {
  if (qa) {
    profileDir = ensureTempRoot('plumb-native-qa-');
  } else {
    profileDir = defaultUserDataDir();
  }
  dbPath = path.join(profileDir, DB_FILENAME);
  if (qa) trackProfileFiles();
  dialogs = createDialogs({ qa });
}

function ensureStore() {
  if (store) return store;
  if (!profileDir) initializePaths();
  if (!qa) fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  store = openStore(dbPath);
  return store;
}

async function getRun() {
  if (run) return run;
  if (!runPromise) {
    runPromise = (async () => {
      if (!fs.existsSync(WASM_PATH)) fail('Document engine is unavailable');
      const mod = await import(pathToFileURL(ENGINE_PATH).href);
      if (!mod || typeof mod.engine !== 'function') fail('Document engine is invalid');
      const bytes = fs.readFileSync(WASM_PATH);
      run = mod.engine(bytes);
      return run;
    })().catch((err) => {
      runPromise = null;
      throw err;
    });
  }
  return runPromise;
}

async function getRaster() {
  if (!rasterPromise) {
    rasterPromise = (async () => {
      if (!fs.existsSync(RASTER_PATH)) fail('Raster helper is unavailable');
      const mod = await import(pathToFileURL(RASTER_PATH).href);
      if (!mod || typeof mod.decodeFiles !== 'function' || typeof mod.renderSheet !== 'function') {
        fail('Raster helper is invalid');
      }
      return mod;
    })().catch((err) => {
      rasterPromise = null;
      throw err;
    });
  }
  return rasterPromise;
}

async function getSearch() {
  if (!searchModulePromise) {
    searchModulePromise = (async () => {
      if (!fs.existsSync(SEARCH_PATH)) fail('Search helper is unavailable');
      const mod = await import(pathToFileURL(SEARCH_PATH).href);
      if (!mod || typeof mod.search !== 'function') fail('Search helper is invalid');
      return mod;
    })().catch((err) => {
      searchModulePromise = null;
      throw err;
    });
  }
  return searchModulePromise;
}

async function handleSearch(req) {
  ensureStore();
  const runFn = await getRun();
  const mod = await getSearch();
  const result = await mod.search({ store, run: runFn }, req);
  if (!isPlainObject(result)) fail('Invalid search response');
  return result;
}

function validateProject(runFn, project, expectedId) {
  if (!isPlainObject(project)) fail('Project must be an object');
  if (Object.hasOwn(project, 'id') && project.id !== undefined) {
    if (typeof project.id !== 'string' || (expectedId !== undefined && project.id !== expectedId)) {
      fail('Cross-project access denied');
    }
  }
  let serialized;
  try { serialized = JSON.stringify(project); } catch { fail('Project must be JSON-serializable'); }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_PROJECT_BYTES) {
    fail('Project exceeds size limit');
  }
  const output = runFn({ project, action: { op: 'validate' } });
  if (!isPlainObject(output)) fail('Document validation failed');
  if (typeof output.error === 'string' && output.error.length > 0) fail(output.error);
  if (!isPlainObject(output.project)) fail('Document validation failed');
  return output.project;
}

function stepAction(runFn, project, action) {
  const output = runFn({ project, action });
  if (!isPlainObject(output)) fail('Document engine failed');
  if (typeof output.error === 'string' && output.error.length > 0) fail(output.error);
  if (!isPlainObject(output.project)) fail('Document validation failed');
  return output;
}

function stackFor(id) {
  let stack = undoStacks.get(id);
  if (!stack) {
    stack = { undo: [], redo: [] };
    undoStacks.set(id, stack);
  }
  return stack;
}

function rememberSave(id, previousProject) {
  const stack = stackFor(id);
  stack.undo.push(previousProject);
  if (stack.undo.length > 75) stack.undo.shift();
  stack.redo = [];
}

function resetStack(id) {
  undoStacks.set(id, { undo: [], redo: [] });
}

function guideExecutable() {
  const raw = process.env.PLUMB_GUIDE;
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0') || !path.isAbsolute(raw)) return null;
  let stat;
  try { stat = fs.lstatSync(raw); } catch { return null; }
  if (stat.isSymbolicLink() || !stat.isFile()) return null;
  if (process.platform !== 'win32') {
    try { fs.accessSync(raw, fs.constants.X_OK); } catch { return null; }
  }
  return raw;
}

function buildGuideEnv(task) {
  const env = Object.create(null);
  for (const name of GUIDE_ENV_ALLOWLIST) {
    if (task !== 'classify' && name === 'TYPESAFE_API_KEY') continue;
    if (task !== 'review' && name.startsWith('TINKER_')) continue;
    const value = process.env[name];
    if (typeof value === 'string') env[name] = value;
  }
  return env;
}

function guideFailed(code) {
  return { ok: false, kind: '', review: '', error: code };
}

function checkGuideInput(task, text) {
  if (task !== 'classify' && task !== 'review') return 'unknown_task';
  if (typeof text !== 'string') return 'text_required';
  if (text.trim().length === 0) return 'text_required';
  if (Buffer.byteLength(text, 'utf8') > MAX_GUIDE_TEXT_BYTES) return 'text_too_long';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 10 && code !== 9 && code !== 13) || code === 127) {
      return 'text_control_characters';
    }
  }
  return '';
}

function normalizeGuideOutput(rawStdout, exitCode) {
  if (exitCode !== 0) return guideFailed('guide_failed');
  if (rawStdout.length === 0) return guideFailed('guide_empty_reply');
  let parsed;
  try { parsed = JSON.parse(rawStdout.toString('utf8')); } catch { return guideFailed('guide_invalid_reply'); }
  if (!isPlainObject(parsed)) return guideFailed('guide_invalid_reply');
  if (parsed.ok === true) {
    const kind = typeof parsed.kind === 'string' && parsed.kind.length <= 64 && !CONTROL_CHAR_PATTERN.test(parsed.kind)
      ? parsed.kind : '';
    const review = typeof parsed.review === 'string' && parsed.review.length <= 2048 ? parsed.review : '';
    return { ok: true, kind, review, error: '' };
  }
  const error = typeof parsed.error === 'string' && ERROR_CODE_PATTERN.test(parsed.error)
    ? parsed.error : 'guide_error';
  return guideFailed(error);
}

function stopGuideChild(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try { child.kill('SIGTERM'); } catch { return; }
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* exited */ }
    }
  }, KILL_GRACE_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

async function runGuide(task, text) {
  const guidePath = guideExecutable();
  if (!guidePath) return guideFailed('guide_unavailable');
  const payload = JSON.stringify({ task, text });
  const payloadBytes = Buffer.byteLength(payload, 'utf8');
  const message = task === 'classify'
    ? 'Send this text for measurement kind classification?'
    : 'Send this text for advisory scope review?';
  const detail = [
    'Plumb will send the exact text below to the configured local helper executable, which may forward it to an external AI provider:',
    '',
    `Task: ${task}`,
    `Helper: ${guidePath}`,
    `Payload bytes: ${payloadBytes}`,
    '',
    '--- Exact text to send ---',
    text,
    '--- End of text ---',
    '',
    'No project sheets, drawings, measurements, or access tokens are sent. Results are advisory only and never modify your project.',
  ].join('\n');
  const allowed = await dialogs.confirm({
    title: 'Confirm External Assistant Request',
    message,
    detail,
    label: 'Send',
    cancelLabel: 'Cancel',
  });
  if (!allowed) return guideFailed('cancelled');
  const timeoutMs = task === 'classify' ? CLASSIFY_TIMEOUT_MS : REVIEW_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let outLen = 0;
    let errLen = 0;
    const chunks = [];
    let timeoutTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      if (guideChild === child) guideChild = null;
      resolve(result);
    };
    let child;
    try {
      child = spawn(guidePath, [], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildGuideEnv(task),
      });
    } catch {
      resolve(guideFailed('guide_unavailable'));
      return;
    }
    guideChild = child;
    timeoutTimer = setTimeout(() => {
      stopGuideChild(child);
      finish(guideFailed('timeout'));
    }, timeoutMs);
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
    child.stdout.on('data', (chunk) => {
      outLen += chunk.length;
      if (outLen > MAX_GUIDE_OUTPUT_BYTES) {
        stopGuideChild(child);
        finish(guideFailed('output_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errLen += chunk.length;
      if (errLen > MAX_GUIDE_STDERR_BYTES) {
        try { child.stderr.resume(); } catch { /* ignore */ }
      }
    });
    child.stdin.on('error', () => { /* child may exit early */ });
    child.on('error', () => finish(guideFailed('guide_unavailable')));
    child.on('close', (code) => finish(normalizeGuideOutput(Buffer.concat(chunks), code)));
    try {
      child.stdin.end(payload, 'utf8');
    } catch {
      stopGuideChild(child);
      finish(guideFailed('guide_unavailable'));
    }
  });
}

async function openExternalUrl(url) {
  if (typeof url !== 'string' || url.length === 0 || url.length > 4096 || url.includes('\0')) {
    fail('Invalid URL');
  }
  let parsed;
  try { parsed = new URL(url); } catch { fail('Invalid URL'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') fail('Unsupported URL');
  const href = parsed.href;
  let command;
  let args;
  if (process.platform === 'darwin') { command = '/usr/bin/open'; args = [href]; }
  else if (process.platform === 'win32') { command = 'rundll32.exe'; args = ['url.dll,FileProtocolHandler', href]; }
  else { command = 'xdg-open'; args = [href]; }
  await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { shell: false, windowsHide: true, stdio: 'ignore', detached: process.platform !== 'win32' });
    } catch {
      reject(new Error('Unable to open link'));
      return;
    }
    let done = false;
    const finish = (err) => { if (done) return; done = true; if (err) reject(err); else resolve(); };
    child.once('error', () => finish(new Error('Unable to open link')));
    child.once('spawn', () => {
      try { child.unref(); } catch { /* ignore */ }
      finish();
    });
  });
}

async function getSharing() {
  if (sharing) return sharing;
  if (!sharingPromise) {
    sharingPromise = (async () => {
      const storeNow = ensureStore();
      const runFn = await getRun();
      if (qa) {
        for (const name of ['share-bindings.json', 'share-bindings.pending.json']) {
          trackFile(path.join(profileDir, name));
        }
      }
      sharing = createShare({
        store: storeNow,
        userData: profileDir,
        validate: async (project) => {
          const r = await getRun();
          return validateProject(r, project);
        },
        decide: (local, remote) => {
          const out = runFn({ action: { op: 'sync-choice', id: Number(local) ? 1 : 0, sheet: Number(remote) ? 1 : 0 } });
          if (typeof out.body !== 'string') fail('Invalid sync decision');
          return out.body;
        },
      });
      return sharing;
    })().catch((err) => {
      sharingPromise = null;
      throw err;
    });
  }
  return sharingPromise;
}

async function getChatHost() {
  if (chatHost) return chatHost;
  if (!chatHostPromise) {
    chatHostPromise = (async () => {
      const storeNow = ensureStore();
      const runFn = await getRun();
      if (!fs.existsSync(CHAT_HOST_PATH)) fail('Chat helper is unavailable');
      const mod = await import(pathToFileURL(CHAT_HOST_PATH).href);
      if (!mod || typeof mod.createChatHost !== 'function') fail('Chat helper is invalid');
      if (qa) {
        for (const name of ['conversations.sqlite', 'conversations.sqlite-wal', 'conversations.sqlite-shm']) {
          trackFile(path.join(profileDir, name));
        }
      }
      const confirm = async (message, detail, label) => dialogs.confirm({
        title: 'Plumb',
        message: typeof message === 'string' ? message : '',
        detail: typeof detail === 'string' ? detail : '',
        label: typeof label === 'string' && label.length > 0 ? label : 'OK',
        cancelLabel: 'Cancel',
      });
      const host = mod.createChatHost({
        userData: profileDir,
        store: storeNow,
        run: runFn,
        confirm,
        openExternal: openExternalUrl,
      });
      if (!host || typeof host.handle !== 'function') fail('Chat helper is invalid');
      chatHost = host;
      return host;
    })().catch((err) => {
      chatHostPromise = null;
      throw err;
    });
  }
  return chatHostPromise;
}

function qaImportPaths(req) {
  const f = fieldsOf(req);
  if (typeof f.paths === 'string' && f.paths.trim()) return parsePathList(f.paths, 'import path');
  if (typeof f.path === 'string' && f.path.trim()) return parsePathList(f.path, 'import path');
  if (typeof req.argument === 'string' && req.argument.trim()) return parsePathList(req.argument, 'import path');
  fail('QA import requires fields.path, fields.paths or argument');
}

async function decodedPages(req, replace) {
  let paths;
  if (qa) {
    paths = qaImportPaths(req);
  } else if (replace) {
    const picked = await dialogs.openFile({ title: 'Choose a replacement plan' });
    if (!picked) return null;
    paths = [picked];
  } else {
    const picked = await dialogs.openFiles({ title: 'Choose plans to import' });
    if (!picked || picked.length === 0) return null;
    paths = picked;
  }
  const raster = await getRaster();
  const pages = await raster.decodeFiles(paths);
  if (!Array.isArray(pages)) fail('Plan import returned no pages');
  return pages;
}

function normalizeDecodedPage(page) {
  if (!isPlainObject(page)) fail('Decoded plan page is invalid');
  const width = Number(page.width);
  const height = Number(page.height);
  const ppiRaw = page.ppi === undefined || page.ppi === null ? 0 : Number(page.ppi);
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    fail('Decoded plan page dimensions are invalid');
  }
  if (!Number.isFinite(ppiRaw) || ppiRaw < 0) fail('Decoded plan page density is invalid');
  if (typeof page.src !== 'string' || page.src.length === 0) fail('Decoded plan page image is missing');
  const name = typeof page.name === 'string' && page.name.length > 0 ? page.name : 'Sheet';
  const text = typeof page.text === 'string' ? page.text : '';
  const words = page.words === undefined || page.words === null ? [] : page.words;
  return { name, width, height, ppi: ppiRaw, src: page.src, text, words };
}

async function handleStartup() {
  ensureStore();
  let record = null;
  if (currentId) {
    try {
      const list = store.list();
      const row = list.find((item) => item.id === currentId && !item.archived);
      if (row) record = store.read(currentId);
    } catch { record = null; }
  }
  if (!record) {
    const row = store.list().find((item) => !item.archived);
    if (row) record = store.read(row.id);
  }
  if (!record) {
    const runFn = await getRun();
    const sample = runFn({ action: { op: 'sample' } });
    if (!isPlainObject(sample) || sample.error) fail('Unable to create sample project');
    const validated = validateProject(runFn, sample.project);
    record = store.create(validated, {});
  }
  currentId = record.id;
  resetStack(record.id);
  return { id: record.id, rev: record.rev, project: record.project };
}

function handleList() {
  ensureStore();
  return {
    items: store.list().map(({ id, name, rev, archived }) => ({ id, name, rev, archived })),
  };
}

function handleOpen(req) {
  ensureStore();
  const id = requireId(req);
  const record = store.read(id);
  currentId = id;
  resetStack(id);
  return { id: record.id, rev: record.rev, project: record.project };
}

async function handleSave(req) {
  ensureStore();
  const id = requireId(req);
  const rev = parseRevision(req);
  if (!isPlainObject(req.project)) fail('Project is required');
  const runFn = await getRun();
  const validated = validateProject(runFn, req.project, id);
  const previous = store.read(id).project;
  const saved = store.save(id, rev, validated, {}, 'desktop');
  rememberSave(id, previous);
  currentId = id;
  return { id: saved.id, rev: saved.rev, project: saved.project };
}

async function handleNew(req) {
  ensureStore();
  if (!isPlainObject(req.project)) fail('Project is required');
  const runFn = await getRun();
  const validated = validateProject(runFn, req.project);
  const created = store.create(validated, {});
  currentId = created.id;
  resetStack(created.id);
  return { id: created.id, rev: created.rev, project: created.project };
}

async function handleUndo(req, direction) {
  ensureStore();
  const id = requireId(req);
  const stack = stackFor(id);
  const source = direction === 'undo' ? stack.undo : stack.redo;
  const target = direction === 'undo' ? stack.redo : stack.undo;
  if (source.length === 0) fail(direction === 'undo' ? 'Nothing to undo' : 'Nothing to redo');
  const explicitRev = parseOptionalRevision(req);
  const current = store.read(id);
  const rev = explicitRev === null ? current.rev : explicitRev;
  const runFn = await getRun();
  const restored = validateProject(runFn, source[source.length - 1], id);
  const saved = store.save(id, rev, restored, {}, 'desktop');
  source.pop();
  target.push(current.project);
  if (target.length > 75) target.shift();
  currentId = id;
  return { id: saved.id, rev: saved.rev, project: saved.project };
}

function renderMode(argument) {
  if (argument === undefined || argument === null) return 'base';
  if (typeof argument !== 'string') fail('Invalid render mode');
  const mode = argument.trim().toLowerCase();
  if (!mode) return 'base';
  if (!RENDER_MODES.has(mode)) fail('Invalid render mode');
  return mode;
}

async function resolveRenderContext(req) {
  ensureStore();
  const id = requireCurrentOrReqId(req);
  const sheetId = parseSheet(req);
  const record = store.read(id);
  const project = isPlainObject(req.project) ? req.project : record.project;
  if (!project || !Array.isArray(project.sheets)) fail('Project sheets are unavailable');
  const sheet = project.sheets.find((item) => item && Number(item.id) === sheetId);
  if (!sheet) fail('Sheet not found');
  const asset = store.asset(id, sheet.asset);
  if (!asset || typeof asset.src !== 'string') fail('Sheet artwork is missing');
  let revisionSrc = '';
  if (sheet.overlay && Number(sheet.overlay) > 0) {
    const other = project.sheets.find((item) => item && Number(item.id) === Number(sheet.overlay));
    if (other) {
      const revision = store.asset(id, other.asset);
      if (revision && typeof revision.src === 'string') revisionSrc = revision.src;
    }
  }
  return {
    id,
    project,
    sheet,
    src: asset.src,
    revisionSrc,
    overlay: typeof req.overlay === 'string' ? req.overlay : '',
    mode: renderMode(req.argument),
  };
}

function bufferFrom(value, label) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  fail(`${label} did not produce a buffer`);
}

async function handleRender(req) {
  const context = await resolveRenderContext(req);
  const raster = await getRaster();
  const bytes = bufferFrom(await raster.renderSheet({
    sheet: context.sheet,
    src: context.src,
    overlay: context.overlay,
    revisionSrc: context.revisionSrc,
    mode: context.mode,
    format: 'png',
  }), 'Rendering');
  if (bytes.length === 0) fail('Rendering was empty');
  const root = ensureRenderRoot();
  const filePath = path.join(root, `render-${Date.now()}-${crypto.randomUUID()}.png`);
  writePrivateFile(filePath, bytes);
  trackFile(filePath);
  lastRenderFile = filePath;
  return { path: filePath };
}

async function qaDestination(req, extension, defaultName) {
  const f = fieldsOf(req);
  if (typeof f.path === 'string' && f.path.trim()) {
    return path.resolve(validatePath(f.path, 'destination path'));
  }
  const root = ensureRenderRoot();
  const exportsDir = path.join(root, 'exports');
  if (!fs.existsSync(exportsDir)) {
    fs.mkdirSync(exportsDir, { mode: 0o700 });
    trackDir(exportsDir);
  }
  try { fs.chmodSync(exportsDir, 0o700); } catch { /* best effort */ }
  const generated = path.join(exportsDir, `${Date.now()}-${crypto.randomUUID()}-${sanitizeFileName(defaultName, `export.${extension}`, 160)}`);
  trackFile(generated);
  return generated;
}

async function saveDestination(req, extension, defaultName, title) {
  if (qa) return qaDestination(req, extension, defaultName);
  const picked = await dialogs.saveFile({ title, defaultName });
  if (!picked) return null;
  return picked;
}

async function handleExportImage(req, format) {
  const context = await resolveRenderContext(req);
  const raster = await getRaster();
  const bytes = bufferFrom(await raster.renderSheet({
    sheet: context.sheet,
    src: context.src,
    overlay: context.overlay,
    revisionSrc: context.revisionSrc,
    mode: context.mode,
    format,
  }), 'Rendering');
  if (bytes.length === 0) fail('Rendering was empty');
  const extension = format === 'pdf' ? 'pdf' : 'png';
  const defaultName = exportName(context.project, context.sheet, extension);
  const destination = await saveDestination(
    req,
    extension,
    defaultName,
    format === 'pdf' ? 'Export PDF' : 'Export PNG',
  );
  if (!destination) return { status: 'cancelled' };
  writeOutputFile(destination, bytes);
  return { path: path.resolve(destination) };
}

async function handleImport(req) {
  ensureStore();
  const id = requireId(req);
  const rev = parseRevision(req);
  const pages = await decodedPages(req, false);
  if (pages === null) return { status: 'cancelled' };
  if (pages.length === 0) fail('No plan pages were found');
  const runFn = await getRun();
  const selection = runFn({action:{op:'page-range',id:pages.length,fields:{range:fieldString(req,'range')}}});
  if (selection.error) fail(selection.error);
  const selected = JSON.parse(selection.body);
  if (!Array.isArray(selected) || !selected.length) fail('Choose at least one drawing.');
  const record = store.read(id);
  if (record.rev !== rev) fail('The project changed. Reopen it before importing.');
  let project = record.project;
  const assets = {};
  for (const number of selected) {
    const page = normalizeDecodedPage(pages[number-1]);
    const key = crypto.randomUUID();
    assets[key] = { src: page.src, text: page.text, words: page.words };
    const output = stepAction(runFn, project, {
      op: 'add-sheet',
      fields: {
        asset: key,
        name: page.name,
        width: String(page.width),
        height: String(page.height),
        ppi: String(page.ppi),
      },
    });
    project = output.project;
  }
  const validated = validateProject(runFn, project, id);
  const saved = store.save(id, rev, validated, assets, 'desktop');
  rememberSave(id, record.project);
  currentId = id;
  return { id: saved.id, rev: saved.rev, project: saved.project };
}

async function handleReplace(req) {
  ensureStore();
  const id = requireId(req);
  const rev = parseRevision(req);
  const sheetId = parseSheet(req);
  const pages = await decodedPages(req, true);
  if (pages === null) return { status: 'cancelled' };
  if (pages.length !== 1) fail('Choose a file containing exactly one replacement page.');
  const confirmed = await dialogs.confirm({
    title: 'Replace plan',
    message: 'Replace this plan and clear its scale verification and revision alignments? The original stays in history.',
    label: 'Replace',
    cancelLabel: 'Cancel',
  });
  if (!confirmed) return { status: 'cancelled' };
  const page = normalizeDecodedPage(pages[0]);
  const key = crypto.randomUUID();
  const assets = { [key]: { src: page.src, text: page.text, words: page.words } };
  const runFn = await getRun();
  const record = store.read(id);
  const output = stepAction(runFn, record.project, {
    op: 'replace-sheet',
    sheet: sheetId,
    fields: {
      asset: key,
      name: page.name,
      width: String(page.width),
      height: String(page.height),
      ppi: String(page.ppi),
    },
  });
  const validated = validateProject(runFn, output.project, id);
  const saved = store.save(id, rev, validated, assets, 'desktop');
  rememberSave(id, record.project);
  currentId = id;
  return { id: saved.id, rev: saved.rev, project: saved.project };
}

async function handleExportCsv(req) {
  ensureStore();
  const runFn = await getRun();
  const id = requireCurrentOrReqId(req);
  const {project,rev} = store.read(id);
  const expected = parseOptionalRevision(req);
  if (expected !== null && rev !== expected) fail('Reopen the latest revision before exporting.');
  let contents;
  if (qa && typeof req.argument === 'string' && req.argument.length > 0) {
    contents = req.argument;
  } else {
    if (!project) fail('Project is required');
    const sheet = parseSheet(req, { positive: false });
    const bid = req.bid === undefined || req.bid === null ? 0 : parseInteger(req.bid, 'bid', { min: 0 });
    const area = fieldString(req, 'area');
    const output = runFn({
      project,
      action: { op: 'csv' },
      view: { tab: 'takeoff', sheet, bid, area },
    });
    if (!isPlainObject(output)) fail('CSV export failed');
    if (typeof output.error === 'string' && output.error.length > 0) fail(output.error);
    if (typeof output.csv !== 'string') fail('CSV export failed');
    contents = output.csv;
  }
  const defaultName = `${sanitizeFileName(project && project.name, 'Plumb', 100)}.csv`;
  const destination = await saveDestination(req, 'csv', defaultName, 'Export CSV');
  if (!destination) return { status: 'cancelled' };
  if (store.read(id).rev !== rev) fail('The estimate changed. Reopen it and export again.');
  writeOutputFile(destination, Buffer.from(contents, 'utf8'));
  return { path: path.resolve(destination) };
}

async function handleEstimate(req) {
  ensureStore();
  const id = requireId(req);
  const rev = parseRevision(req);
  const sheet = parseSheet(req, {positive:false});
  const bid = parseInteger(req.bid ?? 0, 'bid');
  const runFn = await getRun();
  const record = store.read(id);
  if (record.rev !== rev) fail('Reopen the latest revision before exporting.');
  const result = runFn({project:record.project, action:{op:req.op,id:rev}, view:{sheet,bid,area:fieldString(req,'area')}});
  if (result.error || !result.body) fail(result.error || 'The estimate is empty.');
  const workbook = req.op === 'workbook';
  const extension = workbook ? 'xml' : 'pdf';
  const file = `${sanitizeFileName(record.project.name,'Plumb',90)} - Estimate r${rev}.${extension}`;
  const destination = await saveDestination(req,extension,file,workbook ? 'Save estimate workbook' : 'Save estimate PDF');
  if (!destination) return {status:'cancelled'};
  const bytes = workbook ? Buffer.from(result.body,'utf8') : (await import('./estimate.mjs')).estimatePdf(JSON.parse(result.body));
  if (store.read(id).rev !== rev) fail('The estimate changed. Reopen it and export again.');
  writeOutputFile(destination,bytes);
  return {path:path.resolve(destination)};
}

async function resolveBackupProject(req) {
  const id = requireCurrentOrReqId(req);
  const record = store.read(id);
  let project = record.project;
  const sheetsField = fieldString(req, 'sheets');
  if (sheetsField.trim()) {
    const ids = parseNumberList(sheetsField, 'sheet selection');
    const runFn = await getRun();
    const output = stepAction(runFn, project, { op: 'exchange', ids });
    project = output.project;
  }
  return { id, project };
}

function collectAssets(id, project) {
  const assets = {};
  const sheets = Array.isArray(project.sheets) ? project.sheets : [];
  for (const sheet of sheets) {
    const key = sheet && sheet.asset;
    if (typeof key !== 'string' || key.length === 0) fail('Sheet artwork key is invalid');
    if (Object.hasOwn(assets, key)) continue;
    const data = store.asset(id, key);
    if (data === null || data === undefined) fail('Missing sheet image.');
    assets[key] = data;
  }
  return assets;
}

async function handleBackup(req) {
  ensureStore();
  const { id, project } = await resolveBackupProject(req);
  const assets = collectAssets(id, project);
  const bundle = { format: 'plumb/1', project, assets };
  let text;
  try { text = JSON.stringify(bundle); } catch { fail('Project package is not serializable'); }
  if (typeof text !== 'string') fail('Project package is not serializable');
  if (Buffer.byteLength(text, 'utf8') > MAX_BUNDLE_BYTES) {
    fail('Project exceeds the 225 MB portable package limit. Export fewer sheets.');
  }
  const defaultName = `${sanitizeFileName(project.name, 'Plumb', 100)}.plumb`;
  const destination = await saveDestination(req, 'plumb', defaultName, 'Save package');
  if (!destination) return { status: 'cancelled' };
  writeOutputFile(destination, Buffer.from(text, 'utf8'));
  return { path: path.resolve(destination) };
}

async function handleRestore(req) {
  ensureStore();
  let source;
  if (qa) {
    const f = fieldsOf(req);
    if (typeof f.path === 'string' && f.path.trim()) source = f.path;
    else if (typeof req.argument === 'string' && req.argument.trim()) source = req.argument;
    else fail('QA restore requires fields.path or argument');
  } else {
    source = await dialogs.openFile({ title: 'Open package' });
    if (!source) return { status: 'cancelled' };
  }
  const resolved = path.resolve(validatePath(source, 'package path'));
  let stat;
  try { stat = fs.lstatSync(resolved); } catch { fail('Package not found'); }
  if (stat.isSymbolicLink() || !stat.isFile()) fail('Package must be a regular file');
  if (stat.size <= 0 || stat.size > MAX_BUNDLE_BYTES) fail('Package exceeds the 225 MB limit');
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')); } catch { fail('Invalid Plumb package'); }
  if (!isPlainObject(parsed) || parsed.format !== 'plumb/1' || !isPlainObject(parsed.project) || !isPlainObject(parsed.assets)) {
    fail('Not a Plumb document.');
  }
  const runFn = await getRun();
  const project = validateProject(runFn, parsed.project);
  const assets = {};
  const remap = new Map();
  const sheets = Array.isArray(project.sheets) ? project.sheets : [];
  for (const sheet of sheets) {
    const oldKey = sheet && sheet.asset;
    if (typeof oldKey !== 'string' || !Object.hasOwn(parsed.assets, oldKey) || !parsed.assets[oldKey]) {
      fail('Missing sheet image.');
    }
    if (!remap.has(oldKey)) remap.set(oldKey, crypto.randomUUID());
    const newKey = remap.get(oldKey);
    sheet.asset = newKey;
    assets[newKey] = parsed.assets[oldKey];
  }
  if (fieldString(req, 'copy') === 'yes') {
    project.name = `${project.name || 'Untitled project'} · Copy`.slice(0, 512);
  }
  const created = store.create(project, assets);
  currentId = created.id;
  resetStack(created.id);
  return { id: created.id, rev: created.rev, project: created.project };
}

async function handleDuplicate(req) {
  ensureStore();
  const id = requireCurrentOrReqId(req);
  const record = store.read(id);
  const project = JSON.parse(JSON.stringify(record.project));
  const oldAssets = collectAssets(id, project);
  const remap = new Map();
  const assets = {};
  for (const sheet of Array.isArray(project.sheets) ? project.sheets : []) {
    const oldKey = sheet.asset;
    if (!Object.hasOwn(oldAssets, oldKey)) fail('Missing sheet image.');
    if (!remap.has(oldKey)) remap.set(oldKey, crypto.randomUUID());
    const newKey = remap.get(oldKey);
    sheet.asset = newKey;
    assets[newKey] = oldAssets[oldKey];
  }
  project.name = `${project.name || 'Untitled project'} · Copy`.slice(0, 512);
  const runFn = await getRun();
  const validated = validateProject(runFn, project);
  const created = store.create(validated, assets);
  currentId = created.id;
  resetStack(created.id);
  return { id: created.id, rev: created.rev, project: created.project };
}

function handleHistory(req) {
  ensureStore();
  const id = requireId(req);
  const rows = store.history(id);
  const items = rows.map((row) => {
    const actor = typeof row.actor === 'string' && row.actor.startsWith('agent:') ? 'Agent' : 'Desktop';
    const when = new Date(row.updated).toISOString();
    return { id: String(row.rev), name: `${row.name} · r${row.rev} · ${actor} · ${when}` };
  });
  return { id, items };
}

function revisionFromRequest(req) {
  if (typeof req.argument === 'string' && req.argument.trim()) {
    return parseRevisionValue(req.argument.trim(), 'revision');
  }
  const field = fieldString(req, 'rev');
  if (field) return parseRevisionValue(field, 'revision');
  fail('Revision is required');
}

function handleRevision(req) {
  ensureStore();
  const id = requireId(req);
  const rev = revisionFromRequest(req);
  const record = store.revision(id, rev);
  return { id: record.id, rev: record.rev, project: record.project };
}

async function handleRestoreRevision(req) {
  ensureStore();
  const id = requireId(req);
  const historical = revisionFromRequest(req);
  const confirmed = await dialogs.confirm({
    title: 'Restore revision',
    message: `Restore revision ${historical}? Your current version stays in history.`,
    label: 'Restore',
    cancelLabel: 'Cancel',
  });
  if (!confirmed) return { status: 'cancelled' };
  const past = store.revision(id, historical);
  const explicitRev = parseOptionalRevision(req);
  const current = store.read(id);
  const rev = explicitRev === null ? current.rev : explicitRev;
  const runFn = await getRun();
  const validated = validateProject(runFn, past.project, id);
  const saved = store.save(id, rev, validated, {}, 'desktop');
  rememberSave(id, current.project);
  currentId = id;
  return { id: saved.id, rev: saved.rev, project: saved.project };
}

async function handleArchive(req, unarchive) {
  ensureStore();
  const id = requireId(req);
  const rev = parseRevision(req);
  let archived = !unarchive;
  const argument = typeof req.argument === 'string' ? req.argument.trim().toLowerCase() : '';
  const flag = fieldString(req, 'archived').trim().toLowerCase();
  if (argument === 'restore' || argument === 'unarchive' || argument === 'false' || argument === 'no' || flag === 'false' || flag === 'no') {
    archived = false;
  }
  if (archived) {
    const confirmed = await dialogs.confirm({
      title: 'Archive project',
      message: 'Archive this project? You can restore it from Projects.',
      label: 'Archive',
      cancelLabel: 'Cancel',
    });
    if (!confirmed) return { status: 'cancelled' };
  }
  const result = store.archive(id, rev, archived);
  resetStack(id);
  if (archived && currentId === id) currentId = null;
  return { id: result.id, rev: result.rev, status: result.archived ? 'archived' : 'active' };
}

function handleGrants(req) {
  ensureStore();
  const id = requireId(req);
  const rows = store.grants(id);
  const items = rows.map((grant) => ({
    id: String(grant.id),
    name: `${grant.write ? 'Editor' : 'Reader'} · expires ${new Date(grant.expires).toISOString()}`,
  }));
  return { id, items };
}

function handleIssueGrant(req) {
  ensureStore();
  const id = requireId(req);
  const writeField = fieldString(req, 'write').trim().toLowerCase();
  const arg = typeof req.argument === 'string' ? req.argument.trim().toLowerCase() : '';
  const write = ['yes', 'true', '1', 'write', 'edit', 'editor'].includes(writeField)
    || ['write', 'edit', 'editor'].includes(arg);
  const ttlRaw = fieldString(req, 'ttlMinutes') || fieldString(req, 'ttl') || '60';
  const ttl = Number(ttlRaw);
  const grant = store.issue(id, write, ttl);
  return {
    id,
    status: 'issued',
    token: grant.token,
    expires: grant.expires,
    items: [{ id: String(grant.id), name: write ? 'Editor' : 'Reader' }],
  };
}

function handleRevokeGrant(req) {
  ensureStore();
  const id = requireId(req);
  const grantId = typeof req.argument === 'string' && req.argument.trim()
    ? req.argument.trim()
    : fieldString(req, 'grant');
  if (!grantId) fail('Grant id is required');
  store.revoke(id, grantId);
  return { id, status: 'revoked' };
}

async function chooseShareFolder(req, title) {
  if (qa) {
    const dir = fieldString(req, 'path');
    if (!dir) fail('QA share operation requires fields.path directory');
    return validatePath(dir, 'share directory');
  }
  const picked = await dialogs.chooseFolder({ title });
  return picked || null;
}

async function handleShare(req, forcedAction) {
  ensureStore();
  const detail = await getSharing();
  let action = forcedAction;
  if (!action) {
    if (typeof req.argument === 'string' && req.argument.trim()) action = req.argument.trim().toLowerCase();
    else if (fieldString(req, 'action')) action = fieldString(req, 'action').trim().toLowerCase();
    else action = 'info';
  }
  if (!['info', 'publish', 'join', 'sync', 'fork'].includes(action)) fail('Invalid sharing operation');

  if (action === 'info') {
    const id = requireId(req);
    const local = store.read(id);
    const info = await detail.info(id);
    if (!info) return { id, rev: local.rev, status: 'unshared' };
    return {
      id,
      rev: local.rev,
      path: info.directory,
      status: local.rev === info.localRev ? 'current' : 'local',
      share: { directory: info.directory, rev: info.rev, localRev: info.localRev },
    };
  }

  if (action === 'publish') {
    const id = requireId(req);
    const rev = parseRevision(req);
    const directory = await chooseShareFolder(req, 'Choose a folder to publish this job');
    if (!directory) return { status: 'cancelled' };
    const confirmed = await dialogs.confirm({
      title: 'Publish full job?',
      message: 'Publish the full job to this folder?',
      detail: `Folder: ${directory}\n\nThe full job, including drawings and project details, may be shared with anyone who can access this folder. Only use a trusted, coherent folder that supports hard links.`,
      label: 'Publish',
      cancelLabel: 'Cancel',
    });
    if (!confirmed) return { status: 'cancelled' };
    const info = await detail.publish(id, rev, directory);
    return {
      id,
      rev,
      path: info.directory,
      status: 'published',
      share: { directory: info.directory, rev: info.rev, localRev: info.localRev },
    };
  }

  if (action === 'join') {
    const directory = await chooseShareFolder(req, 'Choose a shared job folder');
    if (!directory) return { status: 'cancelled' };
    const record = await detail.join(directory);
    currentId = record.id;
    resetStack(record.id);
    return { id: record.id, rev: record.rev, project: record.project, path: directory, status: 'joined' };
  }

  if (action === 'sync') {
    const id = requireId(req);
    const rev = parseRevision(req);
    const info = await detail.info(id);
    if (!info) fail('Project is not shared');
    const confirmed = await dialogs.confirm({
      title: 'Sync shared revisions',
      message: 'Sync the full job with this folder?',
      detail: `Folder: ${info.directory}\n\nSync can bring in changes or publish drawings, notes and rates to everyone with folder access. If both copies changed, neither will be overwritten.`,
      label: 'Sync',
      cancelLabel: 'Cancel',
    });
    if (!confirmed) return { status: 'cancelled' };
    const result = await detail.sync(id, rev, info.directory);
    currentId = id;
    if (result.status === 'pull') resetStack(id);
    return {
      id,
      rev: result.record.rev,
      project: result.record.project,
      status: result.status,
    };
  }

  // fork
  const id = requireId(req);
  const record = await detail.fork(id);
  currentId = record.id;
  resetStack(record.id);
  return { id: record.id, rev: record.rev, project: record.project, status: 'forked' };
}

async function handleAction(req) {
  ensureStore();
  const runFn = await getRun();
  if (!isPlainObject(req.action) || typeof req.action.op !== 'string' || req.action.op.length === 0) {
    fail('Missing action');
  }
  let id = typeof req.id === 'string' && req.id.length > 0 ? req.id : '';
  let project;
  if (isPlainObject(req.project)) {
    project = validateProject(runFn, req.project, id || undefined);
  } else {
    const pid = id || currentId;
    if (!pid) fail('Project id is required');
    id = pid;
    project = store.read(pid).project;
  }
  const output = stepAction(runFn, project, req.action);
  const persist = !READ_ONLY_ACTIONS.has(req.action.op)
    && id.length > 0
    && req.rev !== undefined
    && req.rev !== null
    && fieldString(req, 'persist') !== 'no';
  if (!persist) {
    const reply = { project: output.project };
    if (id) {
      try {
        const record = store.read(id);
        reply.id = record.id;
        reply.rev = record.rev;
      } catch { /* unsaved project */ }
    }
    return reply;
  }
  const rev = parseRevision(req);
  const validated = validateProject(runFn, output.project, id);
  const previous = store.read(id).project;
  const saved = store.save(id, rev, validated, {}, 'desktop');
  rememberSave(id, previous);
  currentId = id;
  return { id: saved.id, rev: saved.rev, project: saved.project };
}

async function handleValidate(req) {
  ensureStore();
  const runFn = await getRun();
  if (isPlainObject(req.project)) {
    const validated = validateProject(runFn, req.project, typeof req.id === 'string' && req.id ? req.id : undefined);
    return { project: validated };
  }
  const id = requireCurrentOrReqId(req);
  const record = store.read(id);
  return { id: record.id, rev: record.rev, project: validateProject(runFn, record.project, id) };
}

async function handleRateTemplate(req) {
  ensureStore();
  const runFn = await getRun();
  let project;
  let id = '';
  if (isPlainObject(req.project)) {
    project = validateProject(runFn, req.project);
  } else {
    id = requireCurrentOrReqId(req);
    project = store.read(id).project;
  }
  const output = stepAction(runFn, project, { op: 'rate-template' });
  const reply = { project: output.project };
  if (id) {
    try {
      const record = store.read(id);
      reply.id = record.id;
      reply.rev = record.rev;
    } catch { /* ignore */ }
  }
  return reply;
}

async function handleSample() {
  const runFn = await getRun();
  const output = runFn({ action: { op: 'sample' } });
  if (!isPlainObject(output) || output.error) fail('Unable to create sample project');
  return { project: output.project };
}

async function handleAssist(req) {
  const task = fieldString(req, 'task').trim();
  const text = typeof req.argument === 'string' ? req.argument : fieldString(req, 'text');
  const inputError = checkGuideInput(task, text);
  if (inputError) return { guide: guideFailed(inputError) };
  const result = await runGuide(task, text);
  return { guide: result };
}

async function handleConfirm(req) {
  const f = fieldsOf(req);
  const message = typeof req.argument === 'string' && req.argument.length > 0
    ? req.argument
    : fieldString(req, 'message');
  const confirmed = await dialogs.confirm({
    title: fieldString(req, 'title') || 'Plumb',
    message: message || 'Continue?',
    detail: fieldString(req, 'detail'),
    label: fieldString(req, 'label') || 'OK',
    cancelLabel: fieldString(req, 'cancelLabel') || 'Cancel',
  });
  return { status: confirmed ? 'ok' : 'cancelled' };
}

async function dispatch(req) {
  if (!isPlainObject(req)) fail('Request must be a JSON object');
  const op = typeof req.op === 'string' ? req.op : '';
  if (!op) fail('Missing operation');

  switch (op) {
    case 'startup': return handleStartup();
    case 'list': return handleList();
    case 'open': return handleOpen(req);
    case 'save': return handleSave(req);
    case 'new': return handleNew(req);
    case 'undo': return handleUndo(req, 'undo');
    case 'redo': return handleUndo(req, 'redo');
    case 'render': return handleRender(req);
    case 'import': return handleImport(req);
    case 'replace': return handleReplace(req);
    case 'export-png': return handleExportImage(req, 'png');
    case 'export-pdf': return handleExportImage(req, 'pdf');
    case 'export-csv':
    case 'csv': return handleExportCsv(req);
    case 'workbook':
    case 'estimate-pdf': return handleEstimate(req);
    case 'backup':
    case 'export-bundle':
    case 'save-package': return handleBackup(req);
    case 'restore':
    case 'unpack':
    case 'restore-bundle': return handleRestore(req);
    case 'duplicate':
    case 'duplicate-project': return handleDuplicate(req);
    case 'history': return handleHistory(req);
    case 'revision': return handleRevision(req);
    case 'restore-revision': return handleRestoreRevision(req);
    case 'archive': return handleArchive(req, false);
    case 'unarchive': return handleArchive(req, true);
    case 'grants':
    case 'list-grants': return handleGrants(req);
    case 'issue-grant':
    case 'grant': return handleIssueGrant(req);
    case 'revoke-grant':
    case 'revoke': return handleRevokeGrant(req);
    case 'share':
    case 'sharing': return handleShare(req);
    case 'publish':
    case 'join':
    case 'sync':
    case 'fork': return handleShare(req, op);
    case 'info': {
      ensureStore();
      return { path: dbPath, status: guideExecutable() ? 'guide' : 'no-guide' };
    }
    case 'assist': return handleAssist(req);
    case 'chat': {
      ensureStore();
      const host = await getChatHost();
      const reply = await host.handle(req);
      if (!isPlainObject(reply)) fail('Invalid chat response');
      return reply;
    }
    case 'find':
    case 'detail-links':
    case 'trace-rooms':
    case 'symbols':
    case 'suggest-sheet': return handleSearch(req);
    case 'action':
    case 'apply': return handleAction(req);
    case 'validate': return handleValidate(req);
    case 'rate-template': return handleRateTemplate(req);
    case 'sample': return handleSample();
    case 'confirm': return handleConfirm(req);
    case 'shutdown':
      shutdownRequested = true;
      return { status: 'ok' };
    default: fail('Unknown operation');
  }
}

function writeLine(text) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${text}\n`, 'utf8', (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function sendReply(reply) {
  const cleaned = cleanReply(reply);
  let serialized;
  try {
    serialized = JSON.stringify(cleaned);
  } catch {
    serialized = JSON.stringify({ error: 'Unable to encode reply' });
  }
  if (typeof serialized !== 'string') serialized = JSON.stringify({ error: 'Unable to encode reply' });
  await writeLine(serialized);
}

async function processLine(lineBuffer) {
  recyclePreviousRender();
  let text = lineBuffer.toString('utf8');
  if (text.endsWith('\r')) text = text.slice(0, -1);
  if (text.length === 0) return;
  let req;
  try {
    req = JSON.parse(text);
  } catch {
    await sendReply({ error: 'Invalid JSON request' });
    return;
  }
  let reply;
  try {
    reply = await dispatch(req);
  } catch (err) {
    reply = { error: safeError(err) };
  }
  await sendReply(reply);
}

async function shutdown() {
  if (guideChild) {
    stopGuideChild(guideChild);
    guideChild = null;
  }
  if (chatHost) {
    try { await chatHost.close(); } catch { /* ignore */ }
    chatHost = null;
  }
  if (store) {
    try { store.close(); } catch { /* ignore */ }
    store = null;
  }
  // Only unlink files this helper tracked individually, then remove its own
  // scratch directories if they are empty. Never recursively delete trees.
  for (const file of tempFiles) {
    try { fs.unlinkSync(file); } catch { /* already removed */ }
  }
  tempFiles.clear();
  lastRenderFile = null;
  for (let i = tempDirs.length - 1; i >= 0; i -= 1) {
    try { fs.rmdirSync(tempDirs[i]); } catch { /* not empty or already removed */ }
  }
  tempDirs.length = 0;
}

async function runMain() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--qa')) {
    process.stderr.write('Usage: bun desktop/host.mjs [--qa]\n');
    process.exitCode = 1;
    return;
  }
  qa = args.length === 1;
  initializePaths();
  try { if (!qa) fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 }); } catch { /* openStore reports */ }

  let chunks = [];
  let pendingBytes = 0;
  let dropping = false;

  const consumeLine = async (buffer) => {
    try {
      await processLine(buffer);
    } catch {
      // stdout closed or fatal protocol write failure; stop reading further.
      process.stdin.destroy();
    }
  };

  try {
    readLoop: for await (const chunk of process.stdin) {
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1) {
          const slice = chunk.subarray(start);
          if (!dropping) {
            if (pendingBytes + slice.length > MAX_REQUEST_BYTES) {
              chunks = [];
              pendingBytes = 0;
              dropping = true;
              await sendReply({ error: 'Request exceeds 64 MiB limit' });
            } else {
              chunks.push(slice);
              pendingBytes += slice.length;
            }
          }
          break;
        }
        const slice = chunk.subarray(start, nl);
        start = nl + 1;
        if (dropping) {
          dropping = false;
          chunks = [];
          pendingBytes = 0;
          if (shutdownRequested) break readLoop;
          continue;
        }
        if (pendingBytes + slice.length > MAX_REQUEST_BYTES) {
          chunks = [];
          pendingBytes = 0;
          await sendReply({ error: 'Request exceeds 64 MiB limit' });
          continue;
        }
        chunks.push(slice);
        pendingBytes += slice.length;
        const lineBuffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        chunks = [];
        pendingBytes = 0;
        if (lineBuffer.length > 0) await consumeLine(lineBuffer);
        if (shutdownRequested) break readLoop;
      }
    }
    if (pendingBytes > 0 && !dropping && !shutdownRequested) {
      const lineBuffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      chunks = [];
      pendingBytes = 0;
      if (lineBuffer.length > 0) await consumeLine(lineBuffer);
    }
  } finally {
    if (shutdownRequested) {
      try { process.stdin.destroy(); } catch { /* ignore */ }
    }
    await shutdown();
  }
}

const isEntry = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isEntry) {
  const onSignal = () => {
    shutdown().finally(() => process.exit(0));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  runMain().catch((err) => {
    try { process.stderr.write(`${safeError(err)}\n`); } catch { /* ignore */ }
    process.exitCode = 1;
    shutdown().finally(() => process.exit(1));
  });
}
