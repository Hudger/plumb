import { test, onTestFinished } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { engine } from '../platform/engine.mjs';
import { createMcpBridge } from '../desktop/mcp.mjs';

const require = createRequire(import.meta.url);
const { openStore } = require('../desktop/store.cjs');

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MCP_SCRIPT = path.join(REPO_ROOT, 'desktop', 'mcp.mjs');
const WASM_PATH = path.join(REPO_ROOT, 'target', 'plumb.wasm');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'plumb-mcp-'));
}

function makeProject(overrides = {}) {
  return {
    version: 1,
    next: 20,
    name: 'Juniper House',
    client: 'Acme',
    number: '100',
    due: '',
    estimator: 'Pat',
    notes: '',
    status: 'Bidding',
    unit: 'ft',
    locked: false,
    markup: 10,
    tax: 8,
    sheets: [
      {
        id: 1,
        name: 'A101',
        asset: 'sample-floor-plan',
        width: 1200,
        height: 840,
        ppi: 100,
        scale: 0.1,
        verified: false,
        folder: '',
        repeat: 1,
        rotation: 0,
        overlay: 0,
        dx: 0,
        dy: 0,
        zoom: 1,
        angle: 0,
      },
    ],
    conditions: [
      {
        id: 2,
        name: 'Floor Tile',
        kind: 'area',
        color: '#7342f4',
        layer: 'Finishes',
        code: 'T1',
        hidden: false,
        locked: false,
        height: 0,
        width: 0,
        depth: 0,
        slope: 0,
        waste: 10,
        basis: 'primary',
        material: 500,
        labor: 300,
        sub: 0,
      },
    ],
    marks: [
      {
        id: 3,
        sheet: 1,
        condition: 2,
        kind: 'area',
        points: [
          { x: 100, y: 100 },
          { x: 200, y: 100 },
          { x: 200, y: 200 },
          { x: 100, y: 200 },
        ],
        holes: [],
        parent: 0,
        area: 'Kitchen',
        text: '',
        repeat: 1,
        deduct: false,
        bid: 0,
        target: 0,
      },
    ],
    bids: [
      { id: 4, name: 'Add Patio', kind: 'alternate', accepted: false },
    ],
    ...overrides,
  };
}

function hasAgentExport() {
  if (!fs.existsSync(WASM_PATH)) return false;
  try {
    const bytes = fs.readFileSync(WASM_PATH);
    const mod = new WebAssembly.Module(bytes);
    return WebAssembly.Module.exports(mod).some((e) => e.name === 'agent' && e.kind === 'function');
  } catch {
    return false;
  }
}

function runCli(env, stdinLines = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SCRIPT], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
    for (const line of stdinLines) {
      child.stdin.write(`${line}\n`);
    }
    child.stdin.end();
  });
}

function parseJsonLines(stdout) {
  return stdout
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

const handshake = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
});

test('accepted options freeze agent writes, including indirect changes to rates, taxes and geometry', async () => {
  const dbPath = path.join(makeTempDir(), 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());
  const p = makeProject();
  p.bids[0].accepted = true;
  p.marks[0].bid = 4;
  const original = store.create(p);
  const grant = store.issue(original.id, true, 10);
  const requests = [handshake, JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})];
  const call = (name, args) => requests.push(JSON.stringify({
    jsonrpc: '2.0', id: requests.length + 1, method: 'tools/call', params: {name, arguments: args},
  }));
  call('read_estimate',{bid:999999999});
  for (const action of [
    {op:'draw', sheet:1, condition:2, bid:4, points:p.marks[0].points},
    {op:'assign', id:3, fields:{repeat:'5'}},
    {op:'condition', id:2, fields:{labor:'100'}},
    {op:'sheet', sheet:1, fields:{repeat:'2'}},
    {op:'project', fields:{tax:'20'}},
  ]) {
    call('validate_action',{action});
    call('apply_action',{expected_rev:1,request_id:'attempt-'+requests.length,action});
  }
  const result = await runCli({PLUMB_DB:dbPath,PLUMB_TOKEN:grant.token},requests);
  assert.equal(result.code,0);
  const replies = parseJsonLines(result.stdout).map(r=>r.result);
  assert.equal(replies.length,12);
  assert.ok(replies[1].structuredContent.report.total>0);
  for(let i=2;i<replies.length;i+=2){
    assert.equal(replies[i].structuredContent.policy_denied,true);
    assert.match(replies[i].structuredContent.error,/accepted/i);
    assert.equal(replies[i+1].isError,true);
  }
  assert.deepEqual(store.read(original.id),original);
});

