import { createCanvas } from '@napi-rs/canvas'

// Two original, fictional, unmarked landscape plans for full-takeoff harness
// tests. Everything is drawn in memory: courtyard() returns data-URL PNGs and
// writes nothing to disk. The drawings carry no quantities; the independent
// truth lives only in the returned expected object (never in the project
// or the question).

const SCALE = 0.05
const W = 1440
const H = 960
const ASSET_ALDER = 'courtyard-alder-plan'
const ASSET_BIRCH = 'courtyard-birch-plan'

const INK = '#26332a'
const PAPER = '#fdfdf8'
const LAWN = '#eef1e4'
const BED = '#dde6c9'
const PLANTING = '#ccd9b4'
const PAVE = '#ddd7c8'
const JOINT = '#bdb49e'
const HOUSE_FILL = '#e8e9e5'
const DIM = '#54687a'
const EXT = '#9db0bd'
const EDGE_BROWN = '#8a5a2b'
const EDGE_DARK = '#6b4423'
const GREY = '#68766a'

const LOT = [[150, 130], [1160, 130], [1160, 815], [150, 815]]

// Alder Court: L-shaped patio, rectangular planting island inside the top
// arm, one stepped edging run along the south planting bed. 5 trees.
const ALDER = {
  patio: [[330, 235], [930, 235], [930, 475], [670, 475], [670, 635], [330, 635]],
  island: [[560, 325], [760, 325], [760, 425], [560, 425]],
  edging: [[230, 705], [680, 705], [680, 745], [1070, 745]],
  bed: [[230, 705], [680, 705], [680, 745], [1070, 745], [1070, 815], [230, 815]],
  trees: [[990, 170, 26], [1090, 300, 32], [1110, 500, 28], [1080, 690, 34], [250, 650, 24]],
  islandShrubs: [[585, 350], [735, 350], [585, 400], [735, 400]],
  bedShrubs: [270, 340, 410, 480, 550, 620, 690, 760, 830, 900, 970].map((x) => [x, 782]),
}

const BIRCH = {
  patio: [[300, 240], [980, 240], [980, 640], [720, 640], [720, 520], [480, 520], [480, 640], [300, 640]],
  court: [[480, 520], [720, 520], [720, 640], [480, 640]],
  edging: [[230, 705], [540, 705], [540, 735], [830, 735], [830, 765], [1090, 765]],
  bed: [[230, 705], [540, 705], [540, 735], [830, 735], [830, 765], [1090, 765], [1090, 815], [230, 815]],
  trees: [[600, 580, 30], [1065, 205, 25], [1065, 385, 28], [1065, 565, 25], [225, 575, 30]],
  courtShrubs: [[505, 545], [695, 545], [505, 615], [695, 615]],
  bedShrubs: [270, 340, 410, 480, 550, 620, 690, 760, 830, 900, 970, 1040].map((x) => [x, 792]),
}

function trace(c, pts) {
  c.beginPath()
  pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)))
  c.closePath()
}

function strokeSegs(c, segs, style, lw) {
  c.save()
  c.strokeStyle = style
  c.lineWidth = lw
  c.beginPath()
  for (const [x1, y1, x2, y2] of segs) { c.moveTo(x1, y1); c.lineTo(x2, y2) }
  c.stroke()
  c.restore()
}

function text(c, str, x, y, o = {}) {
  const { size = 16, weight = 400, color = INK, align = 'center', halo = false, angle = 0, spacing = 0 } = o
  c.save()
  c.translate(x, y)
  if (angle) c.rotate(angle)
  c.font = weight + ' ' + size + 'px sans-serif'
  try { c.letterSpacing = spacing ? spacing + 'px' : '0px' } catch {}
  c.textAlign = align
  c.textBaseline = 'middle'
  if (halo) {
    const w = c.measureText(str).width + spacing * str.length + 14
    c.fillStyle = 'rgba(253,253,248,0.92)'
    c.fillRect(align === 'left' ? -7 : -w / 2, -size * 0.8, w, size * 1.6)
  }
  c.fillStyle = color
  c.fillText(str, 0, 0)
  c.restore()
}

