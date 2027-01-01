import { test, onTestFinished } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { engine } from "../platform/engine.mjs";
import { search } from "../desktop/search.mjs";

const require = createRequire(import.meta.url);
const { openStore } = require("../desktop/store.cjs");

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const WASM_PATH = path.join(REPO_ROOT, "target", "plumb.wasm");
const run = engine(fs.readFileSync(WASM_PATH));

function openTestStore() {
  const root = os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, "plumb-search-"));
  const store = openStore(path.join(dir, "plumb.sqlite"));
  onTestFinished(() => store.close());
  return store;
}

function makePng(width, height, draw) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d", { alpha: false });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  if (draw) draw(ctx);
  const buffer = canvas.toBuffer("image/png");
  canvas.width = 0;
  canvas.height = 0;
  return "data:image/png;base64," + buffer.toString("base64");
}

function makeSheet(overrides = {}) {
  return {
    id: 1,
    name: "A101",
    asset: "sheet-a",
    width: 1200,
    height: 840,
    ppi: 100,
    scale: 0,
    verified: false,
    folder: "",
    repeat: 1,
    rotation: 0,
    deskew: 0,
    mirrorX: false,
    mirrorY: false,
    brightness: 100,
    contrast: 100,
    invert: false,
    bitonal: false,
    overlay: 0,
    dx: 0,
    dy: 0,
    zoom: 1,
    angle: 0,
    ...overrides,
  };
}

function makeProject(overrides = {}) {
  return {
    version: 1,
    next: 10,
    name: "Synthetic Takeoff",
    client: "",
    number: "",
    due: "",
    estimator: "",
    notes: "",
    status: "Bidding",
    unit: "ft",
    locked: false,
    markup: 0,
    tax: 0,
    sheets: [],
    conditions: [],
    marks: [],
    bids: [],
    ...overrides,
  };
}

const GLYPH = [
  [1, 0],
  [2, 0],
  [3, 0],
  [0, 1],
  [4, 1],
  [0, 2],
  [2, 2],
  [4, 2],
  [0, 3],
  [4, 3],
  [1, 4],
  [2, 4],
  [3, 4],
];

function drawGlyph(ctx, ox, oy) {
  ctx.fillStyle = "#000000";
  for (const [dx, dy] of GLYPH) ctx.fillRect(ox + dx, oy + dy, 1, 1);
}

test("detail callouts are unique, internal and read-only until reviewed", async () => {
  const store = openTestStore();
  const src = makePng(8, 8);
  const sheets = ["A101", "A501 · Wall section", "S102 First", "S102 Revised"]
    .map((name,i) => makeSheet({name,id:i+1,asset:`page-${i}`}));
  const assets = Object.fromEntries(sheets.map(s => [s.asset, {src}]));
  assets["page-0"].words = ["A101","2/A501","A501","S102","https://example.org/A501","A5010","A501"]
    .map((text,i) => ({text,x:[10,30,31,50,60,80,2000][i],y:40,w:24,h:10}));
  const {id,rev} = store.create(makeProject({sheets}),assets);
  const req = {op:"detail-links",id,rev,sheet:1};
  const {hits} = await search({store,run},req);
  assert.deepEqual(hits,[{sheet:1,target:2,name:"A501",points:[{x:42,y:45}]}]);
  assert.equal(store.read(id).rev,rev);
  assert.equal(store.read(id).project.marks.length,0);
  await assert.rejects(search({store,run},{...req,rev:rev+1}),/Stale/);
  await assert.rejects(search({store,run},{...req,sheet:2}),/positioned PDF text/);
});

