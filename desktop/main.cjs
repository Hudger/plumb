'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain, protocol, session } = require('electron');
const { openStore } = require('./store.cjs');
const { createShare } = require('./share.cjs');

const APP_SCHEME = 'plumb';
const APP_HOST = 'app';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
const APP_START_URL = `${APP_ORIGIN}/index.html`;
const APP_PARTITION = 'persist:plumb-app';

const TARGET_DIR = path.resolve(__dirname, '..', 'target');
const ENGINE_MODULE_PATH = path.resolve(__dirname, '..', 'platform', 'engine.mjs');
const WASM_PATH = path.join(TARGET_DIR, 'plumb.wasm');
const PRELOAD_PATH = path.join(__dirname, 'preload.cjs');
const DB_FILENAME = 'plumb.sqlite';

const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
const MAX_STATIC_BYTES = 64 * 1024 * 1024;
const MAX_WASM_BYTES = 64 * 1024 * 1024;
const MAX_GUIDE_TEXT_BYTES = 2000;
const MAX_GUIDE_OUTPUT_BYTES = 32 * 1024;
const MAX_GUIDE_STDERR_BYTES = 8 * 1024;
const CLASSIFY_TIMEOUT_MS = 20_000;
const REVIEW_TIMEOUT_MS = 35_000;
const KILL_GRACE_MS = 1500;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const STATIC_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_:-]{1,64}$/;

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob:",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const ALLOWED_MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
  ['.ico', 'image/x-icon'],
]);

const DENIED_FILENAMES = new Set(['package.json', 'package-lock.json']);

const GUIDE_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'SYSTEMROOT',
  'COMSPEC',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'TYPESAFE_API_KEY',
  'TINKER_URL',
  'TINKER_MODEL',
  'TINKER_PROTOCOL',
  'TINKER_HEADERS',
  'TINKER_MAX_TOKENS',
  'TINKER_API_KEY',
  'TINKER_ALLOW_HTTP',
];

const NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: false,
      corsEnabled: false,
      bypassCSP: false,
      allowServiceWorkers: false,
    },
  },
]);

app.enableSandbox();

let store = null;
let dbPath = '';
let mainWindow = null;
let appSession = null;
let engineRunner = null;
let enginePromise = null;
let assistSeq = 0;
let activeAssist = null;
let ipcRegistered = false;
let sharingBusy = false;
let navigationGeneration = 0;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function buildSecurityHeaders(contentType, extra = {}) {
  return {
    'Content-Type': contentType,
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy':
      'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), midi=(), payment=(), display-capture=(), clipboard-read=(), clipboard-write=()',
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function toSafeError(err) {
  const raw = err && typeof err.message === 'string' ? err.message : '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 256);
  return new Error(cleaned || 'Operation failed');
}

function isAllowedAppOrigin(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  return (
    parsed.protocol === `${APP_SCHEME}:` &&
    parsed.hostname === APP_HOST &&
    parsed.port === '' &&
    parsed.username === '' &&
    parsed.password === ''
  );
}

function isAllowedNavigationUrl(rawUrl) {
  if (!isAllowedAppOrigin(rawUrl)) {
    return false;
  }
  const parsed = new URL(rawUrl);
  return parsed.pathname === '/' || parsed.pathname === '/index.html';
}

function isAllowedRequestUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return false;
  }
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) {
    return true;
  }
  return isAllowedAppOrigin(rawUrl);
}

function resolveStaticFilename(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { status: 400, error: 'Bad request' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { status: 400, error: 'Bad request' };
  }
  if (
    parsed.protocol !== `${APP_SCHEME}:` ||
    parsed.hostname !== APP_HOST ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return { status: 403, error: 'Forbidden' };
  }
  const rawPath = parsed.pathname;
  if (/%2f|%5c|%00/i.test(rawPath)) {
    return { status: 400, error: 'Bad request' };
  }
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return { status: 400, error: 'Bad request' };
  }
  const candidate = decodedPath === '/' ? 'index.html' : decodedPath.startsWith('/') ? decodedPath.slice(1) : decodedPath;
  if (
    candidate.length === 0 ||
    candidate.includes('..') ||
    candidate.includes('/') ||
    candidate.includes('\\') ||
    !STATIC_NAME_PATTERN.test(candidate)
  ) {
    return { status: 403, error: 'Forbidden' };
  }
  if (DENIED_FILENAMES.has(candidate)) {
    return { status: 403, error: 'Forbidden' };
  }
  const ext = path.extname(candidate);
  const mime = ALLOWED_MIME_TYPES.get(ext);
  if (!mime) {
    return { status: 403, error: 'Forbidden' };
  }
  return { status: 200, filename: candidate, mime };
}

