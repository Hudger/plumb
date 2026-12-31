import { test, jest, afterEach, onTestFinished } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ask } = require('../desktop/transport.cjs');

const KEY = 'profile-key-sentinel';
const AMBIENT = 'AMBIENT-SECRET-SENTINEL';
const posixTest = process.platform !== 'win32' ? test : test.skip;

afterEach(() => {
  jest.useRealTimers();
});

function makeProfile(protocol, url, overrides = {}) {
  return { name: 'Local test', protocol, url, model: 'estimate-model', key: KEY, ...overrides };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startServer(handler) {
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  onTestFinished(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function assertNoTools(body) {
  for (const key of ['tools', 'functions', 'tool_choice', 'function_call', 'parallel_tool_calls', 'previous_response_id']) {
    assert.equal(body[key], undefined, `unexpected ${key}`);
  }
}

function withAmbient() {
  const previous = {};
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'TINKER_API_KEY']) {
    previous[name] = process.env[name];
    process.env[name] = AMBIENT;
  }
  onTestFinished(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function makeTempDir() {
  const base = os.tmpdir();
  // Scratch directory is intentionally left in place; tests do not recursively delete it.
  return fs.mkdtempSync(path.join(base, 'plumb-transport-'));
}

function writeAdapter(dir, name, body, { mode = 0o755 } = {}) {
  const script = path.join(dir, `${name}.cjs`);
  fs.writeFileSync(script, `'use strict';\n${body}\n`, 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, name), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8');
    return path.join(dir, name);
  }
  if (/\s/.test(process.execPath)) {
    const file = path.join(dir, name);
    const quotedNode = process.execPath.replace(/'/g, "'\\''");
    const quotedScript = script.replace(/'/g, "'\\''");
    fs.writeFileSync(file, `#!/bin/sh\nexec '${quotedNode}' '${quotedScript}' "$@"\n`, { mode });
    fs.chmodSync(file, mode);
    return file;
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n'use strict';\n${body}\n`, { mode });
  fs.chmodSync(file, mode);
  return file;
}

function waitFor(check, timeoutMs = 4000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      let ok = false;
      try {
        ok = check();
      } catch {
        ok = false;
      }
      if (ok) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(attempt, 20);
    };
    attempt();
  });
}

test('chat protocol sends scoped wire request and returns text and usage', async () => {
  withAmbient();
  let seen;
  const base = await startServer(async (req, res) => {
    const raw = await readBody(req);
    seen = { method: req.method, url: req.url, headers: req.headers, body: JSON.parse(raw), raw };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Check the wall length.' } }],
        usage: { prompt_tokens: 12, completion_tokens: 5 },
      }),
    );
  });
  const result = await ask({
    profile: makeProfile('chat', `${base}/v1/chat/completions`),
    messages: [{ role: 'user', text: 'How many squares?' }],
    context: 'Kitchen floor: 120 sq ft',
  });
  assert.deepEqual(result, { text: 'Check the wall length.', inputTokens: 12, outputTokens: 5 });
  assert.equal(seen.method, 'POST');
  assert.equal(seen.url, '/v1/chat/completions');
  assert.equal(seen.headers.authorization, `Bearer ${KEY}`);
  assert.equal(seen.headers['x-api-key'], undefined);
  assert.equal(seen.headers['anthropic-version'], undefined);
  assert.equal(seen.headers['proxy-authorization'], undefined);
  assert.equal(seen.headers.cookie, undefined);
  const { body, raw } = seen;
  assert.equal(body.model, 'estimate-model');
  assert.equal(body.max_tokens, 2048);
  assert.equal(body.stream, undefined);
  assertNoTools(body);
  assert.equal(body.messages.length, 3);
  assert.equal(body.messages[0].role, 'system');
  assert.match(body.messages[0].content, /Plumb/);
  assert.match(body.messages[0].content, /estimat/i);
  assert.ok(body.messages[0].content.length < 600);
  assert.equal(body.messages[1].role, 'user');
  assert.match(body.messages[1].content, /Kitchen floor: 120 sq ft/);
  assert.deepEqual(body.messages[2], { role: 'user', content: 'How many squares?' });
  assert.ok(!raw.includes(AMBIENT));
});

test('responses protocol sends store false and parses output text', async () => {
  withAmbient();
  let seen;
  const base = await startServer(async (req, res) => {
    const raw = await readBody(req);
    seen = { headers: req.headers, body: JSON.parse(raw), raw };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        output: [
          { type: 'reasoning', summary: [] },
          {
            type: 'message',
            role: 'assistant',
            content: [
              { type: 'output_text', text: 'Line ' },
              { type: 'output_text', text: 'two' },
            ],
          },
        ],
        usage: { input_tokens: 21, output_tokens: 7 },
      }),
    );
  });
  const result = await ask({
    profile: makeProfile('responses', `${base}/v1/responses`),
    messages: [
      { role: 'user', text: 'First question' },
      { role: 'assistant', text: 'Earlier answer' },
      { role: 'user', text: 'Follow up' },
    ],
    context: 'Room A: 40 sq ft',
  });
  assert.deepEqual(result, { text: 'Line two', inputTokens: 21, outputTokens: 7 });
  assert.equal(seen.headers.authorization, `Bearer ${KEY}`);
  assert.equal(seen.headers['x-api-key'], undefined);
  assert.equal(seen.headers['anthropic-version'], undefined);
  const { body, raw } = seen;
  assert.equal(body.model, 'estimate-model');
  assert.equal(body.store, false);
  assert.equal(body.max_output_tokens, 2048);
  assert.equal(body.instructions, body.instructions);
  assert.match(body.instructions, /Plumb/);
  assert.ok(body.instructions.length < 600);
  assertNoTools(body);
  assert.equal(body.input.length, 4);
  assert.equal(body.input[0].role, 'user');
  assert.match(body.input[0].content, /Room A: 40 sq ft/);
  assert.deepEqual(body.input[1], { role: 'user', content: 'First question' });
  assert.deepEqual(body.input[2], { role: 'assistant', content: 'Earlier answer' });
  assert.deepEqual(body.input[3], { role: 'user', content: 'Follow up' });
  assert.ok(!raw.includes(AMBIENT));
});

test('messages protocol sends scoped headers and parses text content', async () => {
  withAmbient();
  let seen;
  const base = await startServer(async (req, res) => {
    const raw = await readBody(req);
    seen = { headers: req.headers, body: JSON.parse(raw), raw };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        content: [
          { type: 'text', text: 'Estimate ' },
          { type: 'other', value: 'ignored' },
          { type: 'text', text: 'carefully.' },
        ],
        usage: { input_tokens: 9, output_tokens: 3 },
      }),
    );
  });
  const result = await ask({
    profile: makeProfile('messages', `${base}/v1/messages`),
    messages: [
      { role: 'user', text: 'Old question' },
      { role: 'assistant', text: 'Old answer' },
      { role: 'user', text: 'New question' },
    ],
    context: 'Count: 7 doors',
  });
  assert.deepEqual(result, { text: 'Estimate carefully.', inputTokens: 9, outputTokens: 3 });
  assert.equal(seen.headers['x-api-key'], KEY);
  assert.equal(seen.headers['anthropic-version'], '2023-06-01');
  assert.equal(seen.headers.authorization, undefined);
  assert.equal(seen.headers['proxy-authorization'], undefined);
  const { body, raw } = seen;
  assert.equal(body.model, 'estimate-model');
  assert.equal(body.max_tokens, 2048);
  assert.match(body.system, /Plumb/);
  assert.ok(body.system.length < 600);
  assertNoTools(body);
  assert.equal(body.messages.length, 4);
  assert.equal(body.messages[0].role, 'user');
  assert.match(body.messages[0].content, /Count: 7 doors/);
  assert.deepEqual(body.messages[1], { role: 'user', content: 'Old question' });
  assert.deepEqual(body.messages[2], { role: 'assistant', content: 'Old answer' });
  assert.deepEqual(body.messages[3], { role: 'user', content: 'New question' });
  assert.ok(!raw.includes(AMBIENT));
});

test('omitted context adds no message and missing usage reports zero tokens', async () => {
  let seen;
  const base = await startServer(async (req, res) => {
    seen = JSON.parse(await readBody(req));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Answer' } }] }));
  });
  const result = await ask({
    profile: makeProfile('chat', `${base}/v1/chat/completions`, { key: '' }),
    messages: [{ role: 'user', text: 'Hello' }],
  });
  assert.deepEqual(result, { text: 'Answer', inputTokens: 0, outputTokens: 0 });
  assert.equal(seen.messages.length, 2);
  assert.equal(seen.messages[0].role, 'system');
  assert.equal(seen.messages[1].content, 'Hello');
});

test('empty key sends no auth header on direct requests', async () => {
  let headers;
  const base = await startServer(async (req, res) => {
    await readBody(req);
    headers = req.headers;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  await ask({
    profile: makeProfile('chat', `${base}/v1/chat/completions`, { key: '' }),
    messages: [{ role: 'user', text: 'Hello' }],
  });
  assert.equal(headers.authorization, undefined);
  assert.equal(headers['x-api-key'], undefined);
});

test('direct transport rejects non-loopback HTTP, lookalike hosts and bad URLs before connecting', async () => {
  const urls = [
    'http://example.com/v1/chat/completions',
    'http://127.example.org/v1/chat/completions',
    'http://localhost.example.com/v1/chat/completions',
    'http://127.0.0.1.example.com/v1/chat/completions',
    'ftp://127.0.0.1/v1/chat/completions',
    'file:///etc/passwd',
    'https://user:secret@example.com/v1/chat/completions',
    'https://example.com/v1/chat/completions#fragment',
    'not a url',
  ];
  for (const url of urls) {
    await assert.rejects(
      ask({
        profile: makeProfile('chat', url),
        messages: [{ role: 'user', text: 'Hello' }],
      }),
      (error) => {
        assert.ok(error instanceof TypeError);
        assert.match(error.message, /profile|endpoint/);
        assert.ok(!error.message.includes('secret'));
        return true;
      },
      url,
    );
  }
});

test('direct transport rejects redirects without following them', async () => {
  let targetHits = 0;
  const target = await startServer((req, res) => {
    targetHits += 1;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'wrong' } }] }));
  });
  const redirector = await startServer((req, res) => {
    req.resume();
    res.writeHead(302, { location: `${target}/v1/chat/completions` });
    res.end('{"secret":"redirect-body-sentinel"}');
  });
  await assert.rejects(
    ask({
      profile: makeProfile('chat', `${redirector}/v1/chat/completions`),
      messages: [{ role: 'user', text: 'Hello' }],
    }),
    (error) => {
      assert.match(error.message, /redirect/i);
      assert.ok(!error.message.includes('redirect-body-sentinel'));
      assert.ok(!error.message.includes(KEY));
      return true;
    },
  );
  assert.equal(targetHits, 0);
});

test('direct failures do not disclose response bodies, keys or messages', async () => {
  const base = await startServer((req, res) => {
    req.resume();
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'SECRET-BODY-SENTINEL', message: 'diagnostic detail' }));
  });
  await assert.rejects(
    ask({
      profile: makeProfile('chat', `${base}/v1/chat/completions`),
      messages: [{ role: 'user', text: 'PRIVATE-MESSAGE-SENTINEL' }],
    }),
    (error) => {
      assert.equal(error.message, 'Assistant request failed');
      assert.ok(!error.message.includes('SECRET-BODY-SENTINEL'));
      assert.ok(!error.message.includes('PRIVATE-MESSAGE-SENTINEL'));
      assert.ok(!error.message.includes(KEY));
      return true;
    },
  );
});

test('direct invalid JSON and empty replies are rejected safely', async () => {
  let mode = 'invalid';
  const base = await startServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'invalid') res.end('not json SECRET-BODY-SENTINEL');
    else res.end(JSON.stringify({ choices: [{ message: { content: '' } }] }));
  });
  await assert.rejects(
    ask({
      profile: makeProfile('chat', `${base}/v1/chat/completions`),
      messages: [{ role: 'user', text: 'Hello' }],
    }),
    (error) => {
      assert.equal(error.message, 'Invalid assistant response');
      assert.ok(!error.message.includes('SECRET-BODY-SENTINEL'));
      return true;
    },
  );
  mode = 'empty';
  await assert.rejects(
    ask({
      profile: makeProfile('chat', `${base}/v1/chat/completions`),
      messages: [{ role: 'user', text: 'Hello' }],
    }),
    /no text/,
  );
});

test('direct oversized responses are bounded', async () => {
  const base = await startServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(Buffer.alloc(1024 * 1024 + 128, 0x20));
  });
  await assert.rejects(
    ask({
      profile: makeProfile('chat', `${base}/v1/chat/completions`),
      messages: [{ role: 'user', text: 'Hello' }],
    }),
    /too large/,
  );
});

test('direct request times out when the endpoint stalls', async () => {
  let gotRequest;
  const received = new Promise((resolve) => {
    gotRequest = resolve;
  });
  const base = await startServer((req) => {
    req.resume();
    gotRequest();
  });
  jest.useFakeTimers();
  onTestFinished(() => {
    jest.useRealTimers();
  });
  try {
    const pending = ask({
      profile: makeProfile('chat', `${base}/v1/chat/completions`),
      messages: [{ role: 'user', text: 'Stall' }],
    });
    await received;
    jest.advanceTimersByTime(120000);
    await assert.rejects(pending, /timed out/);
  } finally {
    jest.useRealTimers();
  }
});

test('aborting a direct request cancels it and closes the connection', async () => {
  let gotRequest;
  let connectionClosed;
  const received = new Promise((resolve) => {
    gotRequest = resolve;
  });
  const closedSignal = new Promise((resolve) => {
    connectionClosed = resolve;
  });
  const base = await startServer((req, res) => {
    req.resume();
    res.on('close', connectionClosed);
    gotRequest();
  });
  const controller = new AbortController();
  const pending = ask({
    profile: makeProfile('chat', `${base}/v1/chat/completions`),
    messages: [{ role: 'user', text: 'Wait forever' }],
    signal: controller.signal,
  });
  await received;
  controller.abort();
  await assert.rejects(pending, (error) => {
    assert.equal(error.name, 'AbortError');
    assert.match(error.message, /cancel/i);
    return true;
  });
  await Promise.race([
    closedSignal,
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('connection stayed open')), 2000);
      closedSignal.then(() => {
        clearTimeout(timer);
        resolve();
      });
    }),
  ]);
});

test('pre-aborted signal rejects before any direct request', async () => {
  let hits = 0;
  const base = await startServer((req, res) => {
    hits += 1;
    req.resume();
    res.end('{}');
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    ask({
      profile: makeProfile('chat', `${base}/v1/chat/completions`),
      messages: [{ role: 'user', text: 'Hello' }],
      signal: controller.signal,
    }),
    (error) => {
      assert.equal(error.name, 'AbortError');
      return true;
    },
  );
  assert.equal(hits, 0);
});

test('invalid profiles, messages, context and signals are rejected before connecting', async () => {
  const base = await startServer((req, res) => {
    req.resume();
    res.end('{}');
  });
  const goodProfile = makeProfile('chat', `${base}/v1/chat/completions`);
  const goodMessages = [{ role: 'user', text: 'Hello' }];
  const tooLong = 'a'.repeat(100001);
  const thirteen = Array.from({ length: 13 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: 'x',
  }));
  thirteen[12] = { role: 'user', text: 'last' };
  const cases = [
    undefined,
    null,
    {},
    { profile: goodProfile },
    { profile: goodProfile, messages: 'not array' },
    { profile: goodProfile, messages: [] },
    { profile: goodProfile, messages: thirteen },
    { profile: goodProfile, messages: [{ role: 'assistant', text: 'No user' }] },
    { profile: goodProfile, messages: [{ role: 'system', text: 'x' }] },
    { profile: goodProfile, messages: [{ role: 'user' }] },
    { profile: goodProfile, messages: [{ role: 'user', text: 5 }] },
    { profile: goodProfile, messages: [{ role: 'user', text: '   ' }] },
    { profile: goodProfile, messages: [{ role: 'user', text: 'bad\u0000text' }] },
    { profile: goodProfile, messages: [{ role: 'user', text: tooLong }] },
    { profile: goodProfile, messages: goodMessages, context: 5 },
    { profile: goodProfile, messages: goodMessages, context: tooLong },
    { profile: goodProfile, messages: goodMessages, context: 'bad\u0007text' },
    { profile: goodProfile, messages: goodMessages, signal: { aborted: false } },
    { profile: null, messages: goodMessages },
    { profile: makeProfile('other', `${base}/v1`), messages: goodMessages },
    { profile: makeProfile('chat', `${base}/v1`, { model: '' }), messages: goodMessages },
    { profile: makeProfile('chat', `${base}/v1`, { model: 'bad\nmodel' }), messages: goodMessages },
    { profile: makeProfile('chat', `${base}/v1`, { key: 5 }), messages: goodMessages },
    { profile: makeProfile('chat', `${base}/v1`, { key: 'bad\nkey' }), messages: goodMessages },
    { profile: makeProfile('chat', `${base}/v1`, { key: ` ${KEY}` }), messages: goodMessages },
    { profile: makeProfile('chat', `${base}/v1`, { name: 5 }), messages: goodMessages },
  ];
  for (const input of cases) {
    await assert.rejects(
      input === undefined ? ask() : ask(input),
      (error) => {
        assert.ok(error instanceof TypeError, `expected TypeError, got ${error}`);
        assert.ok(!error.message.includes(KEY));
        assert.ok(!error.message.includes('bad\nkey'));
        return true;
      },
    );
  }
});

posixTest('configured adapter receives restricted environment and stdin JSON without direct fallback', async () => {
  withAmbient();
  const dir = makeTempDir();
  const recordFile = path.join(dir, 'record.json');
  const adapter = writeAdapter(
    dir,
    'adapter-ok',
    `
const fs = require('node:fs');
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  const input = JSON.parse(raw);
  fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
    args: process.argv.slice(2),
    keys: Object.keys(process.env).sort(),
    tinkerModel: process.env.TINKER_MODEL,
    tinkerUrl: process.env.TINKER_URL,
    tinkerProtocol: process.env.TINKER_PROTOCOL,
    tinkerKey: process.env.TINKER_API_KEY,
    hasAmbient: Object.values(process.env).some((value) => String(value).includes(${JSON.stringify(AMBIENT)})),
    input,
  }));
  process.stdout.write(JSON.stringify({
    ok: true,
    text: 'Adapter replied: ' + input.messages[input.messages.length - 1].text,
    error: '',
    inputTokens: 3,
    outputTokens: 4,
  }));
});
`,
  );
  let directHits = 0;
  const directBase = await startServer((req, res) => {
    directHits += 1;
    req.resume();
    res.end('{}');
  });
  const targetUrl = `${directBase}/v1/chat/completions`;
  const result = await ask({
    profile: makeProfile('chat', targetUrl),
    messages: [
      { role: 'user', text: 'First' },
      { role: 'assistant', text: 'Reply' },
      { role: 'user', text: 'Latest' },
    ],
    context: 'Area: 25 sq ft',
    adapter,
  });
  assert.deepEqual(result, { text: 'Adapter replied: Latest', inputTokens: 3, outputTokens: 4 });
  assert.equal(directHits, 0);
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  assert.deepEqual(record.args, []);
  assert.deepEqual(record.keys, ['TINKER_API_KEY', 'TINKER_MODEL', 'TINKER_PROTOCOL', 'TINKER_URL']);
  assert.equal(record.tinkerModel, 'estimate-model');
  assert.equal(record.tinkerUrl, targetUrl);
  assert.equal(record.tinkerProtocol, 'chat');
  assert.equal(record.tinkerKey, KEY);
  assert.equal(record.hasAmbient, false);
  assert.deepEqual(record.input, {
    messages: [
      { role: 'user', text: 'First' },
      { role: 'assistant', text: 'Reply' },
      { role: 'user', text: 'Latest' },
    ],
    context: 'Area: 25 sq ft',
  });
});

posixTest('adapter errors never fall back to direct transport', async () => {
  const dir = makeTempDir();
  let targetHits = 0;
  const target = await startServer((req, res) => {
    targetHits += 1;
    req.resume();
    res.end(JSON.stringify({ choices: [{ message: { content: 'direct fallback' } }] }));
  });
  const profile = makeProfile('chat', `${target}/v1/chat/completions`);
  const messages = [{ role: 'user', text: 'Hello' }];
  const okFalse = writeAdapter(
    dir,
    'adapter-fail',
    `process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ ok: false, text: '', error: 'provider_down', inputTokens: 0, outputTokens: 0 }));
});`,
  );
  const rawSecret = writeAdapter(
    dir,
    'adapter-secret',
    `process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ ok: false, text: '', error: 'SECRET ERROR DETAIL', inputTokens: 0, outputTokens: 0 }));
});`,
  );
  const badJson = writeAdapter(
    dir,
    'adapter-bad-json',
    `process.stdin.resume();