function fmtDim(px) {
  const inches = Math.round(px * SCALE * 12)
  const ft = Math.trunc(inches / 12)
  return ft + "'-" + (inches - ft * 12) + '"'
}

function tick(c, x, y) {
  c.save()
  c.strokeStyle = DIM
  c.lineWidth = 2.6
  c.beginPath()
  c.moveTo(x - 5, y + 5)
  c.lineTo(x + 5, y - 5)
  c.stroke()
  c.restore()
}

function dimH(c, x1, x2, y) {
  c.save()
  c.strokeStyle = DIM
  c.lineWidth = 1.8
  c.beginPath(); c.moveTo(x1, y); c.lineTo(x2, y); c.stroke()
  c.restore()
  tick(c, x1, y); tick(c, x2, y)
  text(c, fmtDim(x2 - x1), (x1 + x2) / 2, y - 14, { size: 17, weight: 600, color: DIM, halo: true })
}

function dimHChain(c, xs, y) {
  c.save()
  c.strokeStyle = DIM
  c.lineWidth = 1.8
  c.beginPath(); c.moveTo(xs[0], y); c.lineTo(xs[xs.length - 1], y); c.stroke()
  c.restore()
  for (const x of xs) tick(c, x, y)
  for (let i = 0; i + 1 < xs.length; i++) {
    text(c, fmtDim(xs[i + 1] - xs[i]), (xs[i] + xs[i + 1]) / 2, y - 14, { size: 17, weight: 600, color: DIM, halo: true })
  }
}

function dimV(c, y1, y2, x, labelX) {
  c.save()
  c.strokeStyle = DIM
  c.lineWidth = 1.8
  c.beginPath(); c.moveTo(x, y1); c.lineTo(x, y2); c.stroke()
  c.restore()
  tick(c, x, y1); tick(c, x, y2)
  text(c, fmtDim(y2 - y1), labelX, (y1 + y2) / 2, { size: 17, weight: 600, color: DIM, halo: true, angle: -Math.PI / 2 })
}

function exts(c, segs) { strokeSegs(c, segs, EXT, 1.2) }

function pavingFill(c, pts) {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1])
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys)
  c.save()
  trace(c, pts)
  c.clip()
  c.fillStyle = PAVE
  c.fillRect(x0, y0, x1 - x0, y1 - y0)
  c.strokeStyle = JOINT
  c.lineWidth = 1.4
  c.beginPath()
  for (let x = Math.ceil(x0 / 40) * 40; x < x1; x += 40) { c.moveTo(x, y0); c.lineTo(x, y1) }
  for (let y = Math.ceil(y0 / 40) * 40; y < y1; y += 40) { c.moveTo(x0, y); c.lineTo(x1, y) }
  c.stroke()
  c.restore()
  trace(c, pts)
  c.strokeStyle = INK
  c.lineWidth = 3
  c.stroke()
}

function tree(c, x, y, r) {
  c.save()
  c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2)
  c.fillStyle = 'rgba(127,160,107,0.5)'
  c.fill()
  c.strokeStyle = '#4c6b3c'
  c.lineWidth = 2.5
  c.stroke()
  c.beginPath(); c.arc(x + r * 0.16, y - r * 0.14, r * 0.62, 0, Math.PI * 2)
  c.globalAlpha = 0.7
  c.lineWidth = 1.6
  c.stroke()
  c.globalAlpha = 1
  c.strokeStyle = '#5d7d4a'
  c.lineWidth = 2
  c.beginPath()
  for (const a of [-2.6, -1.7, -0.7, 0.3, 1.2, 2.1]) {
    c.moveTo(x, y)
    c.lineTo(x + Math.cos(a) * r * 0.66, y + Math.sin(a) * r * 0.66)
  }
  c.stroke()
  c.beginPath(); c.arc(x, y, 3, 0, Math.PI * 2)
  c.fillStyle = '#6b4a2f'
  c.fill()
  c.restore()
}