function readRegularFileBounded(dirPath, filename, maxBytes) {
  const resolvedDir = path.resolve(dirPath);
  const filePath = path.join(resolvedDir, filename);
  if (path.dirname(filePath) !== resolvedDir || path.basename(filePath) !== filename) {
    return { status: 403, error: 'Forbidden' };
  }
  let realDir;
  try {
    realDir = fs.realpathSync(resolvedDir);
  } catch {
    return { status: 404, error: 'Not found' };
  }
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: 404, error: 'Not found' };
    }
    return { status: 500, error: 'Unavailable' };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { status: 403, error: 'Forbidden' };
  }
  let realFile;
  try {
    realFile = fs.realpathSync(filePath);
  } catch {
    return { status: 404, error: 'Not found' };
  }
  if (path.dirname(realFile) !== realDir || path.basename(realFile) !== filename) {
    return { status: 403, error: 'Forbidden' };
  }
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      return { status: 403, error: 'Forbidden' };
    }
    if (fstat.size > maxBytes) {
      return { status: 413, error: 'Payload too large' };
    }
    return { status: 200, bytes: fs.readFileSync(fd) };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { status: 404, error: 'Not found' };
    }
    if (err && err.code === 'ELOOP') {
      return { status: 403, error: 'Forbidden' };
    }
    return { status: 500, error: 'Unavailable' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on read-only handle.
      }
    }
  }
}

function handleAppProtocol(request) {
  const method = (request.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method not allowed', {
      status: 405,
      headers: buildSecurityHeaders('text/plain; charset=utf-8', { Allow: 'GET, HEAD' }),
    });
  }
  const resolved = resolveStaticFilename(request.url);
  if (resolved.status !== 200) {
    return new Response(resolved.error, {
      status: resolved.status,
      headers: buildSecurityHeaders('text/plain; charset=utf-8'),
    });
  }
  const file = readRegularFileBounded(TARGET_DIR, resolved.filename, MAX_STATIC_BYTES);
  if (file.status !== 200) {
    return new Response(file.error, {
      status: file.status,
      headers: buildSecurityHeaders('text/plain; charset=utf-8'),
    });
  }
  return new Response(method === 'HEAD' ? null : file.bytes, {
    status: 200,
    headers: buildSecurityHeaders(resolved.mime),
  });
}

