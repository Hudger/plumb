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
  assert.equal(tools.length, 9);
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
    'preview_takeoff',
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

async function callTool(dbPath, token, name, arguments_) {
  const lines = sessionLines();
  const id = call(lines, name, arguments_);
  const result = await runCli({ PLUMB_DB: dbPath, PLUMB_TOKEN: token }, lines);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const replies = new Map(parseJsonLines(result.stdout).map((m) => [m.id, m]));
  return replies.get(id).result;
}

test('an editing grant can create and read a viewport, not replace or remove it', {skip:SKIP_NO_AGENT}, async()=>{
  const db=path.join(makeTempDir(),'plumb.sqlite')
  const store=openStore(db)
  onTestFinished(()=>store.close())
  const {id}=store.create(makeProject())
  const {token}=store.issue(id,true,30)
  const action={op:'add-view',sheet:1,fields:{name:'Kitchen detail',pan_x:'100',pan_y:'30',zoom:'2'}}
  const create=await callTool(db,token,'apply_action',{expected_rev:1,request_id:'add-detail',action})
  assert.equal(create.structuredContent.rev,2)
  const detail=(await callTool(db,token,'inspect_project',{})).structuredContent
  assert.deepEqual(detail.views,[{id:20,name:'Kitchen detail',sheet:1,pan_x:100,pan_y:30,zoom:2}])
  for(const denied of [action,{op:'remove-view',id:20}]){
    const result=await callTool(db,token,'apply_action',{expected_rev:2,request_id:'blocked-'+denied.op,action:denied})
    assert.equal(result.isError,true)
  }
  assert.equal(store.read(id).rev,2)
})