function shrub(c, x, y, r = 10) {
  c.save()
  c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2)
  c.fillStyle = '#a9c096'
  c.fill()
  c.strokeStyle = '#61794e'
  c.lineWidth = 1.7
  c.stroke()
  c.beginPath(); c.arc(x, y, r * 0.55, 0, Math.PI * 2)
  c.globalAlpha = 0.65
  c.lineWidth = 1.2
  c.stroke()
  c.restore()
}

function edgingRun(c, pts) {
  const path = () => {
    c.beginPath()
    pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)))
  }
  c.save()
  path(); c.strokeStyle = PAPER; c.lineWidth = 9; c.lineJoin = 'miter'; c.stroke()
  path(); c.strokeStyle = EDGE_BROWN; c.lineWidth = 4.5; c.lineJoin = 'miter'; c.stroke()
  c.strokeStyle = EDGE_DARK
  c.lineWidth = 2.2
  c.beginPath()
  for (let i = 0; i + 1 < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[i + 1]
    const len = Math.hypot(x2 - x1, y2 - y1)
    const ux = (x2 - x1) / len, uy = (y2 - y1) / len
    for (let d = 14; d < len; d += 26) {
      const px = x1 + ux * d, py = y1 + uy * d
      c.moveTo(px - uy * 6.5, py + ux * 6.5)
      c.lineTo(px + uy * 6.5, py - ux * 6.5)
    }
  }
  c.stroke()
  c.restore()
}

function edgingLabel(c, str, x, y, tx, ty) {
  text(c, str, x, y, { size: 14, weight: 700, color: EDGE_DARK, spacing: 2, halo: true })
  strokeSegs(c, [[x + 34, y + 6, tx, ty]], EDGE_DARK, 1.6)
  c.save()
  c.beginPath(); c.arc(tx, ty, 3.5, 0, Math.PI * 2)
  c.fillStyle = EDGE_DARK; c.fill()
  c.restore()
}

function lot(c) {
  trace(c, LOT)
  c.fillStyle = LAWN
  c.fill()
  c.save()
  c.setLineDash([14, 9])
  c.strokeStyle = '#7d8b74'
  c.lineWidth = 2.5
  c.stroke()
  c.restore()
  c.save()
  c.fillStyle = INK
  for (const [x, y] of LOT) c.fillRect(x - 4, y - 4, 8, 8)
  c.restore()
}

function bedFill(c, pts) {
  trace(c, pts)
  c.fillStyle = BED
  c.fill()
  c.strokeStyle = '#8fa07c'
  c.lineWidth = 1.8
  c.stroke()
}

function plantingFill(c, pts) {
  trace(c, pts)
  c.fillStyle = PLANTING
  c.fill()
  c.strokeStyle = INK
  c.lineWidth = 2.5
  c.stroke()
}

function northArrow(c, cx, cy) {
  c.save()
  c.beginPath(); c.arc(cx, cy, 32, 0, Math.PI * 2)
  c.fillStyle = PAPER; c.fill()
  c.strokeStyle = INK; c.lineWidth = 2; c.stroke()
  c.beginPath()
  c.moveTo(cx, cy - 24); c.lineTo(cx - 9, cy + 12); c.lineTo(cx + 9, cy + 12); c.closePath()
  c.fillStyle = INK; c.fill()
  c.fillRect(cx - 2, cy + 10, 4, 12)
  c.restore()
  text(c, 'N', cx, cy - 46, { size: 19, weight: 700 })
}

function scaleBar(c, x, y) {
  c.save()
  for (let i = 0; i < 4; i++) {
    c.fillStyle = i % 2 ? PAPER : INK
    c.fillRect(x + i * 100, y, 100, 11)
    c.strokeStyle = INK
    c.lineWidth = 1.4
    c.strokeRect(x + i * 100, y, 100, 11)
  }
  c.restore()
  ;['0', '5', '10', '15', '20'].forEach((s, i) => {
    text(c, s, x + i * 100, y - 11, { size: 12, color: GREY })
  })
  text(c, 'FEET', x + 412, y + 6, { size: 12, weight: 600, color: GREY, align: 'left', spacing: 1 })
}