async function loadEngine() {
  if (engineRunner !== null) {
    return engineRunner;
  }
  if (enginePromise === null) {
    enginePromise = (async () => {
      const wasmFile = readRegularFileBounded(TARGET_DIR, path.basename(WASM_PATH), MAX_WASM_BYTES);
      if (wasmFile.status !== 200) {
        throw new Error('Document engine is unavailable');
      }
      const mod = await import(pathToFileURL(ENGINE_MODULE_PATH).href);
      if (!mod || typeof mod.engine !== 'function') {
        throw new Error('Document engine is invalid');
      }
      engineRunner = mod.engine(wasmFile.bytes);
      return engineRunner;
    })().catch((err) => {
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

function precheckProject(project, expectedId) {
  if (!isPlainObject(project)) {
    throw new Error('Project must be an object');
  }
  if (Object.hasOwn(project, 'id') && project.id !== undefined) {
    if (typeof project.id !== 'string' || (expectedId !== undefined && project.id !== expectedId)) {
      throw new Error('Cross-project access denied');
    }
  }
  let serialized;
  try {
    serialized = JSON.stringify(project);
  } catch {
    throw new Error('Project must be JSON-serializable');
  }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_PROJECT_BYTES) {
    throw new Error('Project exceeds size limit');
  }
}

async function validateWithEngine(project, expectedId) {
  precheckProject(project, expectedId);
  const run = await loadEngine();
  const output = run({ project, action: { op: 'validate' } });
  if (!isPlainObject(output)) {
    throw new Error('Document validation failed');
  }
  if (typeof output.error === 'string' && output.error.length > 0) {
    throw new Error(output.error);
  }
  if (output.error !== undefined && output.error !== '' && output.error !== null) {
    throw new Error('Document validation failed');
  }
  if (!isPlainObject(output.project)) {
    throw new Error('Document validation failed');
  }
  return output.project;
}

function resolveGuideExecutable() {
  const raw = process.env.PLUMB_GUIDE;
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0') || !path.isAbsolute(raw)) {
    return null;
  }
  let stat;
  try {
    stat = fs.lstatSync(raw);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(raw, fs.constants.X_OK);
    } catch {
      return null;
    }
  }
  return raw;
}

function buildGuideEnv(task) {
  const env = Object.create(null);
  for (const name of GUIDE_ENV_ALLOWLIST) {
    if (task !== 'classify' && name === 'TYPESAFE_API_KEY') continue;
    if (task !== 'review' && name.startsWith('TINKER_')) continue;
    const value = process.env[name];
    if (typeof value === 'string') {
      env[name] = value;
    }
  }
  return env;
}

function guideFailed(code) {
  return { ok: false, kind: '', review: '', error: code };
}

function checkGuideInput(task, text) {
  if (task !== 'classify' && task !== 'review') {
    return 'unknown_task';
  }
  if (typeof text !== 'string') {
    return 'text_required';
  }
  if (text.trim().length === 0) {
    return 'text_required';
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_GUIDE_TEXT_BYTES) {
    return 'text_too_long';
  }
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
  if (rawStdout.length === 0) {
    return guideFailed(exitCode === 0 ? 'guide_empty_reply' : 'guide_failed');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawStdout.toString('utf8'));
  } catch {
    return guideFailed('guide_invalid_reply');
  }
  if (!isPlainObject(parsed)) {
    return guideFailed('guide_invalid_reply');
  }
  if (parsed.ok === true) {
    const kind =
      typeof parsed.kind === 'string' && parsed.kind.length <= 64 && !CONTROL_CHAR_PATTERN.test(parsed.kind)
        ? parsed.kind
        : '';
    const review = typeof parsed.review === 'string' && parsed.review.length <= 2048 ? parsed.review : '';
    return { ok: true, kind, review, error: '' };
  }
  const error =
    typeof parsed.error === 'string' && ERROR_CODE_PATTERN.test(parsed.error)
      ? parsed.error
      : 'guide_error';
  return guideFailed(error);
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.killed) {
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
    }
  }, KILL_GRACE_MS);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
}

function cancelActiveAssist() {
  if (activeAssist !== null) {
    const prev = activeAssist;
    activeAssist = null;
    prev.cancel();
  }
}