process.stdin.on('end', () => { process.stdout.write('not json SECRET'); });`,
  );
  const nonzero = writeAdapter(
    dir,
    'adapter-exit',
    `process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ ok: true, text: 'ignored', error: '', inputTokens: 1, outputTokens: 1 }));
  process.exit(2);
});`,
  );
  const emptyText = writeAdapter(
    dir,
    'adapter-empty',
    `process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ ok: true, text: '   ', error: '', inputTokens: 1, outputTokens: 1 }));
});`,
  );
  const tooLarge = writeAdapter(
    dir,
    'adapter-large',
    `process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write('x'.repeat(300 * 1024));
});`,
  );
  await assert.rejects(ask({ profile, messages, adapter: okFalse }), (error) => {
    assert.equal(error.message, 'Assistant request failed');
    assert.ok(!JSON.stringify(error).includes('provider_down'));
    assert.ok(!error.message.includes(KEY));
    return true;
  });
  for (const [adapter, pattern] of [
    [rawSecret, /Assistant request failed/],
    [badJson, /Invalid assistant response/],
    [nonzero, /Assistant request failed/],
    [emptyText, /no text/],
    [tooLarge, /too large/],
  ]) {
    await assert.rejects(ask({ profile, messages, adapter }), (error) => {
      assert.match(error.message, pattern);
      assert.ok(!error.message.includes('SECRET'));
      assert.ok(!error.message.includes('ignored'));
      return true;
    });
  }
  assert.equal(targetHits, 0);
});

posixTest('adapter path must be an absolute trusted regular executable file', async () => {
  const dir = makeTempDir();
  let targetHits = 0;
  const target = await startServer((req, res) => {
    targetHits += 1;
    req.resume();
    res.end('{}');
  });
  const profile = makeProfile('chat', `${target}/v1/chat/completions`);
  const messages = [{ role: 'user', text: 'Hello' }];
  const valid = writeAdapter(
    dir,
    'adapter-valid',
    `process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ ok: true, text: 'unused', error: '', inputTokens: 0, outputTokens: 0 }));
});`,
  );
  const link = path.join(dir, 'adapter-link');
  fs.symlinkSync(valid, link);
  const directory = path.join(dir, 'adapter-dir');
  fs.mkdirSync(directory);
  const nonExecutable = writeAdapter(dir, 'adapter-noexec', 'process.exit(0);', { mode: 0o644 });
  const missing = path.join(dir, 'adapter-missing');
  const badAdapters = ['', 'relative/adapter', directory, link, nonExecutable, missing, 42, {}];
  for (const adapter of badAdapters) {
    await assert.rejects(
      ask({ profile, messages, adapter }),
      (error) => {
        assert.ok(error instanceof TypeError);
        assert.equal(error.message, 'Invalid assistant adapter');
        return true;
      },
      String(adapter),
    );
  }
  assert.equal(targetHits, 0);
});

posixTest('adapter cancellation aborts before or during execution', async () => {
  const dir = makeTempDir();
  const profile = makeProfile('chat', 'https://api.example.test/v1/chat/completions');
  const messages = [{ role: 'user', text: 'Hello' }];

  const pre = new AbortController();
  pre.abort();
  const marker = path.join(dir, 'started');
  const never = writeAdapter(
    dir,
    'adapter-never',
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(marker)}, 'started');
process.stdin.resume();
setInterval(() => {}, 1000);`,
  );
  await assert.rejects(ask({ profile, messages, adapter: never, signal: pre.signal }), (error) => {
    assert.equal(error.name, 'AbortError');
    return true;
  });
  assert.equal(fs.existsSync(marker), false);

  const pidFile = path.join(dir, 'pid');
  const sleeper = writeAdapter(
    dir,
    'adapter-sleep',
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdin.resume();
setInterval(() => {}, 1000);`,
  );
  const controller = new AbortController();
  const pending = ask({ profile, messages, adapter: sleeper, signal: controller.signal });
  await waitFor(() => fs.existsSync(pidFile));
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const started = Date.now();
  controller.abort();
  await assert.rejects(pending, (error) => {
    assert.equal(error.name, 'AbortError');
    return true;
  });
  assert.ok(Date.now() - started < 5000);
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
});