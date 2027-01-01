import { test, onTestFinished } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, unlink, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createCanvas } from '@napi-rs/canvas';

const require = createRequire(import.meta.url);
const { createCodex } = require('../desktop/codex.cjs');
const posix = process.platform !== 'win32';
const posixTest = posix ? test : test.skip;

async function fixture(scenario) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'plumb-fake-codex-'));
  const executable = path.join(dir, 'codex');
  const log = path.join(dir, 'requests');
  const source = `#!/usr/bin/env bun
const fs = require('node:fs');
const readline = require('node:readline');
const scenario = ${JSON.stringify(scenario)};
const log = ${JSON.stringify(log)};
fs.writeFileSync(log, JSON.stringify({args: process.argv.slice(2), cwd: process.cwd()}) + '\\n');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const response = (m, result) => send({id: m.id, result});
const notification = (method, params) => send({method, params});
let signedIn = scenario !== 'login' && scenario !== 'bad-url';
readline.createInterface({input: process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  fs.appendFileSync(log, JSON.stringify(m) + '\\n');
  if (m.method === 'initialize') response(m, {});
  if (m.method === 'account/read') {
    if (scenario === 'stall') return;
    response(m, {account: signedIn ? (scenario === 'api-key' ? {type: 'apiKey'} : {type: 'chatgpt', planType: 'pro', email: 'synthetic@example.invalid'}) : null});
  }
  if (m.method === 'account/login/start') {
    response(m, {type: 'chatgpt', loginId: 'login-1', authUrl: scenario === 'bad-url' ? 'https://auth.openai.com.evil.example/oauth/authorize' : 'https://auth.openai.com/oauth/authorize?state=synthetic'});
    if (scenario === 'login') { signedIn = true; notification('account/login/completed', {loginId: 'login-1', success: true}); }
  }
  if (m.method === 'model/list') response(m, {data: [{model: 'model-a', displayName: 'Model A'}], nextCursor: null});
  if (m.method === 'thread/start') response(m, {isolatedDynamicTools: scenario !== 'unsafe', thread: {id: 'thread-1', ephemeral: true}, model: m.params.model, modelProvider: 'openai', approvalPolicy: 'never', instructionSources: [], cwd: m.params.cwd, runtimeWorkspaceRoots: [], sandbox: {type:'readOnly', networkAccess:false}});
  if (m.method === 'turn/start') {
    response(m, {turn: {id: 'turn-1'}});
    if (scenario === 'tool') {
      notification('item/started', {threadId:'thread-1', turnId:'turn-1', item:{type:'commandExecution'}});
      return;
    }
    notification('item/agentMessage/delta', {threadId:'thread-1', turnId:'turn-1', itemId:'a', delta:'Hello '});
    notification('item/agentMessage/delta', {threadId:'thread-1', turnId:'turn-1', itemId:'a', delta:'world'});
    notification('thread/tokenUsage/updated', {threadId:'thread-1', turnId:'turn-1', tokenUsage:{last:{inputTokens:31, outputTokens:7}}});
    notification('turn/completed', {threadId:'thread-1', turn:{id:'turn-1', status:'completed', items:[]}});
  }
});
`;
  await writeFile(executable, source, { mode: 0o700 });
  onTestFinished(async () => {
    await unlink(executable);
    try { await unlink(log); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await rmdir(dir);
  });
  return { executable, log };
}

async function recorded(log) {
  const lines = (await readFile(log, 'utf8')).split('\n');
  lines.pop();
  return lines.map(JSON.parse);
}

posixTest('status returns only ChatGPT plan, never account details', async () => {
  const { executable } = await fixture('signed');
  assert.deepEqual(await createCodex({ executable }).status(), { connected: true, plan: 'pro' });
});

posixTest('login opens only the validated returned URL and waits for completion', async () => {
  const { executable, log } = await fixture('login');
  const urls = [];
  const result = await createCodex({ executable, openExternal: async (url) => urls.push(url) }).login({});
  assert.deepEqual(result, { connected: true, plan: 'pro' });
  assert.deepEqual(urls, ['https://auth.openai.com/oauth/authorize?state=synthetic']);
  const requests = await recorded(log);
  assert.equal(requests.filter((r) => r.method === 'account/login/start').length, 1);
});

posixTest('login refuses a deceptive hostname and never opens it', async () => {
  const { executable } = await fixture('bad-url');
  let opened = false;
  await assert.rejects(createCodex({ executable, openExternal: () => { opened = true; } }).login({}), /Invalid Codex login URL/);
  assert.equal(opened, false);
});

posixTest('already connected login does not start another login', async () => {
  const { executable, log } = await fixture('signed');
  assert.deepEqual(await createCodex({ executable, openExternal: () => assert.fail('opened browser') }).login({}), { connected: true, plan: 'pro' });
  assert.equal((await recorded(log)).some((r) => r.method === 'account/login/start'), false);
});

posixTest('login never overwrites a non-ChatGPT account', async () => {
  const { executable, log } = await fixture('api-key');
  await assert.rejects(createCodex({ executable, openExternal: () => assert.fail('opened browser') }).login({}), /non-ChatGPT/);
  assert.equal((await recorded(log)).some((r) => r.method === 'account/login/start'), false);
});