function spawnGuide(guidePath, task, payload, state) {
  const timeoutMs = task === 'classify' ? CLASSIFY_TIMEOUT_MS : REVIEW_TIMEOUT_MS;
  return new Promise((resolve) => {
    if (state.cancelled) {
      resolve(guideFailed('cancelled'));
      return;
    }
    let settled = false;
    let outLen = 0;
    let errLen = 0;
    const chunks = [];
    let child;
    let timeoutTimer = null;

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      state.child = null;
      resolve(result);
    };

    try {
      child = spawn(guidePath, [], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildGuideEnv(task),
      });
    } catch {
      finish(guideFailed('guide_unavailable'));
      return;
    }

    state.child = child;
    if (state.cancelled) {
      stopChild(child);
      finish(guideFailed('cancelled'));
      return;
    }

    timeoutTimer = setTimeout(() => {
      stopChild(child);
      finish(guideFailed('timeout'));
    }, timeoutMs);
    if (typeof timeoutTimer.unref === 'function') {
      timeoutTimer.unref();
    }

    child.stdout.on('data', (chunk) => {
      outLen += chunk.length;
      if (outLen > MAX_GUIDE_OUTPUT_BYTES) {
        stopChild(child);
        finish(guideFailed('output_too_large'));
        return;
      }
      chunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      errLen += chunk.length;
      // Discard stderr without logging so provider details or secrets are never exposed.
      if (errLen > MAX_GUIDE_STDERR_BYTES) {
        child.stderr.resume();
      }
    });

    child.stdin.on('error', () => {
      // Child may exit before consuming stdin; close handler reports outcome.
    });

    child.on('error', () => {
      finish(guideFailed('guide_unavailable'));
    });

    child.on('close', (code) => {
      if (state.cancelled) {
        finish(guideFailed('cancelled'));
        return;
      }
      finish(normalizeGuideOutput(Buffer.concat(chunks), code));
    });

    try {
      child.stdin.end(payload, 'utf8');
    } catch {
      stopChild(child);
      finish(guideFailed('guide_unavailable'));
    }
  });
}

function runAssist(task, text) {
  const inputError = checkGuideInput(task, text);
  if (inputError) {
    return Promise.resolve(guideFailed(inputError));
  }
  const guidePath = resolveGuideExecutable();
  if (!guidePath) {
    return Promise.resolve(guideFailed('guide_unavailable'));
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    return Promise.resolve(guideFailed('cancelled'));
  }

  const key = crypto.createHash('sha256').update(`${task}\0${text.trim()}`, 'utf8').digest('hex');
  if (activeAssist !== null && activeAssist.key === key) {
    return activeAssist.promise;
  }

  cancelActiveAssist();
  const seq = (assistSeq += 1);
  const state = {
    seq,
    key,
    cancelled: false,
    child: null,
    cancel() {
      this.cancelled = true;
      stopChild(this.child);
    },
    promise: null,
  };

  const payload = JSON.stringify({ task, text });
  const payloadBytes = Buffer.byteLength(payload, 'utf8');
  const message =
    task === 'classify'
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

  state.promise = (async () => {
    try {
      const confirmation = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        title: 'Confirm External Assistant Request',
        message,
        detail,
        buttons: ['Cancel', 'Send'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (state.cancelled || seq !== assistSeq || !mainWindow || mainWindow.isDestroyed()) {
        return guideFailed('cancelled');
      }
      if (confirmation.response !== 1) {
        return guideFailed('cancelled');
      }
      const result = await spawnGuide(guidePath, task, payload, state);
      if (state.cancelled || seq !== assistSeq) {
        return guideFailed('cancelled');
      }
      return result;
    } catch {
      return guideFailed('guide_error');
    } finally {
      if (activeAssist !== null && activeAssist.seq === seq) {
        activeAssist = null;
      }
    }
  })();

  activeAssist = state;
  return state.promise;
}

function assertTrustedSender(event) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error('Unauthorized caller');
  }
  if (event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized caller');
  }
  if (!event.senderFrame || event.senderFrame !== mainWindow.webContents.mainFrame) {
    throw new Error('Unauthorized caller');
  }
  if (!isAllowedAppOrigin(event.senderFrame.url)) {
    throw new Error('Unauthorized caller');
  }
}

function registerIpcHandler(channel, fn, includeEvent = false) {
  ipcMain.handle(channel, async (event, ...args) => {
    assertTrustedSender(event);
    try {
      return await (includeEvent ? fn(event, ...args) : fn(...args));
    } catch (err) {
      throw toSafeError(err);
    }
  });
}