test('linked assembly previews, applies, propagates source edits, and refuses agent detach over stdio', { skip: SKIP_NO_AGENT }, async () => {
  const dbPath = path.join(makeTempDir(), 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const base = makeProject();
  const destSheet = { ...base.sheets[0], id: 5, name: 'A102', scale: 0.05 };
  const created = store.create(makeProject({ sheets: [base.sheets[0], destSheet] }));
  const writeGrant = store.issue(created.id, true, 30);

  // Same arguments as place-assembly: destination sheet, source ids, and
  // one anchor point. The destination scale is half the source scale, so
  // the linked copy spans twice as many raw units on its sheet.
  const linkAction = { op: 'link-assembly', sheet: 5, ids: [3], points: [{ x: 300, y: 300 }] };

  const preview = (await callTool(dbPath, writeGrant.token, 'validate_action', { action: linkAction })).structuredContent;
  assert.equal(preview.valid, true, preview.error);
  assert.equal(preview.policy_denied, false);
  assert.equal(preview.op, 'link-assembly');
  assert.equal(preview.rev, 1);
  const afterPreview = store.read(created.id);
  assert.equal(afterPreview.rev, 1);
  assert.deepEqual(afterPreview.project, created.project);

  const applied = (await callTool(dbPath, writeGrant.token, 'apply_action', {
    expected_rev: 1, request_id: 'link-assembly-1', action: linkAction,
  })).structuredContent;
  assert.equal(applied.rev, 2);
  assert.equal(applied.replayed, false);
  assert.equal(applied.op, 'link-assembly');

  const linked = store.read(created.id);
  assert.equal(linked.rev, 2);
  assert.equal(linked.project.version, 2);
  assert.deepEqual(linked.project.placements, [
    { id: 20, roots: [3], sourceSheet: 1, destSheet: 5, originX: 100, originY: 100, anchorX: 300, anchorY: 300, area: '' },
  ]);
  const derived = linked.project.marks.find((m) => m.id === 20);
  assert.ok(derived, 'linked destination mark is persisted');
  assert.equal(derived.sheet, 5);
  assert.equal(derived.condition, 2);
  assert.equal(derived.kind, 'area');
  assert.equal(derived.link, 20);
  assert.equal(derived.source, 3);
  assert.deepEqual(derived.points, [
    { x: 300, y: 300 }, { x: 500, y: 300 }, { x: 500, y: 500 }, { x: 300, y: 500 },
  ]);
  const source = linked.project.marks.find((m) => m.id === 3);
  assert.equal(source.sheet, 1);
  assert.equal(source.link ?? 0, 0);
  assert.equal(source.source ?? 0, 0);
  assert.deepEqual(source.points, base.marks[0].points);

  // A fresh stdio session reads the linked copy back from the store.
  const lines = sessionLines();
  const destId = call(lines, 'inspect_marks', { sheet: 5 });
  const srcId = call(lines, 'inspect_marks', { sheet: 1 });
  const readResult = await runCli({ PLUMB_DB: dbPath, PLUMB_TOKEN: writeGrant.token }, lines);
  assert.equal(readResult.code, 0, readResult.stderr);
  assert.equal(readResult.stderr, '');
  const replies = new Map(parseJsonLines(readResult.stdout).map((m) => [m.id, m]));
  const destMarks = replies.get(destId).result.structuredContent;
  assert.equal(destMarks.rev, 2);
  assert.equal(destMarks.total, 1);
  assert.equal(destMarks.marks[0].id, 20);
  assert.equal(destMarks.marks[0].link, 20);
  assert.equal(destMarks.marks[0].source, 3);
  assert.deepEqual(destMarks.marks[0].points, derived.points);
  const srcMarks = replies.get(srcId).result.structuredContent;
  assert.equal(srcMarks.total, 1);
  assert.deepEqual(srcMarks.marks[0].points, base.marks[0].points);

  // Editing the canonical source moves the derived mark by the same
  // physical delta, scaled into destination raw units (x2 here).
  const moved = (await callTool(dbPath, writeGrant.token, 'apply_action', {
    expected_rev: 2, request_id: 'move-linked-source-1',
    action: { op: 'move', id: 3, ids: [3], points: [{ x: 10, y: 5 }] },
  })).structuredContent;
  assert.equal(moved.rev, 3);
  const propagated = (await callTool(dbPath, writeGrant.token, 'inspect_marks', { sheet: 5 })).structuredContent;
  assert.equal(propagated.rev, 3);
  assert.deepEqual(propagated.marks[0].points, [
    { x: 320, y: 310 }, { x: 520, y: 310 }, { x: 520, y: 510 }, { x: 320, y: 510 },
  ]);
  const afterMove = store.read(created.id);
  assert.equal(afterMove.project.version, 2);
  assert.equal(afterMove.project.placements.length, 1);

  // Detaching the derived mark (id 20 is both the placement and its only
  // destination mark) stays operator-only for agents.
  const beforeDetach = store.read(created.id);
  const detachAction = { op: 'detach-assembly', id: 20 };
  const detachLines = sessionLines();
  const detachValidateId = call(detachLines, 'validate_action', { action: detachAction });
  const detachApplyId = call(detachLines, 'apply_action', {
    expected_rev: 3, request_id: 'detach-assembly-1', action: detachAction,
  });
  const detachResult = await runCli({ PLUMB_DB: dbPath, PLUMB_TOKEN: writeGrant.token }, detachLines);
  assert.equal(detachResult.code, 0, detachResult.stderr);
  assert.equal(detachResult.stderr, '');
  const detachReplies = new Map(parseJsonLines(detachResult.stdout).map((m) => [m.id, m]));
  const denied = detachReplies.get(detachValidateId).result.structuredContent;
  assert.equal(denied.policy_denied, true);
  assert.equal(denied.valid, false);
  assert.match(denied.error, /detach|not permitted|operator-only/i);
  const detachApply = detachReplies.get(detachApplyId).result;
  assert.equal(detachApply.isError, true);
  assert.match(detachApply.content[0].text, /detach|not permitted|operator-only/i);
  const afterDetach = store.read(created.id);
  assert.equal(afterDetach.rev, 3);
  assert.deepEqual(afterDetach.project, beforeDetach.project);
});

test('hierarchical locations roll up to parent areas over stdio without prefix spillover', { skip: SKIP_NO_AGENT }, async () => {
  const dbPath = path.join(makeTempDir(), 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const base = makeProject();
  const areaMark = (id, points) => ({ ...base.marks[0], id, points, area: '' });
  // At scale 0.1 the marks measure 100, 50 and 200 square feet.
  const created = store.create(makeProject({
    marks: [
      areaMark(3, base.marks[0].points),
      areaMark(9, [{ x: 300, y: 100 }, { x: 400, y: 100 }, { x: 400, y: 150 }, { x: 300, y: 150 }]),
      areaMark(10, [{ x: 100, y: 300 }, { x: 200, y: 300 }, { x: 200, y: 500 }, { x: 100, y: 500 }]),
    ],
  }));
  const writeGrant = store.issue(created.id, true, 30);

  const locationAction = { op: 'location', fields: { path: 'House / Floor / Storage' } };
  const locationPreview = (await callTool(dbPath, writeGrant.token, 'validate_action', { action: locationAction })).structuredContent;
  assert.equal(locationPreview.valid, true, locationPreview.error);
  assert.equal(locationPreview.policy_denied, false);
  const locationApplied = (await callTool(dbPath, writeGrant.token, 'apply_action', {
    expected_rev: 1, request_id: 'create-storage-location', action: locationAction,
  })).structuredContent;
  assert.equal(locationApplied.rev, 2);
  assert.equal(locationApplied.op, 'location');
  assert.deepEqual(store.read(created.id).project.locations, ['House / Floor / Storage']);

  // Moving a location branch stays operator-only for agents.
  const beforeMove = store.read(created.id);
  const moveAction = { op: 'move-location', fields: { from: 'House / Floor', path: 'House / Floor 2' } };
  const moveLines = sessionLines();
  const moveValidateId = call(moveLines, 'validate_action', { action: moveAction });
  const moveApplyId = call(moveLines, 'apply_action', {
    expected_rev: 2, request_id: 'move-location-1', action: moveAction,
  });
  const moveResult = await runCli({ PLUMB_DB: dbPath, PLUMB_TOKEN: writeGrant.token }, moveLines);
  assert.equal(moveResult.code, 0, moveResult.stderr);
  assert.equal(moveResult.stderr, '');
  const moveReplies = new Map(parseJsonLines(moveResult.stdout).map((m) => [m.id, m]));
  const moveDenied = moveReplies.get(moveValidateId).result.structuredContent;
  assert.equal(moveDenied.policy_denied, true);
  assert.equal(moveDenied.valid, false);
  assert.match(moveDenied.error, /move-location|not permitted|operator-only/i);
  const moveApply = moveReplies.get(moveApplyId).result;
  assert.equal(moveApply.isError, true);
  assert.match(moveApply.content[0].text, /move-location|not permitted|operator-only/i);
  const afterMoveDenied = store.read(created.id);
  assert.equal(afterMoveDenied.rev, 2);
  assert.deepEqual(afterMoveDenied.project, beforeMove.project);

  const assigns = [
    [3, 'House / Floor / Kitchen', 'assign-kitchen', 2, 3],
    [9, 'House / Floor / Study', 'assign-study', 3, 4],
    [10, 'House / Floor 2 / Study', 'assign-study-floor-2', 4, 5],
  ];
  for (const [markId, areaPath, requestId, expectedRev, rev] of assigns) {
    const applied = (await callTool(dbPath, writeGrant.token, 'apply_action', {
      expected_rev: expectedRev, request_id: requestId,
      action: { op: 'assign', id: markId, ids: [markId], fields: { area: areaPath } },
    })).structuredContent;
    assert.equal(applied.rev, rev);
    assert.equal(applied.op, 'assign');
    assert.equal(applied.replayed, false);
  }

  const lines = sessionLines();
  const projectCallId = call(lines, 'inspect_project', {});
  const floorMarksId = call(lines, 'inspect_marks', { area: 'House / Floor' });
  const kitchenMarksId = call(lines, 'inspect_marks', { area: 'House / Floor / Kitchen' });
  const floor2MarksId = call(lines, 'inspect_marks', { area: 'House / Floor 2' });
  const houseMarksId = call(lines, 'inspect_marks', { area: 'House' });
  const floorEstimateId = call(lines, 'read_estimate', { sheet: 0, bid: 0, area: 'House / Floor' });
  const kitchenEstimateId = call(lines, 'read_estimate', { sheet: 0, bid: 0, area: 'House / Floor / Kitchen' });
  const floor2EstimateId = call(lines, 'read_estimate', { sheet: 0, bid: 0, area: 'House / Floor 2' });
  const houseEstimateId = call(lines, 'read_estimate', { sheet: 0, bid: 0, area: 'House' });
  const csvId = call(lines, 'export_csv', { sheet: 0, bid: 0, area: 'House / Floor' });
  const workbookId = call(lines, 'export_workbook', { sheet: 1, bid: 0, area: 'House / Floor' });
  const result = await runCli({ PLUMB_DB: dbPath, PLUMB_TOKEN: writeGrant.token }, lines);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const replies = new Map(parseJsonLines(result.stdout).map((m) => [m.id, m]));
  const out = (id) => replies.get(id).result.structuredContent;

  const inspected = out(projectCallId);
  assert.equal(inspected.rev, 5);
  for (const location of [
    'House', 'House / Floor', 'House / Floor / Kitchen', 'House / Floor / Study',
    'House / Floor / Storage', 'House / Floor 2', 'House / Floor 2 / Study',
  ]) {
    assert.ok(inspected.locations.includes(location), location);
  }

  const floorMarks = out(floorMarksId);
  assert.equal(floorMarks.total, 2);
  assert.deepEqual(floorMarks.marks.map((m) => m.id), [3, 9]);
  assert.deepEqual(floorMarks.marks.map((m) => m.area), ['House / Floor / Kitchen', 'House / Floor / Study']);
  assert.deepEqual(out(kitchenMarksId).marks.map((m) => m.id), [3]);
  assert.deepEqual(out(floor2MarksId).marks.map((m) => m.id), [10]);
  const houseMarks = out(houseMarksId);
  assert.equal(houseMarks.total, 3);
  assert.deepEqual(houseMarks.marks.map((m) => m.id), [3, 9, 10]);

  const floorEstimate = out(floorEstimateId);
  assert.equal(floorEstimate.rev, 5);
  assert.equal(floorEstimate.area, 'House / Floor');
  assert.deepEqual(floorEstimate.report.readings.map((r) => r.mark), [3, 9]);
  assert.deepEqual(floorEstimate.report.readings.map((r) => Math.round(r.qty)), [100, 50]);
  assert.equal(floorEstimate.report.lines.length, 1);
  assert.equal(floorEstimate.report.lines[0].qty, 150);
  assert.deepEqual(floorEstimate.report.lines[0].marks, [3, 9]);
  assert.equal(floorEstimate.report.total, 151470);

  const kitchenEstimate = out(kitchenEstimateId);
  assert.deepEqual(kitchenEstimate.report.readings.map((r) => r.mark), [3]);
  assert.equal(kitchenEstimate.report.lines[0].qty, 100);
  assert.equal(kitchenEstimate.report.total, 100980);

  const floor2Estimate = out(floor2EstimateId);
  assert.deepEqual(floor2Estimate.report.readings.map((r) => r.mark), [10]);
  assert.equal(floor2Estimate.report.lines[0].qty, 200);
  assert.equal(floor2Estimate.report.total, 201960);

  const houseEstimate = out(houseEstimateId);
  assert.deepEqual(houseEstimate.report.readings.map((r) => r.mark), [3, 9, 10]);
  assert.equal(houseEstimate.report.total, floorEstimate.report.total + floor2Estimate.report.total);

  const csv = out(csvId).csv;
  assert.match(csv, /Floor Tile/);
  assert.match(csv, /150,165/);
  assert.match(csv, /3 9/);
  assert.match(csv, /\$1,514\.70/);
  assert.doesNotMatch(csv, /\$3,534\.30/);

  const book = out(workbookId);
  assert.match(book.scope, /House \/ Floor/);
  assert.doesNotMatch(book.scope, /Floor 2/);
  assert.match(book.xml, /Floor Tile/);
  assert.match(book.xml, /150/);
  assert.doesNotMatch(book.xml, /\$3,534\.30/);

  const after = store.read(created.id);
  assert.equal(after.rev, 5);
  assert.deepEqual(after.project.marks.map((m) => m.area), assigns.map((a) => a[1]));
  assert.ok(after.project.locations.includes('House / Floor / Storage'));
});