test('termination closes an idle stdio server even with its input pipe open', {skip:process.platform==='win32'}, async ()=>{
  const dbPath=path.join(makeTempDir(),'plumb.sqlite');
  const store=openStore(dbPath);
  const grant=store.issue(store.create(makeProject()).id,false,10);
  store.close();
  for(const sig of ['SIGTERM','SIGINT']){
    const child=spawn(process.execPath,[MCP_SCRIPT],{
      env:{PATH:process.env.PATH,PLUMB_DB:dbPath,PLUMB_TOKEN:grant.token},
      stdio:['pipe','pipe','pipe'],
    });
    const done=once(child,'exit');
    const deadline=setTimeout(()=>child.kill('SIGKILL'),4000);
    onTestFinished(()=>clearTimeout(deadline));
    child.stdin.write(handshake+'\n');
    await once(child.stdout,'data');
    child.kill(sig);
    const [code,signal]=await done;
    clearTimeout(deadline);
    assert.deepEqual([code,signal],[0,null]);
  }
});

test('bridge authorizes every call, hashes fingerprint, replays receipts, and never leaks token to wasm', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const created = store.create(makeProject());
  const grant = store.issue(created.id, true, 30);

  const seenPayloads = [];
  const fakeAgent = (payload, entry) => {
    assert.equal(entry, 'agent');
    assert.equal(JSON.stringify(payload).includes(grant.token), false, 'token must never enter wasm');
    seenPayloads.push(payload);

    if (payload.kind === 'message') {
      return {
        kind: 'need_project',
        session: payload.session,
        check_receipt: true,
        request_id: 'req-1',
        expected_rev: 1,
        fingerprint_input: '["apply_action","p",1,"project"]',
      };
    }
    if (payload.kind === 'execute') {
      if (payload.replay) {
        return {
          kind: 'done',
          session: payload.session,
          outputs: [JSON.stringify({ jsonrpc: '2.0', id: 1, result: { replayed: true, rev: payload.rev } })],
        };
      }
      const next = structuredClone(payload.project);
      next.name = 'Updated';
      return {
        kind: 'commit',
        session: payload.session,
        expected_rev: payload.rev,
        request_id: 'req-1',
        fingerprint_input: '["apply_action","p",1,"project"]',
        project: next,
      };
    }
    if (payload.kind === 'finalize') {
      if (payload.host_error) {
        return {
          kind: 'done',
          session: payload.session,
          outputs: [JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: payload.host_error } })],
        };
      }
      return {
        kind: 'done',
        session: payload.session,
        outputs: [JSON.stringify({ jsonrpc: '2.0', id: 1, result: { replayed: payload.replay, rev: payload.rev } })],
      };
    }
    throw new Error('unexpected kind');
  };

  const bridge = createMcpBridge({ store, token: grant.token, runAgent: fakeAgent });
  const msg = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'apply_action' } });

  const first = bridge.handleMessage(msg).map((s) => JSON.parse(s));
  assert.equal(first[0].result.rev, 2);
  assert.equal(first[0].result.replayed, false);
  assert.equal(store.history(created.id)[0].actor, `agent:${grant.id}`);

  // Exact retry returns receipt without committing a new revision.
  const retry = bridge.handleMessage(msg).map((s) => JSON.parse(s));
  assert.equal(retry[0].result.rev, 2);
  assert.equal(retry[0].result.replayed, true);
  assert.equal(store.read(created.id).rev, 2);

  // Revoke grant mid-session -> subsequent call returns -32001 and never invokes wasm.
  store.revoke(created.id, grant.id);
  const callsBefore = seenPayloads.length;
  const afterRevoke = bridge.handleMessage(msg).map((s) => JSON.parse(s));
  assert.equal(afterRevoke[0].error.code, -32001);
  assert.equal(seenPayloads.length, callsBefore);
});