async function handleSharing(event, op, id, rev) {
  if (!['info', 'publish', 'join', 'sync', 'fork'].includes(op)) {
    throw new Error('Invalid sharing operation');
  }
  if (sharingBusy) throw new Error('A sharing operation is already in progress');
  sharingBusy = true;
  const win = mainWindow;
  const ses = appSession;
  const currentStore = store;
  const generation = navigationGeneration;
  const guard = () => {
    assertTrustedSender(event);
    if (mainWindow !== win || appSession !== ses || !win || win.isDestroyed() ||
        win.webContents.session !== ses || store !== currentStore || !currentStore ||
        navigationGeneration !== generation) {
      throw new Error('Sharing operation cancelled');
    }
  };
  const checkRevision = () => {
    guard();
    if ((op === 'publish' || op === 'sync') && currentStore.read(id).rev !== rev) {
      throw new Error('Stale revision');
    }
  };
  try {
    guard();
    const run = await loadEngine();
    guard();
    const guardedStore = {
      read: (...args) => { guard(); return currentStore.read(...args); },
      publishAtRevision: (...args) => { guard(); return currentStore.publishAtRevision(...args); },
      asset: (...args) => { guard(); return currentStore.asset(...args); },
      create: (...args) => { guard(); return currentStore.create(...args); },
      save: (...args) => { checkRevision(); return currentStore.save(...args); },
    };
    const sharing = createShare({
      store: guardedStore,
      userData: app.getPath('userData'),
      validate: async (project) => {
        const validated = await validateWithEngine(project);
        checkRevision();
        return validated;
      },
      decide: (local, remote) => {
        checkRevision();
        return run({ action: { op: 'sync-choice', id: Number(local), sheet: Number(remote) } }).body;
      },
    });
    if (op === 'info') {
      const result = await sharing.info(id);
      guard();
      return result;
    }
    let directory;
    if (op === 'publish' || op === 'join') {
      const selection = await dialog.showOpenDialog(win, {
        title: op === 'publish' ? 'Choose a folder to publish this job' : 'Choose a shared job folder',
        properties: op === 'publish' ? ['openDirectory', 'createDirectory'] : ['openDirectory'],
      });
      guard();
      if (selection.canceled || selection.filePaths.length !== 1) return null;
      directory = selection.filePaths[0];
    }
    if (op === 'publish' || op === 'sync') {
      checkRevision();
      if (op === 'sync') {
        const info = await sharing.info(id);
        checkRevision();
        if (!info) throw new Error('Project is not shared');
        directory = info.directory;
      }
      const confirmation = await dialog.showMessageBox(win, {
        type: 'warning',
        title: op === 'publish' ? 'Publish full job?' : 'Sync full job?',
        message: op === 'publish' ? 'Publish the full job to this folder?' : 'Sync the full job with this folder?',
        detail: `Folder: ${directory}\n\nThe full job, including drawings and project details, may be shared with anyone who can access this folder. Only use a trusted, coherent folder that supports hard links.`,
        buttons: ['Cancel', op === 'publish' ? 'Publish' : 'Sync'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      guard();
      if (confirmation.response !== 1) return null;
      checkRevision();
    }
    let result;
    if (op === 'publish') result = await sharing.publish(id, rev, directory);
    else if (op === 'join') result = await sharing.join(directory);
    else if (op === 'sync') result = await sharing.sync(id, rev);
    else result = await sharing.fork(id);
    guard();
    return result;
  } finally {
    sharingBusy = false;
  }
}

function registerIpcHandlers() {
  if (ipcRegistered) {
    return;
  }
  ipcRegistered = true;

  registerIpcHandler('plumb:list', () => store.list());
  registerIpcHandler('plumb:pdf', () => mainWindow.webContents.printToPDF({
    printBackground: true, preferCSSPageSize: true, landscape: true,
  }));
  registerIpcHandler('plumb:create', async (project, assets) => {
    const validated = await validateWithEngine(project);
    return store.create(validated, assets === undefined ? {} : assets);
  });
  registerIpcHandler('plumb:read', (id) => store.read(id));
  registerIpcHandler('plumb:asset', (id, key) => store.asset(id, key));
  registerIpcHandler('plumb:save', async (id, rev, project, assets) => {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('Invalid project id');
    }
    const validated = await validateWithEngine(project, id);
    return store.save(id, rev, validated, assets === undefined ? {} : assets, 'desktop');
  });
  registerIpcHandler('plumb:archive', (id, rev, archived) => store.archive(id, rev, archived));
  registerIpcHandler('plumb:history', (id) => store.history(id));
  registerIpcHandler('plumb:revision', (id, rev) => store.revision(id, rev));
  registerIpcHandler('plumb:issue', (id, write, ttlMinutes) => store.issue(id, write, ttlMinutes));
  registerIpcHandler('plumb:grants', (id) => store.grants(id));
  registerIpcHandler('plumb:revoke', (id, grantId) => store.revoke(id, grantId));
  registerIpcHandler('plumb:info', () => ({
    path: dbPath,
    guide: resolveGuideExecutable() !== null,
  }));
  registerIpcHandler('plumb:assist', (task, text) => runAssist(task, text));
  registerIpcHandler('plumb:sharing', handleSharing, true);
}

function configureSession(ses) {
  ses.protocol.handle(APP_SCHEME, handleAppProtocol);
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  if (typeof ses.setDevicePermissionHandler === 'function') {
    ses.setDevicePermissionHandler(() => false);
  }
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAllowedRequestUrl(details.url) });
  });
  ses.webRequest.onHeadersReceived((details, callback) => {
    if (!isAllowedAppOrigin(details.url)) {
      callback({ cancel: !details.url.startsWith('data:') && !details.url.startsWith('blob:') });
      return;
    }
    const existing = details.responseHeaders || {};
    const contentType =
      existing['content-type'] || existing['Content-Type'] || ['application/octet-stream'];
    const headers = {};
    for (const [k, v] of Object.entries(existing)) {
      const lower = k.toLowerCase();
      if (
        lower === 'content-security-policy' ||
        lower === 'x-content-type-options' ||
        lower === 'referrer-policy' ||
        lower === 'cross-origin-resource-policy' ||
        lower === 'cross-origin-opener-policy' ||
        lower === 'permissions-policy'
      ) {
        continue;
      }
      headers[k] = v;
    }
    headers['Content-Type'] = Array.isArray(contentType) ? contentType : [contentType];
    headers['Content-Security-Policy'] = [CONTENT_SECURITY_POLICY];
    headers['X-Content-Type-Options'] = ['nosniff'];
    headers['Referrer-Policy'] = ['no-referrer'];
    headers['Cross-Origin-Resource-Policy'] = ['same-origin'];
    headers['Cross-Origin-Opener-Policy'] = ['same-origin'];
    headers['Permissions-Policy'] = [
      'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), midi=(), payment=(), display-capture=(), clipboard-read=(), clipboard-write=()',
    ];
    callback({ responseHeaders: headers });
  });
}

