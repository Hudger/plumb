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
const SKIP_NO_AGENT = !hasAgentExport()
  ? 'target/plumb.wasm does not yet export agent'
  : false;

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'plumb-mcp-layout-'));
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

function sessionLines() {
  return [
    JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  ];
}

function call(lines, name, args) {
  const id = lines.filter((l) => l.includes('"tools/call"')).length + 10;
  lines.push(JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
  }));
  return id;
}

test('tile layout and spreadsheet export use scoped read-only project data', { skip: SKIP_NO_AGENT }, async () => {
  const dbPath = path.join(makeTempDir(), 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const project = makeProject({ name: 'Project One' });
  project.conditions.push({...project.conditions[0],id:8,name:'Office only'});
  project.marks.push({...project.marks[0],id:9,condition:8,area:'Office'});
  const p1 = store.create(project);
  const p2 = store.create(makeProject({ name: 'Project Two' }));
  const readGrant = store.issue(p1.id, false, 30);

  const lines = sessionLines();
  lines.push(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
  const alignedId = call(lines, 'tile_layout', { mark_id: 3, width: 2.5, height: 2.5 });
  const offsetId = call(lines, 'tile_layout', { mark_id: 3, width: 2.5, height: 2.5, offset_x: 1.25 });
  const crossId = call(lines, 'tile_layout', { project_id: p2.id, mark_id: 3, width: 2.5, height: 2.5 });
  const unknownId = call(lines, 'tile_layout', { mark_id: 3, width: 2.5, height: 2.5, bogus: 1 });
  const missingId = call(lines, 'tile_layout', { mark_id: 999, width: 2.5, height: 2.5 });
  const zeroId = call(lines, 'tile_layout', { mark_id: 3, width: 0, height: 2.5 });
  const bookId = call(lines, 'export_workbook', { project_id:p1.id, sheet:1, area:'Kitchen' });
  const csvId = call(lines, 'export_csv', { area:'Kitchen' });
  const badArea = call(lines, 'export_csv', { area:'Kithcen' });
  const emptyBook = call(lines, 'export_workbook', { area:'Kithcen' });
  const forbidden = call(lines, 'export_workbook', { project_id:p2.id });
  const unknownSheet = call(lines, 'export_workbook', { sheet:438 });

  const result = await runCli({ PLUMB_DB: dbPath, PLUMB_TOKEN: readGrant.token }, lines);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const replies = new Map(parseJsonLines(result.stdout).map((m) => [m.id, m]));

  const tools = replies.get(2).result.tools;
  assert.equal(tools.length, 8);
  assert.equal(tools.find(t => t.name==='export_workbook').annotations.readOnlyHint,true);
  const book = replies.get(bookId).result.structuredContent;
  assert.equal(book.rev,1);
  assert.equal(book.project_id,p1.id);
  assert.match(book.xml,/Project One/);
  assert.match(book.xml,/ss:Formula=/);
  assert.match(book.scope,/Kitchen/);
  for(const text of [book.xml,replies.get(csvId).result.structuredContent.csv]) {
    assert.match(text,/Floor Tile/);
    assert.doesNotMatch(text,/Project Two|Office only/);
  }
  for(const id of [forbidden,unknownSheet,badArea,emptyBook]) assert.equal(replies.get(id).result.isError,true);
  assert.deepEqual(tools.map((tool) => tool.name), [
    'inspect_project',
    'inspect_marks',
    'read_estimate',
    'export_csv',
    'export_workbook',
    'tile_layout',
    'validate_action',
    'apply_action',
  ]);
  const tileTool = tools.find((tool) => tool.name === 'tile_layout');
  assert.equal(tileTool.annotations.readOnlyHint, true);
  assert.equal(tileTool.annotations.destructiveHint, false);
  assert.equal(tileTool.annotations.idempotentHint, true);
  assert.equal(tileTool.annotations.openWorldHint, false);
  assert.deepEqual(
    Object.keys(tileTool.inputSchema.properties).sort(),
    ['height', 'mark_id', 'offset_x', 'offset_y', 'project_id', 'width'],
  );

  // The mark spans 100x100 raw units at scale 0.1, i.e. 10x10 project
  // units. A 2.5x2.5 grid aligns exactly: 16 whole tiles of 25x25 raw.
  const aligned = replies.get(alignedId).result.structuredContent;
  assert.equal(aligned.project_id, p1.id);
  assert.equal(aligned.rev, 1);
  assert.equal(aligned.mark_id, 3);
  assert.equal(aligned.width, 2.5);
  assert.equal(aligned.height, 2.5);
  assert.equal(aligned.offset_x, 0);
  assert.equal(aligned.offset_y, 0);
  assert.equal(aligned.layout.error, '');
  assert.equal(aligned.layout.whole, 16);
  assert.equal(aligned.layout.cut, 0);
  assert.equal(aligned.layout.area, 100);
  assert.equal(aligned.layout.cells.length, 16);
  assert.deepEqual(
    { x: aligned.layout.cells[0].x, y: aligned.layout.cells[0].y, w: aligned.layout.cells[0].w, h: aligned.layout.cells[0].h, cut: aligned.layout.cells[0].cut },
    { x: 100, y: 100, w: 25, h: 25, cut: false },
  );
  for (const cell of aligned.layout.cells) {
    assert.equal(cell.w, 25);
    assert.equal(cell.h, 25);
    assert.equal(cell.cut, false);
  }

  // Shifting x by half a tile leaves 3 whole and 2 cut tiles in each of
  // the 4 rows; the first cut cell starts 12.5 raw units left of the mark.
  const offset = replies.get(offsetId).result.structuredContent;
  assert.equal(offset.offset_x, 1.25);
  assert.equal(offset.layout.error, '');
  assert.equal(offset.layout.whole, 12);
  assert.equal(offset.layout.cut, 8);
  assert.equal(offset.layout.cells.length, 20);
  assert.equal(offset.layout.area, 100);
  assert.equal(offset.layout.cells[0].x, 87.5);
  assert.equal(offset.layout.cells[0].y, 100);
  assert.equal(offset.layout.cells[0].cut, true);

  const cross = replies.get(crossId).result;
  assert.equal(cross.isError, true);
  assert.match(cross.content[0].text, /Cross-project access denied/);

  const unknown = replies.get(unknownId).result;
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown argument in tile_layout/);

  const missing = replies.get(missingId).result.structuredContent;
  assert.match(missing.layout.error, /Area mark not found/);
  assert.equal(missing.layout.whole, 0);
  assert.equal(missing.layout.cut, 0);
  assert.equal(missing.layout.area, 0);
  assert.deepEqual(missing.layout.cells, []);

  const zero = replies.get(zeroId).result.structuredContent;
  assert.match(zero.layout.error, /positive tile/);
  assert.deepEqual(zero.layout.cells, []);

  // Read-only calls, including failed ones, never persist a revision.
  const after = store.read(p1.id);
  assert.equal(after.rev, 1);
  assert.deepEqual(after.project, p1.project);
});

test('tile_layout rejects pitched and non-area marks and stays readable after bid acceptance', { skip: SKIP_NO_AGENT }, async () => {
  const dbPath = path.join(makeTempDir(), 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const base = makeProject();
  const pitchedCondition = { ...base.conditions[0], id: 6, name: 'Roof Tile', slope: 0.5 };
  const pitchedMark = { ...base.marks[0], id: 7, condition: 6 };
  const lineMark = {
    id: 8, sheet: 1, condition: 2, kind: 'line',
    points: [{ x: 100, y: 100 }, { x: 200, y: 100 }],
    holes: [], parent: 0, area: '', text: '', repeat: 1, deduct: false, bid: 0, target: 0,
  };
  const project = makeProject({
    conditions: [base.conditions[0], pitchedCondition],
    marks: [base.marks[0], pitchedMark, lineMark],
    bids: [{ id: 4, name: 'Add Patio', kind: 'alternate', accepted: true }],
  });
  const created = store.create(project);
  const readGrant = store.issue(created.id, false, 30);

  const lines = sessionLines();
  const pitchedId = call(lines, 'tile_layout', { mark_id: 7, width: 2.5, height: 2.5 });
  const lineId = call(lines, 'tile_layout', { mark_id: 8, width: 2.5, height: 2.5 });
  const flatId = call(lines, 'tile_layout', { mark_id: 3, width: 2.5, height: 2.5 });

  const result = await runCli({ PLUMB_DB: dbPath, PLUMB_TOKEN: readGrant.token }, lines);
  assert.equal(result.code, 0, result.stderr);
  const replies = new Map(parseJsonLines(result.stdout).map((m) => [m.id, m]));

  const pitched = replies.get(pitchedId).result.structuredContent;
  assert.match(pitched.layout.error, /Pitched areas are not supported/);
  assert.deepEqual(pitched.layout.cells, []);

  const line = replies.get(lineId).result.structuredContent;
  assert.match(line.layout.error, /needs an area mark/);
  assert.deepEqual(line.layout.cells, []);

  // An accepted bid freezes agent writes, not this read-only layout.
  const flat = replies.get(flatId).result.structuredContent;
  assert.equal(flat.layout.error, '');
  assert.equal(flat.layout.whole, 16);
  assert.equal(store.read(created.id).rev, 1);
});

test('agent policy allows transform and sheet image fields and denies sheet preparation, sharing, and asset writes', { skip: SKIP_NO_AGENT }, async () => {
  const dbPath = path.join(makeTempDir(), 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const created = store.create(makeProject());
  const writeGrant = store.issue(created.id, true, 30);

  const lines = sessionLines();
  const transformId = call(lines, 'validate_action', {
    action: { op: 'transform', ids: [3], fields: { scale: '2' } },
  });
  const imageId = call(lines, 'validate_action', {
    action: {
      op: 'sheet', sheet: 1,
      fields: { deskew: '2', brightness: '110', contrast: '120', mirrorX: 'yes', mirrorY: 'no', invert: 'yes', bitonal: 'no' },
    },
  });
  const assetId = call(lines, 'validate_action', {
    action: { op: 'sheet', sheet: 1, fields: { asset: 'other-plan' } },
  });
  const replaceId = call(lines, 'validate_action', {
    action: { op: 'replace-sheet', sheet: 1, fields: { asset: 'other-plan', width: '1200', height: '840' } },
  });
  const shareScaleId = call(lines, 'validate_action', {
    action: { op: 'share-scale', sheet: 1, ids: [1] },
  });
  const shareId = call(lines, 'validate_action', { action: { op: 'share' } });
  const joinId = call(lines, 'validate_action', { action: { op: 'join' } });
  const applyReplaceId = call(lines, 'apply_action', {
    expected_rev: 1,
    request_id: 'replace-sheet-1',
    action: { op: 'replace-sheet', sheet: 1, fields: { asset: 'other-plan', width: '1200', height: '840' } },
  });

  const result = await runCli({ PLUMB_DB: dbPath, PLUMB_TOKEN: writeGrant.token }, lines);
  assert.equal(result.code, 0, result.stderr);
  const replies = new Map(parseJsonLines(result.stdout).map((m) => [m.id, m]));

  // transform is agent-permitted: policy must not deny it. Executing the
  // transform itself is plan-owned behaviour covered by the plan tests.
  const transform = replies.get(transformId).result;
  assert.ok(transform.structuredContent, JSON.stringify(transform));
  assert.equal(transform.structuredContent.policy_denied, false);
  assert.equal(transform.structuredContent.op, 'transform');
  assert.doesNotMatch(transform.structuredContent.error, /not permitted|operator-only/i);

  const image = replies.get(imageId).result.structuredContent;
  assert.equal(image.policy_denied, false);
  assert.equal(image.valid, true, image.error);

  const asset = replies.get(assetId).result.structuredContent;
  assert.equal(asset.policy_denied, true);
  assert.match(asset.error, /asset/i);

  for (const [id, label] of [[replaceId, 'replace-sheet'], [shareScaleId, 'share-scale'], [shareId, 'share'], [joinId, 'join']]) {
    const denied = replies.get(id).result.structuredContent;
    assert.equal(denied.policy_denied, true, label);
    assert.match(denied.error, /operator-only/i, label);
  }

  const applied = replies.get(applyReplaceId).result;
  assert.equal(applied.isError, true);
  assert.match(applied.content[0].text, /operator-only/i);

  // Validation and denied writes leave the stored project untouched.
  const after = store.read(created.id);
  assert.equal(after.rev, 1);
  assert.deepEqual(after.project, created.project);
});