test("find searches PDF word boxes across sheets in original page coordinates", async () => {
  const store = openTestStore();
  const png = makePng(8, 8);
  const project = makeProject({
    next: 10,
    sheets: [
      makeSheet({ id: 1, name: "A101", asset: "sheet-a", width: 1200, height: 840 }),
      makeSheet({ id: 2, name: "A102", asset: "sheet-b", width: 1200, height: 840 }),
    ],
  });
  const created = store.create(project, {
    "sheet-a": {
      src: png,
      words: [
        { text: "Kitchen", x: 10, y: 20, w: 40, h: 12 },
        { text: "Island", x: 52, y: 20, w: 30, h: 12 },
        { text: "Dining", x: 100, y: 200, w: 30, h: 10 },
      ],
      text: "Kitchen Island\nDining",
    },
    "sheet-b": {
      src: png,
      words: [{ text: "Kitchen", x: 300, y: 400, w: 50, h: 14 }],
      text: "Kitchen",
    },
  });

  const phrase = await search(
    { store, run },
    { op: "find", id: created.id, rev: created.rev, sheet: 0, argument: "kitchen island" },
  );
  assert.equal(phrase.hits.length, 1);
  assert.equal(phrase.hits[0].sheet, 1);
  assert.equal(phrase.hits[0].name, "A101");
  assert.deepEqual(phrase.hits[0].points, [
    { x: 10, y: 20 },
    { x: 82, y: 20 },
    { x: 82, y: 32 },
    { x: 10, y: 32 },
  ]);
  assert.match(phrase.status, /1 result/);

  const all = await search(
    { store, run },
    { op: "find", id: created.id, rev: created.rev, sheet: 0, argument: "KITCHEN" },
  );
  assert.deepEqual(all.hits.map((hit) => hit.sheet), [1, 2]);
  assert.deepEqual(all.hits[1].points, [
    { x: 300, y: 400 },
    { x: 350, y: 400 },
    { x: 350, y: 414 },
    { x: 300, y: 414 },
  ]);

  const only = await search(
    { store, run },
    { op: "find", id: created.id, rev: created.rev, sheet: 2, argument: "kitchen" },
  );
  assert.equal(only.hits.length, 1);
  assert.equal(only.hits[0].sheet, 2);

  const byName = await search(
    { store, run },
    { op: "find", id: created.id, rev: created.rev, sheet: 0, argument: "A102" },
  );
  assert.equal(byName.hits.length, 1);
  assert.equal(byName.hits[0].sheet, 2);
  assert.deepEqual(byName.hits[0].points, []);
});

test("search rejects stale revisions", async () => {
  const store = openTestStore();
  const png = makePng(8, 8);
  const project = makeProject({
    next: 5,
    sheets: [makeSheet({ id: 1, name: "A101", asset: "sheet-a" })],
  });
  const created = store.create(project, {
    "sheet-a": {
      src: png,
      words: [{ text: "Kitchen", x: 1, y: 2, w: 3, h: 4 }],
      text: "Kitchen",
    },
  });

  await assert.rejects(
    () =>
      search(
        { store, run },
        { op: "find", id: created.id, rev: created.rev + 1, sheet: 0, argument: "kitchen" },
      ),
    /stale/i,
  );
  const saved = store.save(created.id, created.rev, project, {});
  assert.equal(saved.rev, 2);
  await assert.rejects(
    () =>
      search(
        { store, run },
        { op: "find", id: created.id, rev: 1, sheet: 0, argument: "kitchen" },
      ),
    /stale/i,
  );
  const current = await search(
    { store, run },
    { op: "find", id: created.id, rev: 2, sheet: 0, argument: "kitchen" },
  );
  assert.equal(current.hits.length, 1);
});

test("find enforces bounded query and result caps", async () => {
  const store = openTestStore();
  const png = makePng(8, 8);
  const words = Array.from({ length: 510 }, (_, i) => ({
    text: "chair",
    x: i,
    y: 10,
    w: 5,
    h: 5,
  }));
  const project = makeProject({
    next: 5,
    sheets: [makeSheet({ id: 1, name: "A101", asset: "sheet-a" })],
  });
  const created = store.create(project, {
    "sheet-a": { src: png, words, text: "chair" },
  });

  await assert.rejects(
    () =>
      search(
        { store, run },
        {
          op: "find",
          id: created.id,
          rev: created.rev,
          sheet: 0,
          argument: "a".repeat(513),
        },
      ),
    /too long/i,
  );
  const result = await search(
    { store, run },
    { op: "find", id: created.id, rev: created.rev, sheet: 0, argument: "chair" },
  );
  assert.equal(result.hits.length, 500);
  assert.match(result.status, /^First 500 results\./);
  assert.ok(result.hits.every((hit) => hit.points.length === 4));
});