function legend(c, plantingLabel) {
  const x0 = 1180, x1 = 1392
  c.save()
  c.fillStyle = '#f8f8f2'
  c.fillRect(x0, 130, x1 - x0, 348)
  c.strokeStyle = INK; c.lineWidth = 2
  c.strokeRect(x0, 130, x1 - x0, 348)
  c.restore()
  text(c, 'LEGEND', x0 + 18, 156, { size: 16, weight: 700, align: 'left', spacing: 3 })
  const rows = [
    ['Paving', (yy) => {
      c.save(); c.fillStyle = PAVE; c.fillRect(1198, yy - 11, 46, 22)
      c.strokeStyle = JOINT; c.lineWidth = 1.3
      c.beginPath(); c.moveTo(1213, yy - 11); c.lineTo(1213, yy + 11); c.moveTo(1229, yy - 11); c.lineTo(1229, yy + 11); c.stroke()
      c.strokeStyle = INK; c.lineWidth = 1.4; c.strokeRect(1198, yy - 11, 46, 22); c.restore()
    }],
    [plantingLabel, (yy) => {
      c.save(); c.fillStyle = PLANTING; c.fillRect(1198, yy - 11, 46, 22)
      c.strokeStyle = INK; c.lineWidth = 1.4; c.strokeRect(1198, yy - 11, 46, 22); c.restore()
      shrub(c, 1221, yy, 8)
    }],
    ['Edging', (yy) => edgingRun(c, [[1198, yy], [1244, yy]])],
    ['Tree', (yy) => tree(c, 1221, yy, 11)],
    ['Shrub', (yy) => shrub(c, 1221, yy, 9)],
    ['House', (yy) => {
      c.save(); c.fillStyle = HOUSE_FILL; c.fillRect(1198, yy - 11, 46, 22)
      c.strokeStyle = INK; c.lineWidth = 1.6; c.strokeRect(1198, yy - 11, 46, 22)
      c.lineWidth = 1; c.strokeRect(1204, yy - 6, 34, 12); c.restore()
    }],
    ['Dimension', (yy) => {
      strokeSegs(c, [[1198, yy, 1244, yy]], DIM, 1.8)
      tick(c, 1202, yy); tick(c, 1240, yy)
    }],
  ]
  rows.forEach(([label, draw], i) => {
    const yy = 196 + i * 42
    draw(yy)
    text(c, label, 1258, yy, { size: 16, align: 'left' })
  })
  c.save()
  c.fillStyle = '#f8f8f2'
  c.fillRect(x0, 492, x1 - x0, 208)
  c.strokeStyle = INK; c.lineWidth = 2
  c.strokeRect(x0, 492, x1 - x0, 208)
  c.restore()
  text(c, 'NOTES', x0 + 18, 518, { size: 15, weight: 700, align: 'left', spacing: 3 })
  const notes = [
    'Dimensions: feet / inches',
    'Dashed line is the',
    'property boundary.',
    'Paving excludes planting',
    'areas cut into it.',
    'Check the scale bar',
    'before measuring.',
  ]
  notes.forEach((s, i) => text(c, s, x0 + 18, 550 + i * 22, { size: 14, align: 'left', color: '#3d4a3f' }))
  northArrow(c, 1286, 772)
}

