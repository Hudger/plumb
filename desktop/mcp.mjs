import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { engine } from '../platform/engine.mjs';

const require = createRequire(import.meta.url);
const { openStore } = require('./store.cjs');

const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const DEFAULT_WASM_PATH = fileURLToPath(new URL('../target/plumb.wasm', import.meta.url));

function initialSession() {
  return {
    phase: 'uninitialized',
    version: '',
    client_name: '',
    client_version: '',
    saw_modern: false,
  };
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function toAccess(auth) {
  return {
    project_id: auth.projectId,
    grant_id: auth.grantId,
    write: auth.write,
    expires: auth.expires,
  };
}

function sanitizeErrorMessage(err) {
  const msg = err && typeof err.message === 'string' ? err.message : '';
  const allowed = [
    'Invalid or expired grant',
    'Write access required',
    'Stale revision',
    'Project is archived',
    'Project not found',
    'Idempotency key reused with different fingerprint',
    'Cross-project access denied',
    'Cross-project asset reference denied',
  ];
  for (const text of allowed) {
    if (msg.includes(text)) return text;
  }
  return 'Request rejected by store.';
}

function extractRequestId(rawLine) {
  try {
    const parsed = JSON.parse(rawLine);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { hasId: false, id: null };
    }
    if (!Object.hasOwn(parsed, 'id')) {
      return { hasId: false, id: null };
    }
    const id = parsed.id;
    if (typeof id === 'string' && id.length <= 256 && !CONTROL_CHAR_PATTERN.test(id)) {
      return { hasId: true, id };
    }
    if (typeof id === 'number' && Number.isSafeInteger(id)) {
      return { hasId: true, id };
    }
    return { hasId: true, id: null };
  } catch {
    return { hasId: false, id: null };
  }
}

function unauthorizedFrame(rawLine) {
  const req = extractRequestId(rawLine);
  if (!req.hasId) return null;
  const error = { code: -32001, message: 'Unauthorized: invalid, expired, or revoked grant' };
  if (req.id === null) {
    return JSON.stringify({ jsonrpc: '2.0', error });
  }
  return JSON.stringify({ jsonrpc: '2.0', id: req.id, error });
}

function oversizedFrame() {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32600, message: 'message exceeds max_message_bytes' },
  });
}

function validateEnvDbPath(dbPath) {
  if (typeof dbPath !== 'string' || dbPath.length === 0 || dbPath.includes('\0')) {
    throw new Error('PLUMB_DB is required.');
  }
  if (!path.isAbsolute(dbPath)) {
    throw new Error('PLUMB_DB must be an absolute path.');
  }
  let stat;
  try {
    stat = fs.lstatSync(dbPath);
  } catch {
    throw new Error('PLUMB_DB must reference an existing file.');
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('PLUMB_DB must reference a regular file.');
  }
  return dbPath;
}

function validateEnvToken(token) {
  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    token.length > 256 ||
    CONTROL_CHAR_PATTERN.test(token)
  ) {
    throw new Error('PLUMB_TOKEN is required.');
  }
  return token;
}

export function createMcpBridge({ store, token, runAgent }) {
  let session = initialSession();

  function callWasm(payload) {
    return runAgent(payload, 'agent');
  }

  function handleMessage(rawLine) {
    let auth;
    try {
      auth = store.authorize(token);
    } catch {
      const frame = unauthorizedFrame(rawLine);
      return frame ? [frame] : [];
    }

    const access = toAccess(auth);
    const step1 = callWasm({
      kind: 'message',
      message: rawLine,
      session,
      access,
    });

    if (step1.session) {
      session = step1.session;
    }
    if (step1.kind === 'done') {
      return Array.isArray(step1.outputs) ? step1.outputs : [];
    }
    if (step1.kind !== 'need_project') {
      throw new Error('Unexpected agent response.');
    }

    // Re-authorize before reading project state or checking receipts.
    try {
      auth = store.authorize(token);
    } catch {
      const frame = unauthorizedFrame(rawLine);
      return frame ? [frame] : [];
    }

    const stepAccess = toAccess(auth);
    let loaded = null;
    let replay = false;
    let hostError = '';

    try {
      if (step1.check_receipt) {
        const fingerprint = sha256Hex(step1.fingerprint_input);
        const existing = store.receipt(token, step1.request_id, fingerprint);
        if (existing !== null) {
          loaded = existing;
          replay = true;
        } else {
          loaded = store.read(auth.projectId);
        }
      } else {
        loaded = store.read(auth.projectId);
      }
    } catch (err) {
      hostError = sanitizeErrorMessage(err);
    }

    const step2 = callWasm({
      kind: 'execute',
      message: rawLine,
      session,
      access: stepAccess,
      project_id: loaded ? loaded.id : '',
      rev: loaded ? loaded.rev : 0,
      ...(loaded ? { project: loaded.project } : {}),
      replay,
      host_error: hostError,
    });

    if (step2.session) {
      session = step2.session;
    }
    if (step2.kind === 'done') {
      return Array.isArray(step2.outputs) ? step2.outputs : [];
    }
    if (step2.kind !== 'commit') {
      throw new Error('Unexpected agent response.');
    }

    let saved = null;
    let commitError = '';
    try {
      // Re-validate grant right before atomic save (store.agentSave also checks inside tx).
      store.authorize(token);
      const fingerprint = sha256Hex(step2.fingerprint_input);
      saved = store.agentSave(
        token,
        step2.expected_rev,
        step2.project,
        step2.request_id,
        fingerprint,
      );
    } catch (err) {
      commitError = sanitizeErrorMessage(err);
    }

    const step3 = callWasm({
      kind: 'finalize',
      message: rawLine,
      session,
      access: stepAccess,
      project_id: saved ? saved.id : '',
      rev: saved ? saved.rev : 0,
      ...(saved ? { project: saved.project } : {}),
      replay: saved ? saved.rev !== step2.expected_rev + 1 : false,
      host_error: commitError,
    });

    if (step3.session) {
      session = step3.session;
    }
    return Array.isArray(step3.outputs) ? step3.outputs : [];
  }

  return { handleMessage };
}

