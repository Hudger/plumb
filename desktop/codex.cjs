'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_WIRE = 1024 * 1024;
const MAX_INPUT = 100000;
const TIMEOUT = 120000;
const MAX_REASONING_IMAGE_TIMEOUT = 10 * 60 * 1000;
const PLANS = new Set(['free', 'go', 'plus', 'pro', 'prolite', 'promax', 'team', 'self_serve_business_prolite', 'self_serve_business_usage_based', 'business', 'ent26', 'hc_consumption', 'law', 'finserv', 'enterprise_cbp_automation', 'enterprise_cbp_usage_based', 'enterprise', 'edu', 'edu_plus', 'edu_pro', 'sci', 'sci_plus', 'unknown']);

function executablePath(executable) {
  if (executable !== undefined) {
    if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw new TypeError('Codex executable must be an absolute path');
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) throw new Error('Use the native Codex executable on Windows');
    return executable;
  }
  if (process.platform === 'win32') {
    const triples = { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc' };
    const triple = triples[process.arch];
    if (triple) {
      try {
        const pkg = require.resolve(`@openai/codex-win32-${process.arch}/package.json`);
        const binary = path.join(path.dirname(pkg), 'vendor', triple, 'bin', 'codex.exe');
        if (fs.existsSync(binary)) return binary;
      } catch { /* A native executable may also be on PATH. */ }
    }
    return 'codex.exe';
  }
  return 'codex';
}

function accountStatus(result) {
  const account = result && result.account;
  if (!account || account.type !== 'chatgpt') return { connected: false, plan: '' };
  return { connected: true, plan: PLANS.has(account.planType) ? account.planType : 'unknown' };
}

function authUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid Codex login URL');
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid Codex login URL'); }
  if (url.protocol !== 'https:' || url.hostname !== 'auth.openai.com' || url.port || url.username || url.password || url.pathname !== '/oauth/authorize' || url.hash) {
    throw new Error('Invalid Codex login URL');
  }
  return value;
}

function aborted() { const e = new Error('Codex request cancelled'); e.name = 'AbortError'; return e; }