function chrome(c, opts) {
  const code = opts.code, title = opts.title
  c.save()
  c.fillStyle = PAPER
  c.fillRect(0, 0, W, H)
  c.restore()
  text(c, 'LANDSCAPE TAKEOFF PLAN', 48, 60, { size: 13, weight: 600, color: GREY, align: 'left', spacing: 2 })
  text(c, title, 48, 90, { size: 29, weight: 700, align: 'left' })
  text(c, code, 1392, 62, { size: 25, weight: 700, align: 'right' })
  text(c, 'UNMARKED — MEASURE FROM PLAN', 1392, 92, { size: 12, weight: 600, color: GREY, align: 'right', spacing: 1 })
  strokeSegs(c, [[28, 110, 1412, 110]], INK, 2.5)
  strokeSegs(c, [[28, 842, 1412, 842]], INK, 2.5)
  text(c, title, 48, 870, { size: 20, weight: 700, align: 'left' })
  text(c, 'Landscape plan · unmarked', 48, 900, { size: 14, color: GREY, align: 'left' })
  text(c, 'SCALE BAR', 745, 862, { size: 11, weight: 600, color: GREY, spacing: 2 })
  scaleBar(c, 545, 890)
  text(c, code, 1392, 870, { size: 24, weight: 700, align: 'right' })
  text(c, 'UNMARKED PLAN', 1392, 900, { size: 13, weight: 600, color: GREY, align: 'right', spacing: 1 })
  c.save()
  c.strokeStyle = INK; c.lineWidth = 3
  c.strokeRect(28, 28, 1412 - 28, 932 - 28)
  c.restore()
}

function drawAlder(c) {
  lot(c)
  bedFill(c, ALDER.bed)
  pavingFill(c, ALDER.patio)
  plantingFill(c, ALDER.island)
  c.save()
  c.fillStyle = HOUSE_FILL
  c.fillRect(105, 130, 225, 445)
  c.strokeStyle = INK; c.lineWidth = 3
  c.strokeRect(105, 130, 225, 445)
  c.strokeStyle = '#8b958a'; c.lineWidth = 1.2
  c.strokeRect(117, 142, 201, 421)
  c.restore()
  c.save()
  c.fillStyle = PAVE; c.fillRect(326, 385, 9, 50)
  c.strokeStyle = '#5a655c'; c.lineWidth = 2
  c.beginPath(); c.moveTo(330, 435); c.lineTo(378, 435); c.stroke()
  c.lineWidth = 1.4
  c.beginPath(); c.arc(330, 435, 48, -Math.PI / 2, 0); c.stroke()
  c.restore()
  for (const y of [205, 465]) {
    c.save()
    c.fillStyle = PAPER; c.fillRect(324, y, 12, 60)
    c.strokeStyle = '#5a655c'; c.lineWidth = 1.3
    c.beginPath()
    c.moveTo(327, y + 2); c.lineTo(327, y + 58)
    c.moveTo(333, y + 2); c.lineTo(333, y + 58)
    c.stroke()
    c.restore()
  }
  text(c, 'HOUSE', 217, 352, { size: 24, weight: 700, color: '#5a655c', spacing: 3, angle: -Math.PI / 2, halo: true })
  for (const pair of ALDER.islandShrubs) shrub(c, pair[0], pair[1], 11)
  for (const pair of ALDER.bedShrubs) shrub(c, pair[0], pair[1], 10)
  edgingRun(c, ALDER.edging)
  for (const t of ALDER.trees) tree(c, t[0], t[1], t[2])
  text(c, 'PATIO', 445, 362, { size: 26, weight: 700, spacing: 4, halo: true })
  text(c, 'PLANTING', 660, 366, { size: 16, weight: 700, spacing: 1 })
  text(c, 'ISLAND', 660, 390, { size: 16, weight: 700, spacing: 1 })
  text(c, 'PLANTING BED', 310, 758, { size: 14, weight: 600, color: '#5c6e4f', spacing: 2, halo: true })
  edgingLabel(c, 'EDGING', 905, 714, 960, 745)
  exts(c, [[330, 192, 330, 235], [930, 192, 930, 235]])
  dimH(c, 330, 930, 200)
  exts(c, [[930, 235, 978, 235], [670, 475, 978, 475], [670, 635, 978, 635]])
  dimV(c, 235, 475, 968, 950)
  dimV(c, 475, 635, 968, 950)
  exts(c, [[330, 635, 330, 678], [670, 635, 670, 678]])
  dimH(c, 330, 670, 668)
  exts(c, [[670, 470, 670, 518], [930, 475, 930, 518]])
  dimH(c, 670, 930, 508)
  exts(c, [[560, 292, 560, 325], [760, 292, 760, 325]])
  dimH(c, 560, 760, 300)
  exts(c, [[760, 325, 802, 325], [760, 425, 802, 425]])
  dimV(c, 325, 425, 792, 774)
}

