import { test, onTestFinished } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { openStore } = require('../desktop/store.cjs');

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MCP_SCRIPT = path.join(REPO_ROOT, 'desktop', 'mcp.mjs');
const WASM_PATH = path.join(REPO_ROOT, 'target', 'plumb.wasm');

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

const SKIP_NO_AGENT = !hasAgentExport()
  ? 'target/plumb.wasm does not yet export agent'
  : false;

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'plumb-mcp-takeoff-'));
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
        verified: true,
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
    for (const line of stdinLines) child.stdin.write(`${line}\n`);
    child.stdin.end();
  });
}

function parseJsonLines(stdout) {
  return stdout
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

function makeSession() {
  const requests = [];
  let nextId = 10;
  requests.push(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  }));
  requests.push(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  return {
    requests,
    list() {
      requests.push(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
      return 2;
    },
    call(name, args) {
      const id = nextId++;
      requests.push(JSON.stringify({
        jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
      }));
      return id;
    },
  };
}

async function openSpawn(dbPath, token, session) {
  const result = await runCli({ PLUMB_DB: dbPath, PLUMB_TOKEN: token }, session.requests);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  return new Map(parseJsonLines(result.stdout).map((m) => [m.id, m]));
}

const validSheets = [
  {
    sheet: 1,
    items: [
      {
        kind: 'area',
        condition: 'Paving',
        points: [{ x: 100, y: 100 }, { x: 300, y: 100 }, { x: 300, y: 300 }, { x: 100, y: 300 }],
        holes: [[{ x: 150, y: 150 }, { x: 200, y: 150 }, { x: 200, y: 200 }, { x: 150, y: 200 }]],
        area: 'North',
      },
      {
        kind: 'count',
        condition: 'Bollard',
        points: [{ x: 50, y: 50 }, { x: 60, y: 50 }],
      },
    ],
    issues: ['Verify drain'],
  },
];

test('preview_takeoff returns a draft summary, report and counts without saving on a read-only grant', { skip: SKIP_NO_AGENT }, async () => {
  const dbPath = path.join(makeTempDir(), 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const base = makeProject();
  const secondSheet = { ...base.sheets[0], id: 5, name: 'A102', scale: 0.05 };
  const created = store.create(makeProject({ sheets: [base.sheets[0], secondSheet] }));
  const readGrant = store.issue(created.id, false, 30);
  const grantBefore = store.authorize(readGrant.token);
  const projectBefore = store.read(created.id);

  const session = makeSession();
  const listId = session.list();
  const validId = session.call('preview_takeoff', {
    project_id: created.id,
    sheets: [
      ...validSheets,
      {
        sheet: 5,
        items: [{ kind: 'line', condition: 'Rail', points: [{ x: 100, y: 100 }, { x: 200, y: 100 }] }],
      },
    ],
  });
  const missingId = session.call('preview_takeoff', {});
  const unknownArgId = session.call('preview_takeoff', { sheets: validSheets, bogus: true });
  const badTypeId = session.call('preview_takeoff', { sheets: validSheets, bid: 'zero' });
  const notArrayId = session.call('preview_takeoff', { sheets: 'nope' });
  const bidId = session.call('preview_takeoff', {
    bid: 4,
    sheets: [{
      sheet: 1,
      items: [{ kind: 'area', condition: 'Floor Tile', points: [{ x: 400, y: 400 }, { x: 500, y: 400 }, { x: 500, y: 500 }, { x: 400, y: 500 }] }],
    }],
  });

  const replies = await openSpawn(dbPath, readGrant.token, session);

  const tools = replies.get(listId).result.tools;
  const previewTool = tools.find((tool) => tool.name === 'preview_takeoff');
  assert.ok(previewTool, 'preview_takeoff is advertised');
  assert.equal(previewTool.annotations.readOnlyHint, true);
  assert.equal(previewTool.annotations.destructiveHint, false);
  assert.equal(previewTool.annotations.idempotentHint, true);
  assert.equal(previewTool.annotations.openWorldHint, false);
  assert.deepEqual(Object.keys(previewTool.inputSchema.properties).sort(), ['bid', 'project_id', 'sheets']);
  assert.deepEqual(previewTool.inputSchema.required, ['sheets']);

  const preview = replies.get(validId).result;
  assert.ok(preview.structuredContent, JSON.stringify(preview));
  const out = preview.structuredContent;
  assert.equal(out.project_id, created.id);
  assert.equal(out.rev, 1);
  assert.equal(out.bid, 0);
  assert.equal(out.applied, false);
  assert.equal(out.error, '');
  assert.match(out.summary, /Paving/);
  assert.equal(out.counts.sheets, 2);
  assert.equal(out.counts.conditions, 4, 'existing plus Paving, Bollard and Rail in draft');
  assert.equal(out.counts.marks, 5, 'original mark plus area, two expanded counts and line');
  assert.equal(out.counts.bids, 1);
  assert.equal(typeof out.report.total, 'number');
  assert.ok(Array.isArray(out.report.lines));
  assert.equal(out.report.lines.length, 4, 'one line per draft condition');
  assert.ok(out.report.issues.some((issue) => /unpriced/i.test(issue)), 'new conditions are reported unpriced');

  const bidOut = replies.get(bidId).result.structuredContent;
  assert.equal(bidOut.bid, 4);
  assert.equal(bidOut.error, '');
  assert.equal(bidOut.rev, 1);
  assert.equal(bidOut.applied, false);

  const missing = replies.get(missingId).result;
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Invalid arguments for preview_takeoff/i);
  const unknownArg = replies.get(unknownArgId).result;
  assert.equal(unknownArg.isError, true);
  assert.match(unknownArg.content[0].text, /Unknown argument in preview_takeoff/);
  const badType = replies.get(badTypeId).result;
  assert.equal(badType.isError, true);
  const notArray = replies.get(notArrayId).result;
  assert.equal(notArray.isError, true);

  const after = store.read(created.id);
  assert.equal(after.rev, 1);
  assert.deepEqual(after.project, projectBefore.project);
  assert.deepEqual(after.project, created.project);
  assert.deepEqual(store.authorize(readGrant.token), grantBefore);
});

test('preview_takeoff rejects invalid proposals without changing the saved revision', { skip: SKIP_NO_AGENT }, async () => {
  const dbPath = path.join(makeTempDir(), 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const base = makeProject();
  const verified = { ...base.sheets[0], verified: true };
  const unverified = { ...base.sheets[0], id: 6, name: 'A103', verified: false };
  const extraSheets = Array.from({ length: 13 }, (_, i) => ({
    ...base.sheets[0], id: 10 + i, name: `B${100 + i}`, verified: true,
  }));
  const created = store.create(makeProject({ sheets: [verified, unverified, ...extraSheets] }));
  const readGrant = store.issue(created.id, false, 30);

  const session = makeSession();
  const unverifiedId = session.call('preview_takeoff', {
    sheets: [{ sheet: 6, items: [{ kind: 'area', condition: 'Paving', points: [{ x: 100, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 200 }] }] }],
  });
  const unknownSheetId = session.call('preview_takeoff', {
    sheets: [{ sheet: 999, items: [{ kind: 'area', condition: 'Paving', points: [{ x: 100, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 200 }] }] }],
  });
  const duplicateSheetId = session.call('preview_takeoff', {
    sheets: [
      { sheet: 1, items: [{ kind: 'area', condition: 'Paving', points: [{ x: 100, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 200 }] }] },
      { sheet: 1, items: [{ kind: 'area', condition: 'Paving', points: [{ x: 400, y: 400 }, { x: 500, y: 400 }, { x: 500, y: 500 }] }] },
    ],
  });
  const unknownItemFieldId = session.call('preview_takeoff', {
    sheets: [{
      sheet: 1,
      items: [{ kind: 'area', condition: 'Paving', points: [{ x: 100, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 200 }], bogus: 1 }],
    }],
  });
  const unknownSheetFieldId = session.call('preview_takeoff', {
    sheets: [{
      sheet: 1,
      items: [{ kind: 'area', condition: 'Paving', points: [{ x: 100, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 200 }] }],
      extra: true,
    }],
  });
  const kindMismatchId = session.call('preview_takeoff', {
    sheets: [{
      sheet: 1,
      items: [{ kind: 'line', condition: 'Floor Tile', points: [{ x: 100, y: 100 }, { x: 200, y: 100 }] }],
    }],
  });
  const badPolygonId = session.call('preview_takeoff', {
    sheets: [{
      sheet: 1,
      items: [{ kind: 'area', condition: 'Paving', points: [{ x: 100, y: 100 }, { x: 300, y: 300 }, { x: 300, y: 100 }, { x: 100, y: 300 }] }],
    }],
  });
  const outOfBoundsId = session.call('preview_takeoff', {
    sheets: [{
      sheet: 1,
      items: [{ kind: 'area', condition: 'Paving', points: [{ x: 100, y: 100 }, { x: 5000, y: 100 }, { x: 5000, y: 500 }] }],
    }],
  });
  const manyPoints = Array.from({ length: 100 }, (_, i) => ({
    x: 10 + (i % 20) * 10,
    y: 10 + Math.floor(i / 20) * 10,
  }));
  const tooManyMarksId = session.call('preview_takeoff', {
    sheets: [{
      sheet: 1,
      items: Array.from({ length: 6 }, () => ({
        kind: 'count',
        condition: 'Bollard',
        points: manyPoints,
      })),
    }],
  });
  const tooManySheetsId = session.call('preview_takeoff', {
    sheets: extraSheets.map((s) => ({
      sheet: s.id,
      items: [{ kind: 'count', condition: 'Bollard', points: [{ x: 10, y: 10 }] }],
    })),
  });
  const emptySheetsId = session.call('preview_takeoff', { sheets: [] });

  const replies = await openSpawn(dbPath, readGrant.token, session);

  for (const [id, label] of [
    [unverifiedId, 'unverified sheet'],
    [unknownSheetId, 'unknown sheet'],
    [duplicateSheetId, 'duplicate sheet'],
    [unknownItemFieldId, 'unknown item field'],
    [unknownSheetFieldId, 'unknown sheet field'],
    [kindMismatchId, 'kind mismatch'],
    [badPolygonId, 'invalid polygon'],
    [outOfBoundsId, 'out of bounds'],
    [tooManyMarksId, 'over 500 marks'],
    [tooManySheetsId, 'over 12 sheets'],
    [emptySheetsId, 'empty sheets'],
  ]) {
    const result = replies.get(id).result;
    assert.ok(result, label);
    if (result.structuredContent) {
      assert.notEqual(result.structuredContent.error, '', label);
      assert.equal(result.structuredContent.applied, false, label);
      assert.equal(result.structuredContent.rev, 1, label);
      assert.equal(result.structuredContent.counts.marks, 1, label);
      assert.equal(result.structuredContent.counts.conditions, 1, label);
    } else {
      assert.equal(result.isError, true, label);
    }
  }

  const after = store.read(created.id);
  assert.equal(after.rev, 1);
  assert.deepEqual(after.project, created.project);
});

test('preview_takeoff enforces project isolation and revoked grants', { skip: SKIP_NO_AGENT }, async () => {
  const dbPath = path.join(makeTempDir(), 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const p1 = store.create(makeProject({ name: 'Project One' }));
  const p2 = store.create(makeProject({ name: 'Project Two' }));
  const readGrant = store.issue(p1.id, false, 30);
  const otherGrant = store.issue(p2.id, false, 30);

  const session = makeSession();
  const crossId = session.call('preview_takeoff', { project_id: p2.id, sheets: validSheets });
  const ownId = session.call('preview_takeoff', { project_id: p1.id, sheets: validSheets });

  const replies = await openSpawn(dbPath, readGrant.token, session);
  const cross = replies.get(crossId).result;
  assert.equal(cross.isError, true);
  assert.match(cross.content[0].text, /Cross-project access denied/);
  const own = replies.get(ownId).result.structuredContent;
  assert.equal(own.project_id, p1.id);
  assert.equal(own.error, '');
  assert.equal(store.read(p1.id).rev, 1);
  assert.equal(store.read(p2.id).rev, 1);

  // A grant for the other project can only preview its own project.
  const otherSession = makeSession();
  const wrongProjectId = otherSession.call('preview_takeoff', { project_id: p1.id, sheets: validSheets });
  const ownOtherId = otherSession.call('preview_takeoff', { project_id: p2.id, sheets: validSheets });
  const otherReplies = await openSpawn(dbPath, otherGrant.token, otherSession);
  const wrongProject = otherReplies.get(wrongProjectId).result;
  assert.equal(wrongProject.isError, true);
  assert.match(wrongProject.content[0].text, /Cross-project access denied/);
  const ownOther = otherReplies.get(ownOtherId).result.structuredContent;
  assert.equal(ownOther.project_id, p2.id);
  assert.equal(ownOther.error, '');
  assert.equal(store.read(p2.id).rev, 1);

  // Revoking the grant rejects a later preview session without touching the project.
  store.revoke(p1.id, readGrant.id);
  const revokedSession = makeSession();
  revokedSession.call('preview_takeoff', { sheets: validSheets });
  const revoked = await runCli({ PLUMB_DB: dbPath, PLUMB_TOKEN: readGrant.token }, revokedSession.requests);
  assert.notEqual(revoked.code, 0);
  assert.equal(revoked.stdout, '');
  assert.equal(revoked.stderr.includes(readGrant.token), false);
  assert.equal(revoked.stderr.includes(dbPath), false);
  assert.equal(store.read(p1.id).rev, 1);
  assert.equal(store.read(p2.id).rev, 1);
});