async function session(executable, signal, fn, timeout = TIMEOUT) {
  if (signal?.aborted) throw aborted();
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'plumb-codex-'));
  let child;
  let timer;
  let abortHandler;
  let closed;
  let failure;
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  let rejectFailure;
  const failed = new Promise((_, reject) => { rejectFailure = reject; });
  failed.catch(() => {});
  const fail = (error) => {
    if (failure) return;
    failure = error;
    rejectFailure(error);
    for (const p of pending.values()) p.reject(error);
    pending.clear();
    for (const listener of listeners) listener(null, error);
  };
  try {
    if (signal?.aborted) throw aborted();
    const env = {};
    for (const key of ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'CODEX_HOME']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    child = spawn(executable, [
      'app-server', '--stdio', '--disable', 'hooks', '--disable', 'plugins',
      '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'shell_snapshot',
      '--disable', 'apps', '--disable', 'browser_use', '--disable', 'computer_use',
      '--enable', 'mcp_lazy_stdio_startup', '--config', 'model_provider="openai"',
      '--config', 'chatgpt_base_url="https://chatgpt.com/backend-api/"',
      '--config', 'analytics.enabled=false',
    ], { cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    closed = new Promise((resolve) => child.once('close', resolve));
    child.once('error', () => fail(new Error('Could not start Codex app-server')));
    child.once('close', () => fail(new Error('Codex app-server exited')));
    child.stderr.resume();
    child.stdin.on('error', () => fail(new Error('Codex app-server input failed')));
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_WIRE) return fail(new Error('Codex response too large'));
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { fail(new Error('Invalid Codex response')); return; }
        if (msg && typeof msg.method === 'string' && Object.hasOwn(msg, 'id')) {
          child.stdin.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: 'Not permitted' } }) + '\n');
          fail(new Error('Unexpected Codex server request'));
        } else if (msg && typeof msg.method === 'string') {
          for (const listener of listeners) {
            try { listener(msg); } catch (error) { fail(error); }
          }
        } else if (msg && pending.has(msg.id)) {
          const p = pending.get(msg.id); pending.delete(msg.id);
          if (msg.error || !Object.hasOwn(msg, 'result')) p.reject(new Error('Codex request failed'));
          else p.resolve(msg.result);
        }
      }
    });
    abortHandler = () => fail(aborted());
    signal?.addEventListener('abort', abortHandler, { once: true });
    if (signal?.aborted) abortHandler();
    timer = setTimeout(() => fail(Object.assign(new Error('Codex request timed out'), {code:'CODEX_TIMEOUT'})), timeout);
    const request = (method, params) => new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      const requestId = ++id;
      pending.set(requestId, { resolve, reject });
      child.stdin.write(JSON.stringify({ method, id: requestId, params }) + '\n');
    });
    const notify = (method, params) => {
      if (failure) throw failure;
      child.stdin.write(JSON.stringify({ method, params }) + '\n');
    };
    const waitFor = (predicate) => {
      let listener;
      const promise = new Promise((resolve, reject) => {
        listener = (message, error) => {
          if (error) { listeners.delete(listener); reject(error); return; }
          try { if (predicate(message)) { listeners.delete(listener); resolve(message); } }
          catch (e) { listeners.delete(listener); reject(e); }
        };
        listeners.add(listener);
        if (failure) listener(null, failure);
      });
      promise.catch(() => {});
      return { promise, cancel: () => listeners.delete(listener) };
    };
    const observe = (callback) => {
      const listener = (message, error) => { if (!error) callback(message); };
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    await request('initialize', { clientInfo: { name: 'plumb', version: '1.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
    notify('initialized', {});
    return await Promise.race([fn({ request, waitFor, observe, cwd }), failed]);
  } finally {
    clearTimeout(timer);
    if (abortHandler) signal?.removeEventListener('abort', abortHandler);
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      const escalation = setTimeout(() => child.kill('SIGKILL'), 1500);
      try { await closed; } finally { clearTimeout(escalation); }
    } else if (closed) await closed;
    await fs.promises.rmdir(cwd);
  }
}

function createCodex({ executable, openExternal } = {}) {
  const binary = executablePath(executable);
  return {
    async status() {
      return session(binary, undefined, async ({ request }) => accountStatus(await request('account/read', { refreshToken: false })));
    },
    async login({ signal } = {}) {
      return session(binary, signal, async ({ request, waitFor, observe }) => {
        const current = await request('account/read', { refreshToken: false });
        if (current?.account) {
          if (current.account.type !== 'chatgpt') throw new Error('A non-ChatGPT Codex account is already signed in');
          return accountStatus(current);
        }
        if (typeof openExternal !== 'function') throw new Error('Browser opening is unavailable');
        const events = [];
        const completion = observe((m) => {
          if (m.method === 'account/login/completed') {
            if (events.length >= 32) throw new Error('Invalid Codex login response');
            events.push(m.params);
          }
        });
        try {
          const result = await request('account/login/start', { type: 'chatgpt' });
          if (result?.type !== 'chatgpt' || typeof result.loginId !== 'string') throw new Error('Invalid Codex login response');
          const url = authUrl(result.authUrl);
          if (signal?.aborted) throw aborted();
          const done = waitFor((m) => m.method === 'account/login/completed' && m.params?.loginId === result.loginId);
          try {
            await openExternal(url);
            const prior = events.find((event) => event?.loginId === result.loginId);
            const outcome = prior || (await done.promise).params;
            if (!outcome.success) throw new Error('Codex login failed');
          } finally { done.cancel(); }
          if (signal?.aborted) throw aborted();
          const status = accountStatus(await request('account/read', { refreshToken: false }));
          if (!status.connected) throw new Error('Codex login did not complete');
          return status;
        } finally { completion(); }
      });
    },
    async models() {
      return session(binary, undefined, async ({ request }) => {
        if (!accountStatus(await request('account/read', { refreshToken: false })).connected) throw new Error('Connect a ChatGPT account first');
        const models = []; let cursor = null; const seen = new Set();
        do {
          const page = await request('model/list', { cursor, limit: 100, includeHidden: false, modelProvider: 'openai' });
          if (!Array.isArray(page?.data) || page.data.length > 100 || (page.nextCursor !== null && typeof page.nextCursor !== 'string')) throw new Error('Invalid Codex model list');
          for (const model of page.data) {
            if (typeof model?.model !== 'string' || typeof model.displayName !== 'string' || !model.model || model.model.length > 200 || model.displayName.length > 200) throw new Error('Invalid Codex model list');
            const entry = { id: model.model, name: model.displayName };
            if (Array.isArray(model.supportedReasoningEfforts)) {
              entry.efforts = model.supportedReasoningEfforts.map(o => o.reasoningEffort).filter(v => typeof v === 'string');
            }
            models.push(entry);
          }
          cursor = page.nextCursor;
          if (cursor && (seen.has(cursor) || seen.size >= 20)) throw new Error('Invalid Codex model pagination');
          if (cursor) seen.add(cursor);
        } while (cursor);
        return models;
      });
    },
    async send({ model, messages, context, signal, onDelta, effort, image } = {}) {
      if (image !== undefined) require('./transport.cjs').validateImage(image);
      if (effort !== undefined && !/^[a-z]{1,12}$/.test(effort)) throw new TypeError('Invalid reasoning level');
      if (typeof model !== 'string' || !model || model.length > 200 || !Array.isArray(messages) || messages.length < 1 || messages.length > 12 || typeof context !== 'string' || (onDelta !== undefined && typeof onDelta !== 'function')) throw new TypeError('Invalid Codex input');
      if (messages.some((m) => !m || !['user', 'assistant'].includes(m.role) || typeof m.text !== 'string') || context.length + messages.reduce((n, m) => n + m.text.length, 0) > MAX_INPUT) throw new TypeError('Invalid Codex input');
      return session(binary, signal, async ({ request, waitFor, observe, cwd }) => {
        if (!accountStatus(await request('account/read', { refreshToken: false })).connected) throw new Error('Connect a ChatGPT account first');
        const thread = await request('thread/start', { model, modelProvider: 'openai', allowProviderModelFallback: false, cwd, runtimeWorkspaceRoots: [], approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true, isolatedDynamicTools: true, dynamicTools: [], environments: [], baseInstructions: '', developerInstructions: '' });
        if (thread?.isolatedDynamicTools !== true || thread?.thread?.ephemeral !== true || typeof thread?.thread?.id !== 'string' || thread.model !== model || thread.modelProvider !== 'openai' || thread.approvalPolicy !== 'never' || thread.cwd !== cwd || thread.sandbox?.type !== 'readOnly' || thread.sandbox.networkAccess !== false || !Array.isArray(thread.runtimeWorkspaceRoots) || thread.runtimeWorkspaceRoots.length !== 0 || !Array.isArray(thread.instructionSources) || thread.instructionSources.length !== 0) throw new Error('Codex could not guarantee an isolated thread');
        const threadId = thread.thread.id;
        let text = ''; let usage = null; let turnId; const events = [];
        const watcher = observe((m) => {
          if (m.params?.threadId === threadId) {
            if ((m.method === 'item/started' || m.method === 'item/completed') && !['userMessage', 'agentMessage', 'reasoning'].includes(m.params.item?.type)) throw new Error('Unexpected Codex turn item');
            events.push(m);
            if (events.length > 10000) throw new Error('Codex response too large');
          }
        });
        try {
          const input = JSON.stringify({ context, messages });
          const parts = [{ type: 'text', text: input, text_elements: [] }];
          if (image !== undefined) parts.push({type:'image',url:image});
          const started = await request('turn/start', { threadId, input: parts, environments: [], effort });
          turnId = started?.turn?.id;
          if (typeof turnId !== 'string') throw new Error('Invalid Codex turn');
          const complete = waitFor((m) => m.method === 'turn/completed' && m.params?.threadId === threadId && m.params.turn?.id === turnId);
          try {
            let index = 0;
            const consume = () => {
              while (index < events.length) {
                if (signal?.aborted) throw aborted();
                const m = events[index++]; const p = m.params;
                if (m.method === 'item/agentMessage/delta' && p.turnId === turnId && typeof p.delta === 'string') {
                  text += p.delta;
                  if (text.length > MAX_INPUT) throw new Error('Codex response too large');
                  onDelta?.(p.delta);
                  if (signal?.aborted) throw aborted();
                }
                if (m.method === 'thread/tokenUsage/updated' && p.turnId === turnId) usage = p.tokenUsage?.last;
              }
            };
            // Consume already received and future notifications while waiting.
            const stream = observe((m) => { if (m.params?.threadId === threadId) consume(); });
            try {
              consume();
              const prior = events.find((m) => m.method === 'turn/completed' && m.params?.turn?.id === turnId);
              const completed = prior || await complete.promise;
              consume();
              if (completed.params.turn.status !== 'completed') throw new Error('Codex turn failed');
              if (!text) {
                const items = completed.params.turn.items;
                if (Array.isArray(items)) text = items.filter((item) => item.type === 'agentMessage' && typeof item.text === 'string').map((item) => item.text).join('');
              }
              if (!text || text.length > MAX_INPUT) throw new Error('Codex returned no usable text');
              return { text, inputTokens: Number.isSafeInteger(usage?.inputTokens) && usage.inputTokens >= 0 ? usage.inputTokens : null, outputTokens: Number.isSafeInteger(usage?.outputTokens) && usage.outputTokens >= 0 ? usage.outputTokens : null };
            } finally { stream(); }
          } finally { complete.cancel(); }
        } finally { watcher(); }
      }, image && effort === 'max' ? MAX_REASONING_IMAGE_TIMEOUT : TIMEOUT);
    },
  };
}

module.exports = { createCodex };