function drawBirch(c) {
  lot(c)
  bedFill(c, BIRCH.bed)
  pavingFill(c, BIRCH.patio)
  plantingFill(c, BIRCH.court)
  c.save()
  c.fillStyle = HOUSE_FILL
  c.fillRect(170, 140, 590, 100)
  c.strokeStyle = INK; c.lineWidth = 3
  c.strokeRect(170, 140, 590, 100)
  c.strokeStyle = '#8b958a'; c.lineWidth = 1.2
  c.strokeRect(182, 152, 566, 76)
  c.restore()
  c.save()
  c.fillStyle = PAVE; c.fillRect(500, 235, 45, 10)
  c.strokeStyle = '#5a655c'; c.lineWidth = 2
  c.beginPath(); c.moveTo(500, 240); c.lineTo(500, 195); c.stroke()
  c.lineWidth = 1.4
  c.beginPath(); c.arc(500, 240, 45, -Math.PI / 2, 0); c.stroke()
  c.restore()
  for (const x of [210, 370, 610]) {
    c.save()
    c.fillStyle = PAPER; c.fillRect(x, 234, 80, 12)
    c.strokeStyle = '#5a655c'; c.lineWidth = 1.3
    c.beginPath()
    c.moveTo(x + 2, 238); c.lineTo(x + 78, 238)
    c.moveTo(x + 2, 242); c.lineTo(x + 78, 242)
    c.stroke()
    c.restore()
  }
  text(c, 'HOUSE', 300, 190, { size: 22, weight: 700, color: '#5a655c', spacing: 3, halo: true })
  for (const pair of BIRCH.courtShrubs) shrub(c, pair[0], pair[1], 10)
  for (const pair of BIRCH.bedShrubs) shrub(c, pair[0], pair[1], 10)
  edgingRun(c, BIRCH.edging)
  for (const t of BIRCH.trees) tree(c, t[0], t[1], t[2])
  text(c, 'TERRACE', 640, 318, { size: 26, weight: 700, spacing: 4, halo: true })
  text(c, 'PLANTING COURT', 600, 624, { size: 15, weight: 700, spacing: 1, halo: true })
  text(c, 'PLANTING BED', 320, 760, { size: 14, weight: 600, color: '#5c6e4f', spacing: 2, halo: true })
  edgingLabel(c, 'EDGING', 945, 740, 990, 765)
  exts(c, [[300, 640, 300, 682], [480, 640, 480, 682], [720, 640, 720, 682], [980, 640, 980, 682]])
  dimHChain(c, [300, 480, 720, 980], 672)
  exts(c, [[980, 240, 1025, 240], [980, 640, 1025, 640]])
  dimV(c, 240, 640, 1015, 997)
  exts(c, [[480, 486, 480, 520], [720, 486, 720, 520]])
  dimH(c, 480, 720, 492)
  exts(c, [[720, 520, 762, 520], [720, 640, 762, 640]])
  dimV(c, 520, 640, 752, 734)
}

function sheetImage(draw) {
  const canvas = createCanvas(W, H)
  draw(canvas.getContext('2d'))
  return canvas.toDataURL('image/png')
}

function condition(id, name, kind, color, code, waste, material, labor) {
  return {
    id: id, name: name, kind: kind, color: color, layer: 'Landscape', code: code,
    hidden: false, locked: false, height: 0, width: 0, depth: 0, slope: 0,
    waste: waste, basis: 'primary', material: material, labor: labor, sub: 0,
  }
}