posixTest('models maps official model names and IDs', async () => {
  const { executable } = await fixture('signed');
  assert.deepEqual(await createCodex({ executable }).models(), [{ id: 'model-a', name: 'Model A' }]);
});

posixTest('send streams a text-only ephemeral isolated turn and returns token usage', async () => {
  const { executable, log } = await fixture('signed');
  const chunks = [];
  const result = await createCodex({ executable }).send({ model: 'model-a', context: 'context', messages: [{ role: 'user', text: 'question' }], onDelta: (chunk) => chunks.push(chunk) });
  assert.deepEqual(result, { text: 'Hello world', inputTokens: 31, outputTokens: 7 });
  assert.deepEqual(chunks, ['Hello ', 'world']);
  const events = await recorded(log);
  const launch = events[0];
  assert.ok(launch.args.includes('hooks') && launch.args.includes('plugins'));
  const start = events.find((event) => event.method === 'thread/start').params;
  assert.equal(start.cwd, launch.cwd);
  assert.deepEqual({ isolated: start.isolatedDynamicTools, ephemeral: start.ephemeral, approvals: start.approvalPolicy, sandbox: start.sandbox, tools: start.dynamicTools, envs: start.environments, provider: start.modelProvider }, { isolated: true, ephemeral: true, approvals: 'never', sandbox: 'read-only', tools: [], envs: [], provider: 'openai' });
  const turn = events.find((event) => event.method === 'turn/start').params;
  assert.equal(turn.input.length, 1);
  assert.equal(turn.input[0].type, 'text');
  assert.deepEqual(JSON.parse(turn.input[0].text), { context: 'context', messages: [{ role: 'user', text: 'question' }] });
});

posixTest('a visual draft uses one inline image in an isolated turn, not a file or remote URL', async () => {
  const { executable, log } = await fixture('signed');
  const client = createCodex({ executable });
  const params = {model:'model-a',context:'Trace only visible features.',messages:[{role:'user',text:'Find the patios.'}]};
  await assert.rejects(client.send({...params,image:'https://example.com/drawing.png'}), /image/);
  const image = createCanvas(90,60).toDataURL('image/png');
  await client.send({...params,image,effort:'max'});
  const events = await recorded(log);
  const turn = events.find(e=>e.method==='turn/start').params;
  assert.equal(turn.input.length,2);
  assert.equal(turn.effort,'max');
  assert.deepEqual(turn.input[1],{type:'image',url:image});
  assert.ok(!turn.input[0].text.includes('base64'));
  assert.equal(events.find(e=>e.method==='thread/start').params.ephemeral,true);
});

posixTest('send refuses server that cannot guarantee isolation before starting a turn', async () => {
  const { executable, log } = await fixture('unsafe');
  await assert.rejects(createCodex({ executable }).send({ model: 'model-a', messages: [{ role: 'user', text: 'x' }], context: '' }), /isolated thread/);
  assert.equal((await recorded(log)).some((event) => event.method === 'turn/start'), false);
});

posixTest('unexpected tool activity fails the turn', async () => {
  const { executable } = await fixture('tool');
  await assert.rejects(createCodex({ executable }).send({ model: 'model-a', messages: [{ role: 'user', text: 'x' }], context: '' }), /Unexpected Codex turn item/);
});

posixTest('cancelling on a streamed delta prevents later deltas', async () => {
  const { executable } = await fixture('signed');
  const controller = new AbortController();
  const chunks = [];
  await assert.rejects(createCodex({ executable }).send({
    model: 'model-a', messages: [{ role: 'user', text: 'x' }], context: '', signal: controller.signal,
    onDelta: (chunk) => { chunks.push(chunk); controller.abort(); },
  }), { name: 'AbortError' });
  assert.deepEqual(chunks, ['Hello ']);
});

posixTest('cancelling while browser opening is pending rejects without waiting for it', async () => {
  const { executable } = await fixture('login');
  const controller = new AbortController();
  let opened;
  const opening = new Promise((resolve) => { opened = resolve; });
  const result = createCodex({ executable, openExternal: () => { opened(); return new Promise(() => {}); } }).login({ signal: controller.signal });
  await opening;
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
});

posixTest('abort during startup rejects promptly and releases the process', async () => {
  const { executable, log } = await fixture('stall');
  const controller = new AbortController();
  const pending = createCodex({ executable }).login({ signal: controller.signal });
  pending.catch(() => {});
  // The fixture signals readiness through a supported caller-visible side effect.
  while (true) {
    try { if ((await recorded(log)).some((event) => event.method === 'account/read')) break; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise((resolve) => setImmediate(resolve));
  }
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('invalid input is rejected without starting Codex', async () => {
  const codex = createCodex({ executable: path.resolve('missing-codex') });
  await assert.rejects(codex.send({ model: 'm', context: '', messages: Array.from({ length: 13 }, () => ({ role: 'user', text: 'x' })) }), /Invalid Codex input/);
  assert.throws(() => createCodex({ executable: 'relative' }), /absolute path/);
});