test('bridge rejects stale writes and idempotency fingerprint mismatches', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const created = store.create(makeProject());
  const grant = store.issue(created.id, true, 30);

  let fpInput = 'fp-a';
  let expectedRev = 1;
  const fakeAgent = (payload) => {
    if (payload.kind === 'message') {
      return {
        kind: 'need_project',
        session: payload.session,
        check_receipt: true,
        request_id: 'same-id',
        expected_rev: expectedRev,
        fingerprint_input: fpInput,
      };
    }
    if (payload.kind === 'execute') {
      if (payload.host_error) {
        return {
          kind: 'done',
          session: payload.session,
          outputs: [JSON.stringify({ jsonrpc: '2.0', id: 2, result: { isError: true, error: payload.host_error } })],
        };
      }
      return {
        kind: 'commit',
        session: payload.session,
        expected_rev: expectedRev,
        request_id: 'same-id',
        fingerprint_input: fpInput,
        project: payload.project,
      };
    }
    return {
      kind: 'done',
      session: payload.session,
      outputs: [JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        result: payload.host_error ? { isError: true, error: payload.host_error } : { rev: payload.rev },
      })],
    };
  };

  const bridge = createMcpBridge({ store, token: grant.token, runAgent: fakeAgent });
  const msg = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call' });

  const ok = bridge.handleMessage(msg).map((s) => JSON.parse(s));
  assert.equal(ok[0].result.rev, 2);

  // Different payload reusing same request_id -> rejected.
  fpInput = 'fp-b';
  const conflict = bridge.handleMessage(msg).map((s) => JSON.parse(s));
  assert.equal(conflict[0].result.isError, true);
  assert.match(conflict[0].result.error, /fingerprint/i);

  // New request_id with stale expected_rev -> rejected.
  const staleAgent = (payload) => {
    if (payload.kind === 'message') {
      return {
        kind: 'need_project',
        session: payload.session,
        check_receipt: true,
        request_id: 'other-id',
        expected_rev: 1,
        fingerprint_input: 'fp-c',
      };
    }
    if (payload.kind === 'execute') {
      return {
        kind: 'commit',
        session: payload.session,
        expected_rev: 1,
        request_id: 'other-id',
        fingerprint_input: 'fp-c',
        project: payload.project,
      };
    }
    return {
      kind: 'done',
      session: payload.session,
      outputs: [JSON.stringify({ jsonrpc: '2.0', id: 3, result: { isError: true, error: payload.host_error } })],
    };
  };
  const staleBridge = createMcpBridge({ store, token: grant.token, runAgent: staleAgent });
  const stale = staleBridge.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 3 })).map((s) => JSON.parse(s));
  assert.equal(stale[0].result.isError, true);
  assert.match(stale[0].result.error, /Stale revision/i);
});

test('CLI rejects missing/relative/symlink DB, missing token, and extra args without leaking secrets', async () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'plumb.sqlite');
  const linkPath = path.join(dir, 'link.sqlite');
  const store = openStore(dbPath);
  const created = store.create(makeProject());
  const grant = store.issue(created.id, false, 30);
  store.close();
  fs.symlinkSync(dbPath, linkPath);

  const cases = [
    { env: { PLUMB_DB: 'relative.sqlite', PLUMB_TOKEN: grant.token }, match: /absolute/i },
    { env: { PLUMB_DB: path.join(dir, 'missing.sqlite'), PLUMB_TOKEN: grant.token }, match: /existing/i },
    { env: { PLUMB_DB: linkPath, PLUMB_TOKEN: grant.token }, match: /regular file/i },
    { env: { PLUMB_DB: dbPath, PLUMB_TOKEN: '' }, match: /PLUMB_TOKEN/i },
  ];

  for (const c of cases) {
    const res = await runCli(c.env);
    assert.notEqual(res.code, 0);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, c.match);
    assert.equal(res.stderr.includes(grant.token), false);
    assert.equal(res.stderr.includes(dbPath), false);
  }

  const extraArg = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SCRIPT, '--secret-flag'], {
      env: { PATH: process.env.PATH, PLUMB_DB: dbPath, PLUMB_TOKEN: grant.token },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
    child.stdin.end();
  });
  assert.notEqual(extraArg.code, 0);
  assert.equal(extraArg.stderr.includes('--secret-flag'), false);
});