test("symbols matches repeated glyphs at page scale and never applies counts", async () => {
  const store = openTestStore();
  const src = makePng(400, 240, (ctx) => {
    drawGlyph(ctx, 40, 40);
    drawGlyph(ctx, 160, 60);
    drawGlyph(ctx, 280, 160);
  });
  const project = makeProject({
    next: 5,
    sheets: [
      makeSheet({ id: 1, name: "A101", asset: "sheet-a", width: 200, height: 120 }),
    ],
  });
  const created = store.create(project, {
    "sheet-a": { src, words: [], text: "" },
  });

  const result = await search(
    { store, run },
    {
      op: "symbols",
      id: created.id,
      rev: created.rev,
      sheet: 1,
      action: { op: "symbols", points: [{ x: 20, y: 20 }, { x: 22.5, y: 22.5 }] },
    },
  );
  assert.equal(result.hits.length, 3);
  assert.ok(
    result.hits.every(
      (hit) => hit.sheet === 1 && hit.name === "A101" && hit.points.length === 1,
    ),
  );
  const centers = result.hits
    .map((hit) => hit.points[0])
    .sort((a, b) => a.x - b.x || a.y - b.y);
  assert.deepEqual(centers, [
    { x: 21.25, y: 21.25 },
    { x: 81.25, y: 31.25 },
    { x: 141.25, y: 81.25 },
  ]);
  assert.match(result.status, /Review/);

  const after = store.read(created.id);
  assert.equal(after.rev, 1);
  assert.equal(after.project.marks.length, 0);

  await assert.rejects(
    () =>
      search(
        { store, run },
        {
          op: "symbols",
          id: created.id,
          rev: created.rev,
          sheet: 1,
          action: { op: "symbols", points: [{ x: 20, y: 20 }] },
        },
      ),
    /symbol region/i,
  );
});

test("suggest-sheet reads title, scale and links from stored PDF text", async () => {
  const store = openTestStore();
  const png = makePng(8, 8);
  const text = [
    "SHEET NO: A101",
    "SHEET TITLE: GROUND FLOOR PLAN",
    'SCALE: 1/4" = 1\'-0"',
    "SEE A501 AND S-201. A501 IS A DETAIL.",
  ].join("\n");
  const project = makeProject({
    next: 5,
    unit: "ft",
    sheets: [makeSheet({ id: 1, name: "Sheet 1", asset: "sheet-a", ppi: 96 })],
  });
  const created = store.create(project, {
    "sheet-a": { src: png, words: [], text },
  });

  const result = await search(
    { store, run },
    { op: "suggest-sheet", id: created.id, rev: created.rev, sheet: 1, argument: "" },
  );
  assert.equal(result.suggestion.name, "A101 · GROUND FLOOR PLAN");
  assert.ok(Math.abs(result.suggestion.scale - 4 / 96) < 1e-9);
  assert.equal(result.suggestion.label, '1/4" = 1\'-0"');
  assert.deepEqual(result.suggestion.links, ["A501", "S-201"]);
  assert.match(result.status, /Review before saving/);
  assert.equal(store.read(created.id).rev, 1);
});

test("suggest-sheet rejects sheets without searchable text", async () => {
  const store = openTestStore();
  const png = makePng(8, 8);
  const project = makeProject({
    next: 5,
    sheets: [makeSheet({ id: 1, name: "Sheet 1", asset: "sheet-a" })],
  });
  const created = store.create(project, {
    "sheet-a": { src: png, words: [], text: "" },
  });

  await assert.rejects(
    () =>
      search(
        { store, run },
        { op: "suggest-sheet", id: created.id, rev: created.rev, sheet: 1, argument: "" },
      ),
    /No searchable text/i,
  );
});