function sheet(id, name, asset) {
  return {
    id: id, name: name, asset: asset, width: W, height: H, ppi: 0, scale: SCALE, verified: true,
    folder: '', repeat: 1, rotation: 0, deskew: 0, mirrorX: false, mirrorY: false,
    brightness: 100, contrast: 100, invert: false, bitonal: false, overlay: 0,
    dx: 0, dy: 0, zoom: 1, angle: 0,
  }
}

// Independent truth. Rates are integer cents; the project carries no markup
// or tax, so each line total is material + labor and each sheet total is the
// sum of its lines. Paving material uses the 5% waste order quantity;
// labor uses the measured quantity only.
function expectedTruth() {
  return {
    unit: 'ft',
    scale: SCALE,
    sheets: [
      {
        sheet: 1,
        asset: ASSET_ALDER,
        totalCents: 415950,
        lines: {
          Paving: { condition: 3, qty: 446, unit: 'ft²', order: 468.3, material: 234150, labor: 89200, sub: 0, total: 323350 },
          Edging: { condition: 4, qty: 44, unit: 'ft', order: 44, material: 13200, labor: 4400, sub: 0, total: 17600 },
          Tree: { condition: 5, qty: 5, unit: 'ea', order: 5, material: 60000, labor: 15000, sub: 0, total: 75000 },
        },
      },
      {
        sheet: 2,
        asset: ASSET_BIRCH,
        totalCents: 534200,
        lines: {
          Paving: { condition: 3, qty: 608, unit: 'ft²', order: 638.4, material: 319200, labor: 121600, sub: 0, total: 440800 },
          Edging: { condition: 4, qty: 46, unit: 'ft', order: 46, material: 13800, labor: 4600, sub: 0, total: 18400 },
          Tree: { condition: 5, qty: 5, unit: 'ea', order: 5, material: 60000, labor: 15000, sub: 0, total: 75000 },
        },
      },
    ],
    totalCents: 950150,
  }
}

export function courtyard() {
  const alder = sheetImage((c) => {
    chrome(c, { code: 'L101', title: 'Alder Court — Patio and Garden' })
    drawAlder(c)
    legend(c, 'Planting island')
  })
  const birch = sheetImage((c) => {
    chrome(c, { code: 'L102', title: 'Birch Court — Terrace and Garden' })
    drawBirch(c)
    legend(c, 'Planting court')
  })
  const project = {
    version: 1,
    next: 6,
    name: 'Alder and Birch Courtyards',
    client: '',
    number: 'L-2601',
    due: '',
    estimator: '',
    notes: 'Unmarked fictional landscape plans for takeoff practice.',
    status: 'Bidding',
    unit: 'ft',
    locked: false,
    markup: 0,
    tax: 0,
    sheets: [
      sheet(1, 'L101 · Alder Court landscape plan', ASSET_ALDER),
      sheet(2, 'L102 · Birch Court landscape plan', ASSET_BIRCH),
    ],
    conditions: [
      condition(3, 'Paving', 'area', '#9a8a66', '32 14', 5, 500, 200),
      condition(4, 'Edging', 'line', '#a1632f', '32 17', 0, 300, 100),
      condition(5, 'Tree', 'count', '#5d8a4a', '32 11', 0, 12000, 3000),
    ],
    marks: [],
    bids: [],
  }
  const assets = {}
  assets[ASSET_ALDER] = { src: alder, text: '', words: [] }
  assets[ASSET_BIRCH] = { src: birch, text: '', words: [] }
  const question =
    'Measure the work on each of the two unmarked landscape plans separately. ' +
    'On each sheet, trace the paved patio or terrace, leaving out any planting island or planting court ' +
    'that lies within or cuts into the paving. Next, trace each run of edging drawn with the ticked line ' +
    'symbol, following every bend. Finally, count each tree symbol. Use the printed dimensions and the ' +
    'scale bar to confirm the scale of each sheet before measuring. Give the paving area in square feet, ' +
    'the edging length in linear feet, and the tree count for each sheet.'
  return { project: project, assets: assets, expected: expectedTruth(), question: question }
}