test(
  'end-to-end stdio MCP server over real wasm enforces scope, policy, idempotency, and permissions',
  { skip: !hasAgentExport() ? 'target/plumb.wasm does not yet export agent' : false },
  async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'plumb.sqlite');
    const store = openStore(dbPath);
    onTestFinished(() => store.close());

    const p1 = store.create(makeProject({ name: 'Project One' }));
    const p2 = store.create(makeProject({ name: 'Project Two' }));
    const writeGrant = store.issue(p1.id, true, 30);
    const readGrant = store.issue(p1.id, false, 30);

    const initReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    const initDone = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const listReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const inspectReq = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inspect_project', arguments: {} } });
    const crossReq = JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'inspect_project', arguments: { project_id: p2.id } } });
    const marksReq = JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'inspect_marks', arguments: { sheet: 1, bid: 0 } } });
    const estReq = JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'read_estimate', arguments: { sheet: 0, bid: 999999999, area: '' } } });
    const csvReq = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'export_csv', arguments: { sheet: 0, bid: 0, area: '' } } });
    const denyDelete = JSON.stringify({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'apply_action', arguments: { expected_rev: 1, request_id: 'del-1', action: { op: 'delete', id: 3 } } },
    });
    const denyImport = JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'apply_action', arguments: { expected_rev: 1, request_id: 'imp-1', action: { op: 'add-sheet', fields: { name: 'S2', asset: 'x', width: '100', height: '100' } } } },
    });
    const denyLock = JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'apply_action', arguments: { expected_rev: 1, request_id: 'lock-1', action: { op: 'lock' } } },
    });
    const denyApprove = JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'apply_action', arguments: { expected_rev: 1, request_id: 'bid-1', action: { op: 'bid', id: 4, fields: { accepted: 'yes' } } } },
    });
    const valReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'validate_action', arguments: { action: { op: 'project', fields: { client: 'New Client' } } } },
    });
    const applyReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'apply_action', arguments: { expected_rev: 1, request_id: 'upd-1', action: { op: 'project', fields: { client: 'New Client' } } } },
    });
    const retryReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'apply_action', arguments: { expected_rev: 1, request_id: 'upd-1', action: { op: 'project', fields: { client: 'New Client' } } } },
    });

    const writeRes = await runCli(
      { PLUMB_DB: dbPath, PLUMB_TOKEN: writeGrant.token },
      [initReq, initDone, listReq, inspectReq, crossReq, marksReq, estReq, csvReq, denyDelete, denyImport, denyLock, denyApprove, valReq, applyReq, retryReq],
    );
    assert.equal(writeRes.code, 0, writeRes.stderr);
    assert.equal(writeRes.stderr, '');
    const replies = new Map(parseJsonLines(writeRes.stdout).map((m) => [m.id, m]));

    assert.equal(replies.get(1).result.protocolVersion, '2025-11-25');
    assert.equal(replies.get(2).result.tools.length, 8);
    assert.equal(replies.get(3).result.structuredContent.name, 'Project One');
    assert.equal(replies.get(4).result.isError, true);
    assert.equal(replies.get(5).result.structuredContent.total, 1);
    assert.equal(replies.get(6).result.structuredContent.unit, 'ft');
    assert.match(replies.get(7).result.structuredContent.csv, /Condition|Floor Tile/i);
    assert.equal(replies.get(8).result.isError, true);
    assert.equal(replies.get(9).result.isError, true);
    assert.equal(replies.get(10).result.isError, true);
    assert.equal(replies.get(11).result.isError, true);
    assert.equal(replies.get(12).result.structuredContent.valid, true);
    assert.equal(replies.get(13).result.structuredContent.rev, 2);
    assert.equal(replies.get(13).result.structuredContent.replayed, false);
    assert.equal(replies.get(14).result.structuredContent.rev, 2);
    assert.equal(replies.get(14).result.structuredContent.replayed, true);
    assert.equal(store.read(p1.id).project.client, 'New Client');
    assert.equal(store.read(p2.id).project.client, 'Acme');

    // Read-only grant cannot apply writes.
    const readRes = await runCli(
      { PLUMB_DB: dbPath, PLUMB_TOKEN: readGrant.token },
      [
        initReq,
        initDone,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 20,
          method: 'tools/call',
          params: { name: 'apply_action', arguments: { expected_rev: 2, request_id: 'ro-1', action: { op: 'project', fields: { client: 'X' } } } },
        }),
      ],
    );
    assert.equal(readRes.code, 0);
    const roReplies = new Map(parseJsonLines(readRes.stdout).map((m) => [m.id, m]));
    assert.equal(roReplies.get(20).result.isError, true);
    assert.match(roReplies.get(20).result.content[0].text, /Write access required/i);
  },
);
