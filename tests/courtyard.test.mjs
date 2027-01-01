import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { engine } from '../platform/engine.mjs'
import { openStore } from '../desktop/store.cjs'
import { courtyard } from './fixtures/courtyard.mjs'
import { ALDER, BIRCH, maxOffset } from './fixtures/control-points.mjs'

const run = engine(readFileSync(new URL('../target/plumb.wasm', import.meta.url)))
const bundle = courtyard()
const project = bundle.project
const assets = bundle.assets
const expected = bundle.expected
const question = bundle.question

const FT = 0.05

function polygonFt2(pts) {
  let twice = 0
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % pts.length]
    twice += a[0] * b[1] - b[0] * a[1]
  }
  return Math.abs(twice) / 2 * FT * FT
}

function polylineFt(pts) {
  let sum = 0
  for (let i = 1; i < pts.length; i++) sum += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])
  return sum * FT
}

function measuredProject() {
  const copy = JSON.parse(JSON.stringify(project))
  let id = copy.next
  const mark = (sheet, condition, kind, pts, holes) => ({
    id: id++,
    sheet: sheet,
    condition: condition,
    kind: kind,
    points: pts.map((p) => ({ x: p[0], y: p[1] })),
    holes: (holes || []).map((h) => h.map((p) => ({ x: p[0], y: p[1] }))),
    parent: 0,
    area: '',
    text: '',
    repeat: 1,
    deduct: false,
    bid: 0,
    target: 0,
    link: 0,
    source: 0,
  })
  const marks = []
  marks.push(mark(1, 3, 'area', ALDER.patio, [ALDER.island]))
  marks.push(mark(1, 4, 'line', ALDER.edging))
  for (const t of ALDER.trees) marks.push(mark(1, 5, 'count', [t]))
  marks.push(mark(2, 3, 'area', BIRCH.patio))
  marks.push(mark(2, 4, 'line', BIRCH.edging))
  for (const t of BIRCH.trees) marks.push(mark(2, 5, 'count', [t]))
  copy.marks = marks
  copy.next = id
  return copy
}

function reportFor(sheetId) {
  const out = run({ project: measuredProject(), view: { tab: 'takeoff', sheet: sheetId } })
  assert.equal(out.error, '')
  return out.report
}

test('bundled project is unmarked, verified, and carries the preset conditions', () => {
  assert.deepEqual(Object.keys(bundle).sort(), ['assets', 'expected', 'project', 'question'])
  assert.equal(project.unit, 'ft')
  assert.equal(project.markup, 0)
  assert.equal(project.tax, 0)
  assert.deepEqual(project.marks, [])
  assert.deepEqual(project.sheets.map((s) => s.id), [1, 2])
  for (const sheet of project.sheets) {
    assert.equal(sheet.width, 1440)
    assert.equal(sheet.height, 960)
    assert.equal(sheet.scale, 0.05)
    assert.equal(sheet.verified, true)
    assert.ok(assets[sheet.asset], 'asset present for sheet ' + sheet.id)
  }
  assert.deepEqual(
    project.conditions.map((c) => [c.id, c.name, c.kind, c.waste, c.material, c.labor, c.sub]),
    [
      [3, 'Paving', 'area', 5, 500, 200, 0],
      [4, 'Edging', 'line', 0, 300, 100, 0],
      [5, 'Tree', 'count', 0, 12000, 3000, 0],
    ],
  )
  // No truth leaks into the payload: no marks, no cent totals in project JSON.
  const serialized = JSON.stringify(project)
  for (const total of [415950, 534200, 950150]) assert.ok(!serialized.includes(String(total)))
})

test('assets are host-bundle PNGs at 1440x960, keyed by sheet asset', () => {
  const srcs = []
  for (const sheet of project.sheets) {
    const asset = assets[sheet.asset]
    assert.deepEqual(Object.keys(asset).sort(), ['src', 'text', 'words'])
    assert.equal(asset.text, '')
    assert.deepEqual(asset.words, [])
    assert.ok(asset.src.startsWith('data:image/png;base64,'))
    const bytes = Buffer.from(asset.src.split(',')[1], 'base64')
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    assert.equal(bytes.readUInt32BE(16), 1440)
    assert.equal(bytes.readUInt32BE(20), 960)
    assert.ok(bytes.length > 50000, 'png carries real linework, not a blank')
    srcs.push(asset.src)
  }
  assert.notEqual(srcs[0], srcs[1])
})

test('question asks in ordinary language with no digits or answers', () => {
  assert.ok(!/\d/.test(question), 'no coordinate or quantity hints')
  assert.match(question, /square feet/)
  assert.match(question, /linear feet/)
  assert.match(question, /tree count/)
  assert.match(question, /edging/)
  assert.match(question, /paving/)
})