function writeLine(stream, line) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let callbackCalled = false;
    let writeOk = false;
    let drained = false;
    const cleanup = () => {
      stream.removeListener('error', onError);
      stream.removeListener('drain', onDrain);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const check = () => {
      if (callbackCalled && (writeOk || drained)) succeed();
    };
    const onError = (err) => fail(err);
    const onDrain = () => {
      drained = true;
      check();
    };
    stream.once('error', onError);
    writeOk = stream.write(`${line}\n`, 'utf8', (err) => {
      if (err) {
        fail(err);
        return;
      }
      callbackCalled = true;
      check();
    });
    if (settled) return;
    if (!writeOk) {
      stream.once('drain', onDrain);
    } else {
      check();
    }
  });
}

async function runStdioServer() {
  if (process.argv.length > 2) {
    process.stderr.write('plumb-mcp accepts no command-line arguments.\n');
    process.exitCode = 1;
    return;
  }

  let dbPath;
  let token;
  try {
    dbPath = validateEnvDbPath(process.env.PLUMB_DB);
    token = validateEnvToken(process.env.PLUMB_TOKEN);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  let store;
  let runAgent;
  try {
    const wasmBytes = fs.readFileSync(DEFAULT_WASM_PATH);
    runAgent = engine(wasmBytes);
    store = openStore(dbPath);
    store.authorize(token);
  } catch {
    if (store) {
      try { store.close(); } catch { /* ignore */ }
    }
    process.stderr.write('Unable to start Plumb MCP server: check PLUMB_DB, PLUMB_TOKEN, and build.\n');
    process.exitCode = 1;
    return;
  }

  const bridge = createMcpBridge({ store, token, runAgent });
  let closed = false;
  const shutdown = () => {
    if (closed) return;
    closed = true;
    try { store.close(); } catch { /* ignore */ }
  };

  function terminate() {
    process.stdin.destroy();
    shutdown();
  }
  process.once('SIGINT', terminate);
  process.once('SIGTERM', terminate);

  let queue = Promise.resolve();
  let chunks = [];
  let pendingBytes = 0;
  let droppingOversized = false;

  const enqueueLine = (line) => {
    queue = queue.then(async () => {
      if (closed) return;
      let outputs;
      try {
        outputs = bridge.handleMessage(line);
      } catch {
        outputs = [
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: 'Internal error' },
          }),
        ];
      }
      for (const out of outputs) {
        await writeLine(process.stdout, out);
      }
    }).catch(() => {
      shutdown();
      process.exitCode = 1;
    });
  };

  const enqueueOversized = () => {
    queue = queue.then(async () => {
      if (closed) return;
      await writeLine(process.stdout, oversizedFrame());
    }).catch(() => {
      shutdown();
      process.exitCode = 1;
    });
  };

  process.stdin.on('data', (buf) => {
    let start = 0;
    while (start < buf.length) {
      const nl = buf.indexOf(0x0a, start);
      if (nl === -1) {
        const slice = buf.subarray(start);
        if (!droppingOversized) {
          pendingBytes += slice.length;
          if (pendingBytes > MAX_MESSAGE_BYTES) {
            chunks = [];
            pendingBytes = 0;
            droppingOversized = true;
          } else {
            chunks.push(slice);
          }
        }
        break;
      }

      const slice = buf.subarray(start, nl);
      start = nl + 1;
      if (droppingOversized) {
        droppingOversized = false;
        enqueueOversized();
        continue;
      }
      pendingBytes += slice.length;
      if (pendingBytes > MAX_MESSAGE_BYTES) {
        chunks = [];
        pendingBytes = 0;
        enqueueOversized();
        continue;
      }
      chunks.push(slice);
      let lineBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, pendingBytes);
      chunks = [];
      pendingBytes = 0;
      if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
      }
      if (lineBuf.length === 0) {
        continue;
      }
      enqueueLine(lineBuf.toString('utf8'));
    }
  });

  process.stdin.on('end', () => {
    if (droppingOversized) {
      droppingOversized = false;
      enqueueOversized();
    } else if (pendingBytes > 0) {
      let lineBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, pendingBytes);
      chunks = [];
      pendingBytes = 0;
      if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
      }
      if (lineBuf.length > 0) {
        enqueueLine(lineBuf.toString('utf8'));
      }
    }
    queue.finally(shutdown);
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runStdioServer();
}