function lockDownWebContents(contents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigationUrl(url)) {
      event.preventDefault();
    }
  });
  contents.on('will-frame-navigate', (event) => {
    if (!isAllowedNavigationUrl(event.url)) {
      event.preventDefault();
    }
  });
  contents.on('will-redirect', (event, url) => {
    if (!isAllowedNavigationUrl(url)) {
      event.preventDefault();
    }
  });
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1500,
    height: 980,
    minWidth: 950,
    minHeight: 640,
    autoHideMenuBar: true,
    title: 'Plumb',
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      enableBlinkFeatures: '',
      disableBlinkFeatures: 'Auxclick',
      spellcheck: false,
      safeDialogs: true,
      devTools: !app.isPackaged,
      session: appSession,
    },
  });

  mainWindow = win;
  win.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
    if (isMainFrame) navigationGeneration += 1;
  });
  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) {
      win.show();
    }
  });
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      cancelActiveAssist();
    }
  });

  win.loadURL(APP_START_URL);
}

app.on('web-contents-created', (_event, contents) => {
  lockDownWebContents(contents);
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    dbPath = path.join(app.getPath('userData'), DB_FILENAME);
    store = openStore(dbPath);
    appSession = session.fromPartition(APP_PARTITION);
    configureSession(appSession);
    registerIpcHandlers();
    loadEngine().catch(() => {
      // create/save fail closed until target/plumb.wasm is available.
    });
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', () => {
    cancelActiveAssist();
    if (store !== null) {
      store.close();
      store = null;
    }
  });
}