test('manual coordinates reproduce the expected quantities and arithmetic', () => {
  const alderTruth = {
    Paving: polygonFt2(ALDER.patio) - polygonFt2(ALDER.island),
    Edging: polylineFt(ALDER.edging),
    Tree: ALDER.trees.length,
  }
  const birchTruth = {
    Paving: polygonFt2(BIRCH.patio),
    Edging: polylineFt(BIRCH.edging),
    Tree: BIRCH.trees.length,
  }
  const truths = [alderTruth, birchTruth]
  expected.sheets.forEach((sheetTruth, i) => {
    assert.equal(sheetTruth.sheet, project.sheets[i].id)
    assert.equal(sheetTruth.asset, project.sheets[i].asset)
    let lineSum = 0
    for (const name of ['Paving', 'Edging', 'Tree']) {
      const line = sheetTruth.lines[name]
      assert.ok(Math.abs(line.qty - truths[i][name]) < 1e-6, name + ' qty sheet ' + sheetTruth.sheet)
      assert.equal(line.total, line.material + line.labor + line.sub)
      lineSum += line.total
    }
    assert.equal(sheetTruth.lines.Paving.order, sheetTruth.lines.Paving.qty * 1.05)
    assert.equal(sheetTruth.lines.Edging.order, sheetTruth.lines.Edging.qty)
    assert.equal(sheetTruth.lines.Tree.order, sheetTruth.lines.Tree.qty)
    assert.equal(sheetTruth.totalCents, lineSum)
  })
  assert.equal(expected.totalCents, expected.sheets[0].totalCents + expected.sheets[1].totalCents)
  // Distinct, unrelated extents; tree symbols within the briefed range.
  assert.notEqual(expected.sheets[0].lines.Paving.qty, expected.sheets[1].lines.Paving.qty)
  assert.notEqual(expected.sheets[0].lines.Edging.qty, expected.sheets[1].lines.Edging.qty)
  const treeTotal = expected.sheets[0].lines.Tree.qty + expected.sheets[1].lines.Tree.qty
  assert.ok(treeTotal >= 8 && treeTotal <= 15)
})

test('an offset bend fails the placement check even with the same total length',()=>{
  const p=measuredProject()
  assert.equal(maxOffset(p),0)
  const m=p.marks.find(m=>m.sheet===2 && m.kind==='line')
  m.points[1].x+=10
  m.points[2].x+=10
  assert.equal(polylineFt(m.points.map(({x,y})=>[x,y])),polylineFt(BIRCH.edging))
  assert.equal(maxOffset(p),0.5)
})

test('the wasm engine validates the unmarked project', () => {
  const out = run({ project: project })
  assert.equal(out.error, '')
  assert.deepEqual(out.project.marks, [])
  assert.equal(out.project.sheets.length, 2)
})

test('wasm pricing from manual marks matches expected truth on each sheet', () => {
  for (const sheetTruth of expected.sheets) {
    const report = reportFor(sheetTruth.sheet)
    assert.deepEqual(report.issues, [])
    for (const reading of report.readings) assert.equal(reading.warning, '')
    assert.equal(report.lines.length, 3)
    for (const name of ['Paving', 'Edging', 'Tree']) {
      const truth = sheetTruth.lines[name]
      const line = report.lines.find((l) => l.condition === truth.condition)
      assert.ok(line, name + ' line present')
      assert.equal(line.unit, truth.unit)
      assert.ok(Math.abs(line.qty - truth.qty) < 1e-6, name + ' qty')
      assert.ok(Math.abs(line.order - truth.order) < 1e-6, name + ' order')
      assert.equal(line.material, truth.material)
      assert.equal(line.labor, truth.labor)
      assert.equal(line.sub, truth.sub)
      assert.equal(line.total, truth.total)
    }
    assert.equal(report.total, sheetTruth.totalCents)
  }
})

test('wasm combined total matches the project total', () => {
  const report = reportFor(0)
  assert.equal(report.total, expected.totalCents)
})

test('the host store round-trips the bundle without touching the project', () => {
  const userData = mkdtempSync(join(tmpdir(), 'plumb-courtyard-'))
  const store = openStore(join(userData, 'plumb.sqlite'))
  try {
    const created = store.create(project, assets)
    const saved = store.read(created.id)
    assert.deepEqual(saved.project.marks, [])
    for (const sheet of project.sheets) {
      const asset = store.asset(created.id, sheet.asset)
      assert.ok(asset, 'stored asset for ' + sheet.asset)
      assert.equal(asset.src, assets[sheet.asset].src)
      assert.equal(asset.text, '')
      assert.deepEqual(asset.words, [])
    }
  } finally {
    store.close()
  }
})
