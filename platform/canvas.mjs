// platform/canvas.mjs
//
// Thin pointer + viewport binding for the Plumb takeoff canvas.
//
// Ownership: this module owns ONLY pointer/viewport behaviour inside #stage
// plus the #zoom / #hint status text. No model commands, forms, key-shortcut
// dispatch or validation live here; those belong to the host, which drives
// this binding through send() actions and the returned API.
//
// The host calls bindCanvas() once per redraw, after the fresh markup is in
// the document. The previous binding's AbortSignal fires before replacement,
// so every listener registered with { signal } is released and every stale
// async continuation must bail out before touching the DOM.
//
// Expected markup (from desk/shell.blood, owned by the host):
//   #stage (tabindex, aria-label) > #paper (inline W/H) >
//     img#base, canvas#compare, svg#drawing > g#preview
//   #zoom (button), #hint (role=status) live in the footer chrome.
//
// Arguments:
//   page    Sheet being drawn (width/height/asset/rotation/overlay/dx/dy/...)
//   project Latest project (marks/sheets for snap + vertex edits)
//   view    View (tool, selected, ...); view.tool selects the gesture
//   camera  Mutable shared object per sheet; persists pan/zoom/rotation/mode
//   signal  AbortSignal; fires before the next bind replaces this one
//   send    (action) -> void; host callback for model actions
//   asset   (key) -> Promise<{src, words, text}>; resolves plan artwork
//
// send() actions emitted:
//   { op: 'select', id }                  pick a mark (0 clears)
//   { op: 'toggle', id }                  shift-click a mark in select
//   { op: 'move', id, points: [{x,y}] }   delta in sheet units
//   { op: 'vertices', id, points }        full replacement points
//   { op: 'complete', points }            new drawing of any kind
//   { op: 'error', text }                 user-facing failure note
//
// Display projection (platform/projection.mjs): page.deskew (degrees,
// -15..15; positive rotates the displayed sheet clockwise), page.mirrorX,
// page.mirrorY, page.brightness (25..200), page.contrast (25..300),
// page.invert and page.bitonal adjust only how the sheet is shown.
// Stored sheet coordinates never change: every gesture, snap, focus,
// fit, zoom and frame call converts through the shared projection matrix
// (and its inverse), and SVG text is counter-transformed about its anchor
// so labels stay readable under a flip/deskew. Bitonal renders a
// thresholded copy of the base artwork; the original asset is untouched.
// print.css replays the same correction (CSS variables set on #paper)
// plus the display filter / bitonal rendition on printed output.
//
// 'marquee', 'zoom-region' and 'deskew' are two-click tools: they emit
// { op: 'complete', points: [a, b] } in original sheet coordinates (the
// first two show a rectangle preview). For 'zoom-region' this binding
// also frames the rectangle right after sending.
//
// Returns { zoom(factor), zoomTo(percent), fit(), frame(a, b), focus(x,y),
// finish(), cancel(), back(), compare(mode) }. cancel()/back() return true
// when they consumed the key. compare(mode) takes 'base' | 'both' |
// 'revision' and returns the mode. zoomTo(percent) sets the zoom level
// (100 = 1 sheet unit per stage pixel) about the stage centre and returns
// the new scale factor. frame(a, b) fits the sheet rectangle spanned by
// two opposite corners (a rectangle object as the single argument also
// works) and returns true on success.

import {
  normalizeProjection,
  projectedBounds,
  rectFromPoints,
  textCounterMatrix,
  cssMatrix,
  svgMatrix,
  applyMatrix,
  invertMatrix,
  viewMatrix,
  totalMatrix,
  filterCss,
  applyBitonal,
} from './projection.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ACCENT = '#7342f4';
const MIN_K = 0.05;
const MAX_K = 24;
const SAMPLE_KEYS = ['sample-floor-plan', 'sample-site-plan'];

// Interesting region for the bundled samples (sheet units).
const SAMPLE_CX = 480;
const SAMPLE_CY = 310;
const SAMPLE_W = 609;
const SAMPLE_H = 426;

const SINGLE_TOOLS = ['count', 'attachment', 'note', 'link', 'place-assembly'];
const TWO_TOOLS = [
  'circle',
  'symbols',
  'group',
  'scale',
  'dimension',
  'arrow',
  'highlight',
  'cloud',
  'rectangle',
  'oval',
  'callout',
  'split',
  'marquee',
  'zoom-region',
  'deskew',
];
// Two-click tools whose rubber band is the rectangle spanned by the two
// points (preview only; the completed points stay the two clicked corners).
const RECT_PREVIEW_TOOLS = ['group', 'symbols', 'marquee', 'zoom-region'];
// Bitonal renditions are capped so a huge scan cannot stall the binding;
// screen and print both scale the <img>, so this stays crisp in practice.
const BITONAL_MAX_PIXELS = 6000000;
const FREE_TOOLS = ['ink'];
const CLOSED_TOOLS = ['area', 'zone', 'backout'];
const OPEN_TOOLS = ['line','arc'];
// Chrome actions owned by the host; never start a draft for these.
const NEUTRAL_TOOLS = ['markup', 'compare', 'find', 'review-symbols'];

function normTool(raw) {
  const s = String(raw || 'select').toLowerCase();
  const cut = s.lastIndexOf(':');
  const tail = cut >= 0 ? s.slice(cut + 1) : s;
  return tail || 'select';
}

function inList(list, value) {
  return list.indexOf(value) >= 0;
}

function isDrawTool(tool) {
  return (
    inList(SINGLE_TOOLS, tool) ||
    inList(TWO_TOOLS, tool) ||
    inList(FREE_TOOLS, tool) ||
    inList(CLOSED_TOOLS, tool) ||
    inList(OPEN_TOOLS, tool)
  );
}

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

function cleanPoints(points, W, H) {
  return points.map((p) => ({
    x: round2(clamp(p.x, 0, W)),
    y: round2(clamp(p.y, 0, H)),
  }));
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function svgEl(name, attrs) {
  const node = document.createElementNS(SVG_NS, name);
  const keys = Object.keys(attrs || {});
  for (let i = 0; i < keys.length; i += 1) {
    node.setAttribute(keys[i], attrs[keys[i]]);
  }
  return node;
}

function stubApi(camera) {
  const mode = camera && typeof camera.mode === 'string' ? camera.mode : 'base';
  const k = camera && Number.isFinite(camera.k) ? camera.k : 1;
  return {
    zoom() { return k; },
    zoomTo() { return k; },
    fit() { return false; },
    frame() { return false; },
    focus() { return false; },
    finish() { return false; },
    cancel() { return false; },
    back() { return false; },
    compare() { return mode; },
  };
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image failed to load'));
    img.src = src;
  });
}

export function bindCanvas(args) {
  const opts = args || {};
  const page = opts.page;
  const project = opts.project;
  const view = opts.view;
  const camera = opts.camera;
  const signal = opts.signal;
  const send = opts.send;
  const asset = opts.asset;
  if (!page || !camera || typeof send !== 'function') {
    return stubApi(camera);
  }
  const W = Number(page.width);
  const H = Number(page.height);
  if (!Number.isFinite(W) || !Number.isFinite(H) || W < 1 || H < 1) {
    return stubApi(camera);
  }

  const stage = document.getElementById('stage');
  const paper = document.getElementById('paper');
  const base = document.getElementById('base');
  const svg = document.getElementById('drawing');
  const preview = document.getElementById('preview');
  const compareCanvas = document.getElementById('compare');
  const zoomEl = document.getElementById('zoom');
  const hintEl = document.getElementById('hint');
  if (!stage || !paper || !svg) {
    return stubApi(camera);
  }

  const fail = (text) => {
    try {
      send({ op: 'error', text });
    } catch (ignore) {
      // Host callback must never break the binding.
    }
  };

  const tool = normTool(view && view.tool);
  const selectedId = view && Number(view.selected) > 0 ? Number(view.selected) : 0;

  // ---- camera (persisted per sheet by the host) ----
  if (!Number.isFinite(camera.rot) || camera._knownRot !== page.rotation) {
    camera.rot = Number(page.rotation) || 0;
    camera._knownRot = camera.rot;
  }
  if (camera.mode !== 'base' && camera.mode !== 'both' && camera.mode !== 'revision') {
    camera.mode = Number(page.overlay) > 0 ? 'both' : 'base';
  }
  const rotDeg = () => camera.rot || 0;
  const cx = W / 2;
  const cy = H / 2;

  // ---- display projection (shared by every mapping below) ----
  const proj = normalizeProjection(page);
  function viewM() {
    return viewMatrix(W, H, proj, rotDeg());
  }
  function totalM() {
    return totalMatrix(W, H, proj, rotDeg(), camera);
  }
  // Axis-aligned bounds, in view space, of an original-space rectangle's
  // four corners mapped through the view matrix.
  function viewBoundsOf(rect) {
    const m = viewM();
    const corners = [
      { x: rect.x, y: rect.y },
      { x: rect.x + rect.width, y: rect.y },
      { x: rect.x + rect.width, y: rect.y + rect.height },
      { x: rect.x, y: rect.y + rect.height },
    ].map((p) => applyMatrix(m, p));
    const xs = corners.map((p) => p.x);
    const ys = corners.map((p) => p.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return {
      minX,
      minY,
      width: Math.max(...xs) - minX,
      height: Math.max(...ys) - minY,
      centre: { x: (minX + Math.max(...xs)) / 2, y: (minY + Math.max(...ys)) / 2 },
    };
  }

  // If the projection or sheet rotation changed since the last bind of
  // this camera, keep the original point at the stage centre centred
  // (same zoom) instead of letting the view jump to the mirrored spot.
  if (camera._init && Array.isArray(camera._totalMatrix) && Number.isFinite(camera.k)) {
    const prevInv = invertMatrix(camera._totalMatrix);
    const sizeNow = stageSize();
    if (prevInv && sizeNow.w > 0 && sizeNow.h > 0) {
      const centreOrig = applyMatrix(prevInv, { x: sizeNow.w / 2, y: sizeNow.h / 2 });
      const qNew = applyMatrix(viewM(), centreOrig);
      if (Number.isFinite(qNew.x) && Number.isFinite(qNew.y)) {
        camera.x = sizeNow.w / 2 - camera.k * qNew.x;
        camera.y = sizeNow.h / 2 - camera.k * qNew.y;
      }
    }
  }

  // Bitonal rendition state. 'pending' while the thresholded copy is
  // being made (no filter on the not-yet-loaded base), 'ready' once it
  // is shown (filter baked into the pixels, so CSS filter is 'none'),
  // 'failed' if pixel access was refused (colour adjustments still apply).
  let bitonalState = proj.bitonal ? 'pending' : 'off';
  let bitonalUrl = null;
  function revokeBitonalUrl() {
    if (bitonalUrl) {
      try {
        URL.revokeObjectURL(bitonalUrl);
      } catch (ignore) {
        // Revocation is best-effort cleanup.
      }
      bitonalUrl = null;
    }
  }
  if (signal && typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', revokeBitonalUrl, { once: true });
  }
  function currentFilter() {
    if (proj.bitonal && bitonalState !== 'failed') return 'none';
    return filterCss(proj);
  }
  function applyDisplayFilter() {
    const value = currentFilter();
    if (base) base.style.filter = value;
    // print.css replays the same filter from this variable.
    paper.style.setProperty('--proj-filter', value || 'none');
  }

  // ---- required inline geometry (visual language stays in host CSS) ----
  stage.style.position = 'relative';
  stage.style.overflow = 'hidden';
  stage.style.touchAction = 'none';
  paper.style.position = 'absolute';
  paper.style.top = '0';
  paper.style.left = '0';
  paper.style.transformOrigin = '0 0';
  // Print replay variables (see print.css): the projected rectangle's
  // fit factors plus its angle/flip, so printed output fits the page
  // without clipping the deskewed corners.
  const bounds = projectedBounds(W, H, proj);
  const projBounds = camera.rot % 180 ? { width: bounds.height, height: bounds.width } : bounds;
  paper.style.setProperty('--proj-angle', (camera.rot + proj.deskew) + 'deg');
  paper.style.setProperty('--proj-sx', proj.mirrorX ? '-1' : '1');
  paper.style.setProperty('--proj-sy', proj.mirrorY ? '-1' : '1');
  paper.style.setProperty(
    '--proj-fit-w',
    String(projBounds.width > 0 ? W / projBounds.width : 1),
  );
  paper.style.setProperty(
    '--proj-fit-h',
    String(projBounds.height > 0 ? H / projBounds.height : 1),
  );
  applyDisplayFilter();
  if (base) {
    base.style.position = 'absolute';
    base.style.top = '0';
    base.style.left = '0';
    base.style.width = '100%';
    base.style.height = '100%';
    base.style.pointerEvents = 'none';
  }
  svg.style.position = 'absolute';
  svg.style.top = '0';
  svg.style.left = '0';
  svg.style.width = '100%';
  svg.style.height = '100%';
  svg.style.touchAction = 'none';
  if (compareCanvas) {
    compareCanvas.style.position = 'absolute';
    compareCanvas.style.top = '0';
    compareCanvas.style.left = '0';
    compareCanvas.style.width = '100%';
    compareCanvas.style.height = '100%';
    compareCanvas.style.pointerEvents = 'none';
  }
  if (preview) {
    preview.setAttribute('aria-hidden', 'true');
    preview.style.pointerEvents = 'none';
  }

  const setHint = (text) => {
    if (hintEl && hintEl.textContent !== text) hintEl.textContent = text;
  };
  const setZoomLabel = () => {
    if (zoomEl) {
      const label = Math.round((camera.k || 1) * 100) + '%';
      if (zoomEl.textContent !== label) zoomEl.textContent = label;
    }
  };

  function apply() {
    const total = totalM();
    paper.style.transform = cssMatrix(total);
    // Remembered so the next bind can keep the centred sheet point
    // centred when the projection/rotation changes (see above).
    camera._totalMatrix = total;
    setZoomLabel();
  }

  // Sheet <-> stage (CSS px inside #stage) through the shared total
  // transform (projection + view rotation + camera) and its inverse.
  // Returned sheet points are always original coordinates.
  function stageToSheet(sx, sy) {
    const inv = invertMatrix(totalM());
    if (!inv) return { x: cx, y: cy };
    return applyMatrix(inv, { x: sx, y: sy });
  }

  function sheetToStage(p) {
    return applyMatrix(totalM(), p);
  }

  function clientToSheet(clientX, clientY) {
    const rect = stage.getBoundingClientRect();
    return stageToSheet(clientX - rect.left, clientY - rect.top);
  }

  function stageSize() {
    return { w: stage.clientWidth, h: stage.clientHeight };
  }

  function fitView() {
    const size = stageSize();
    if (!(size.w > 0 && size.h > 0)) return false;
    const bounds = viewBoundsOf({ x: 0, y: 0, width: W, height: H });
    if (!(bounds.width > 0 && bounds.height > 0)) return false;
    camera.k = clamp(Math.min(size.w / bounds.width, size.h / bounds.height) * 0.98, MIN_K, MAX_K);
    camera.x = size.w / 2 - camera.k * bounds.centre.x;
    camera.y = size.h / 2 - camera.k * bounds.centre.y;
    camera._init = true;
    apply();
    return true;
  }

  function sampleView() {
    const size = stageSize();
    if (!(size.w > 0 && size.h > 0)) return false;
    camera.k = clamp(Math.min(size.w / SAMPLE_W, size.h / SAMPLE_H), MIN_K, MAX_K);
    const q = applyMatrix(viewM(), { x: SAMPLE_CX, y: SAMPLE_CY });
    camera.x = size.w / 2 - camera.k * q.x;
    camera.y = size.h / 2 - camera.k * q.y;
    camera._init = true;
    apply();
    return true;
  }

  function ensureInitialView() {
    if (camera._init && Number.isFinite(camera.k)) {
      apply();
      return;
    }
    if (SAMPLE_KEYS.indexOf(page.asset) >= 0) {
      if (sampleView()) return;
    }
    if (fitView()) return;
    camera.k = camera.k && camera.k > 0 ? camera.k : 1;
    camera.x = Number.isFinite(camera.x) ? camera.x : 0;
    camera.y = Number.isFinite(camera.y) ? camera.y : 0;
    apply();
  }

  function zoomAt(factor, sx, sy) {
    if (!Number.isFinite(factor) || factor <= 0) return camera.k;
    const before = stageToSheet(sx, sy);
    const currentK = Number.isFinite(camera.k) && camera.k > 0 ? camera.k : 1;
    const k2 = clamp(currentK * factor, MIN_K, MAX_K);
    if (k2 === currentK) return camera.k;
    const q = applyMatrix(viewM(), before);
    camera.k = k2;
    camera.x = sx - k2 * q.x;
    camera.y = sy - k2 * q.y;
    apply();
    return camera.k;
  }

  function zoomToView(percent) {
    if (!Number.isFinite(percent) || percent <= 0) return camera.k;
    const currentK = Number.isFinite(camera.k) && camera.k > 0 ? camera.k : 1;
    const target = clamp(percent / 100, MIN_K, MAX_K);
    const size = stageSize();
    if (!(size.w > 0 && size.h > 0)) return camera.k;
    return zoomAt(target / currentK, size.w / 2, size.h / 2);
  }

  // Fit an original-sheet rectangle into the stage with a small margin.
  // Accepts two opposite corners, a [corner, corner] pair, or one
  // rectangle object ({x, y, width, height}).
  function frameView(a, b) {
    let rect = null;
    if (Array.isArray(a) && b === undefined && a.length >= 2 && a[0] && a[1]) {
      rect = rectFromPoints(a[0], a[1], W, H);
    } else if (a && b === undefined && Number.isFinite(a.width) && Number.isFinite(a.height)) {
      rect = rectFromPoints(
        { x: a.x, y: a.y },
        { x: a.x + a.width, y: a.y + a.height },
        W,
        H,
      );
    } else {
      rect = rectFromPoints(a, b, W, H);
    }
    if (!rect) return false;
    const size = stageSize();
    if (!(size.w > 0 && size.h > 0)) return false;
    if (rect.width === 0 && rect.height === 0) {
      return focusPoint(rect.x, rect.y);
    }
    const bounds = viewBoundsOf(rect);
    const margin = 0.96;
    const candidates = [];
    if (bounds.width > 0) candidates.push((size.w * margin) / bounds.width);
    if (bounds.height > 0) candidates.push((size.h * margin) / bounds.height);
    if (!candidates.length) return false;
    camera.k = clamp(Math.min(...candidates), MIN_K, MAX_K);
    camera.x = size.w / 2 - camera.k * bounds.centre.x;
    camera.y = size.h / 2 - camera.k * bounds.centre.y;
    camera._init = true;
    apply();
    return true;
  }

  function focusPoint(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    const size = stageSize();
    if (!(size.w > 0 && size.h > 0)) return false;
    const p = { x: clamp(x, 0, W), y: clamp(y, 0, H) };
    const q = applyMatrix(viewM(), p);
    if (!Number.isFinite(camera.k) || camera.k <= 0) camera.k = 1;
    camera.x = size.w / 2 - camera.k * q.x;
    camera.y = size.h / 2 - camera.k * q.y;
    apply();
    return true;
  }

  // ---- hints ----
  function hintFor(count) {
    if (tool === 'select') {
      if (selectedId) return 'Mark ' + selectedId + ' selected. Drag to move, or drag a handle to reshape.';
      return 'Click a mark to select. Drag to move. Drag a handle to reshape.';
    }
    if (tool === 'pan') return 'Drag to pan. Scroll to zoom. Fit restores the sheet.';
    if (tool === 'line') {
      return count > 0
        ? 'Line: ' + count + ' points. Click to add, double-click or Enter to finish.'
        : 'Click to start the line. Double-click or Enter finishes.';
    }
    if (tool === 'area' || tool === 'zone' || tool === 'backout') {
      return count > 0
        ? 'Shape: ' + count + ' points. Click to add, double-click or Enter to close.'
        : 'Click points around the shape. Double-click or Enter closes it.';
    }
    if (tool === 'count') return 'Click to place a count.';
    if (tool === 'arc') return 'Click the start, a point on the curve, then the end.';
    if (tool === 'circle') return 'Click the center, then a point on the edge.';
    if (tool === 'symbols') return 'Click opposite corners around one symbol, leaving a narrow margin.';
    if (tool === 'review-symbols') return 'Toggle matches to include or exclude them. Space + drag to pan.';
    if (tool === 'group') return 'Click opposite corners around the work to repeat.';
    if (tool === 'marquee') return 'Click opposite corners to select marks inside.';
    if (tool === 'zoom-region') return 'Click opposite corners to zoom into that area.';
    if (tool === 'deskew') return 'Click two points along a horizontal edge, then set the correction from them.';
    if (tool === 'place-assembly') return 'Click to place the top left of the group. Esc to finish.';
    if (tool === 'attachment') return 'Click its line or area to place an opening.';
    if (tool === 'note' || tool === 'link') return 'Click to place.';
    if (tool === 'scale') {
      return count > 0 ? 'Click the second calibration point.' : 'Click two points, then enter the distance.';
    }
    if (tool === 'split') {
      return count > 0
        ? 'Click the second cut point. Enter after one point splits a line.'
        : 'Click two points across the mark. Enter after one point splits a line.';
    }
    if (tool === 'ink') return 'Drag to draw a stroke.';
    if (inList(TWO_TOOLS, tool)) {
      return count > 0 ? 'Click the second point.' : 'Click two points.';
    }
    if (inList(NEUTRAL_TOOLS, tool)) return 'Choose a tool to draw or measure.';
    return 'Click points, Enter finishes, Esc cancels.';
  }

  const refreshHint = (count) => setHint(hintFor(count));

  // ---- snap + angle ----
  function sheetVertices(excludeId, excludeIndex) {
    const out = [];
    const marks = (project && project.marks) || [];
    for (let m = 0; m < marks.length; m += 1) {
      const mark = marks[m];
      if (!mark || mark.sheet !== page.id || !Array.isArray(mark.points)) continue;
      for (let i = 0; i < mark.points.length; i += 1) {
        if (mark.id === excludeId && i === excludeIndex) continue;
        const p = mark.points[i];
        if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) out.push(p);
      }
    }
    return out;
  }

  function snapPoint(p, excludeId, excludeIndex) {
    const tol = 12 / camera.k;
    const tol2 = tol * tol;
    let best = null;
    let bestD = tol2;
    const verts = sheetVertices(excludeId, excludeIndex);
    for (let i = 0; i < verts.length; i += 1) {
      const q = verts[i];
      const d2 = (q.x - p.x) * (q.x - p.x) + (q.y - p.y) * (q.y - p.y);
      if (d2 <= bestD) {
        bestD = d2;
        best = q;
      }
    }
    return best ? { x: best.x, y: best.y } : p;
  }

  function constrainAngle(p, from, shift) {
    if (!shift || !from) return p;
    // Snap in stage space so the 45-degree grid follows what is on
    // screen under the projection/view rotation, then convert back to
    // original sheet coordinates for storage.
    const sFrom = sheetToStage(from);
    const sP = sheetToStage(p);
    const dx = sP.x - sFrom.x;
    const dy = sP.y - sFrom.y;
    const len = Math.hypot(dx, dy);
    if (!(len > 0)) return p;
    const step = Math.PI / 4;
    const snapped = Math.round(Math.atan2(dy, dx) / step) * step;
    const target = {
      x: sFrom.x + len * Math.cos(snapped),
      y: sFrom.y + len * Math.sin(snapped),
    };
    return stageToSheet(target.x, target.y);
  }

  // ---- preview (g#preview only; never touches mark nodes) ----
  function clearPreview() {
    if (preview) preview.replaceChildren();
  }

  function renderPreview(draft, cursorPt) {
    if (!preview) return;
    preview.replaceChildren();
    if (!draft || draft.length === 0) return;
    const wLine = 2.5 / camera.k;
    const dotR = 5 / camera.k;
    const pts = (list) => list.map((p) => round2(p.x) + ',' + round2(p.y)).join(' ');
    if (inList(CLOSED_TOOLS, tool) && draft.length >= 3) {
      preview.appendChild(
        svgEl('polygon', {
          points: pts(draft),
          fill: ACCENT,
          'fill-opacity': '0.12',
          stroke: ACCENT,
          'stroke-width': String(wLine),
          'stroke-dasharray': 8 / camera.k + ' ' + 5 / camera.k,
        }),
      );
    }
    const linePts = cursorPt && !inList(FREE_TOOLS, tool) && !inList(SINGLE_TOOLS, tool)
      ? draft.concat([cursorPt])
      : draft;
    if (inList(RECT_PREVIEW_TOOLS, tool) && linePts.length === 2) {
      const a = linePts[0];
      const b = linePts[1];
      const rectPts = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];
      preview.appendChild(
        svgEl('polygon', {
          points: pts(rectPts),
          fill: ACCENT,
          'fill-opacity': '0.12',
          stroke: ACCENT,
          'stroke-width': String(wLine),
          'stroke-dasharray': 8 / camera.k + ' ' + 5 / camera.k,
          'stroke-linejoin': 'round',
        }),
      );
    } else {
      preview.appendChild(
        svgEl('polyline', {
          points: pts(linePts),
          fill: 'none',
          stroke: ACCENT,
          'stroke-width': String(wLine),
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        }),
      );
    }
    for (let i = 0; i < draft.length; i += 1) {
      preview.appendChild(
        svgEl('circle', {
          cx: String(round2(draft[i].x)),
          cy: String(round2(draft[i].y)),
          r: String(dotR),
          fill: '#ffffff',
          stroke: ACCENT,
          'stroke-width': String(1.8 / camera.k),
        }),
      );
    }
  }

  // ---- base artwork ----
  const epoch = { value: 0 };
  const alive = (my) => !(signal && signal.aborted) && my === epoch.value;

  function markById(id) {
    const marks = (project && project.marks) || [];
    for (let i = 0; i < marks.length; i += 1) {
      if (marks[i] && marks[i].id === id && marks[i].sheet === page.id) return marks[i];
    }
    return null;
  }

  function markGroup(node) {
    if (!node || !node.closest) return null;
    return node.closest('[data-mark]');
  }

  // Keep SVG labels readable under a flip/deskew: counter-transform
  // each text about its anchor so glyphs are neither mirrored nor
  // tilted by the projection, while the anchor follows the projection.
  // Runs once per bind on the fresh host markup; the marker attribute
  // keeps a second pass on the same nodes from compounding.
  function applyTextCounters() {
    if (!proj.deskew && !proj.mirrorX && !proj.mirrorY) return;
    const texts = svg.querySelectorAll('text');
    for (let i = 0; i < texts.length; i += 1) {
      const node = texts[i];
      if (preview && preview.contains(node)) continue;
      if (node.getAttribute('data-plumb-counter')) continue;
      const x = Number(node.getAttribute('x'));
      const y = Number(node.getAttribute('y'));
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const counter = textCounterMatrix(W, H, proj, { x, y });
      const existing = node.getAttribute('transform');
      node.setAttribute(
        'transform',
        svgMatrix(counter) + (existing ? ' ' + existing : ''),
      );
      node.setAttribute('data-plumb-counter', '1');
    }
  }

  // Two-click completion shared by finishDraft and the click path.
  // 'zoom-region' also frames the rectangle (idempotent if the host
  // frames it again from the completed points).
  function sendTwoComplete(points) {
    try {
      send({ op: 'complete', points });
    } catch (ignore) {
      // Host owns delivery; a throw must not strand the gesture.
    }
    if (tool === 'zoom-region' && points.length >= 2) {
      frameView(points[0], points[1]);
    }
  }

  function finishDraft() {
    if (inList(SINGLE_TOOLS, tool) || inList(NEUTRAL_TOOLS, tool)) return false;
    if (inList(FREE_TOOLS, tool)) return false;
    if (inList(TWO_TOOLS, tool)) {
      if (draft.length === 0) return false;
      if (draft.length === 1 && tool !== 'split') {
        fail('Click a second point.');
        refreshHint(draft.length);
        return true;
      }
      const points = cleanPoints(draft.slice(0, 2), W, H);
      draft = [];
      cursor = null;
      clearPreview();
      sendTwoComplete(points);
      refreshHint(0);
      return true;
    }
    const need = inList(CLOSED_TOOLS, tool) ? 3 : 2;
    if (draft.length === 0) return false;
    if (draft.length < need) {
      fail(
        inList(CLOSED_TOOLS, tool)
          ? 'Add at least three points to close the shape.'
          : 'Add at least two points.',
      );
      refreshHint(draft.length);
      return true;
    }
    const points = cleanPoints(draft.slice(), W, H);
    draft = [];
    cursor = null;
    clearPreview();
    try {
      send({ op: 'complete', points });
    } catch (ignore) {
      // Host owns delivery; a throw must not strand the gesture.
    }
    refreshHint(0);
    return true;
  }

  // Build a thresholded copy of the base artwork for bitonal display.
  // Draws through an offscreen canvas and shows the rendition in the
  // same <img>, so printed output is bitonal too; the asset itself and
  // the comparison maths keep using the original. Returns false when
  // the pixels cannot be read (e.g. a tainted source).
  async function makeBitonalRendition(src) {
    try {
      const img = await loadImage(src);
      if (signal?.aborted) return false;
      const iw = img.naturalWidth || img.width;
      const ih = img.naturalHeight || img.height;
      if (!(iw > 0 && ih > 0)) return false;
      const scale = Math.min(1, Math.sqrt(BITONAL_MAX_PIXELS / (iw * ih)));
      const cw = Math.max(1, Math.round(iw * scale));
      const ch = Math.max(1, Math.round(ih * scale));
      const copy = document.createElement('canvas');
      copy.width = cw;
      copy.height = ch;
      const ctx = copy.getContext('2d', { willReadFrequently: true });
      if (!ctx) return false;
      ctx.drawImage(img, 0, 0, cw, ch);
      const data = ctx.getImageData(0, 0, cw, ch);
      applyBitonal(data.data, proj);
      ctx.putImageData(data, 0, 0);
      const blob = await new Promise((resolve) => {
        try {
          copy.toBlob((value) => resolve(value), 'image/png');
        } catch (ignore) {
          resolve(null);
        }
      });
      if (signal?.aborted) return false;
      if (blob && typeof URL.createObjectURL === 'function') {
        revokeBitonalUrl();
        bitonalUrl = URL.createObjectURL(blob);
        bitonalState = 'ready';
        applyDisplayFilter();
        base.src = bitonalUrl;
        return true;
      }
      bitonalState = 'ready';
      applyDisplayFilter();
      base.src = copy.toDataURL('image/png');
      return true;
    } catch (ignore) {
      return false;
    }
  }

  async function updateBase() {
    // The sheet loads once per binding. A revision request must not cancel it.
    if (!base || typeof asset !== 'function') return;
    if (!page.asset) return;
    setHint('Loading plan…');
    try {
      const result = await asset(page.asset);
      if (signal?.aborted) return;
      if (!(result && typeof result.src === 'string' && result.src)) {
        throw new Error('Missing sheet');
      }
      let note = null;
      if (proj.bitonal) {
        const ok = await makeBitonalRendition(result.src);
        if (signal?.aborted) return;
        if (!ok) {
          bitonalState = 'failed';
          applyDisplayFilter();
          base.src = result.src;
          note = 'Bitonal preview unavailable; showing the original sheet.';
        }
      } else {
        base.src = result.src;
      }
      refreshHint(draft.length);
      if (note) setHint(note);
    } catch (ignore) {
      if (signal?.aborted) return;
      fail('Could not load the plan image.');
      setHint('Plan image failed to load.');
    }
  }

  if (base && typeof asset === 'function' && page.asset) {
    base.addEventListener(
      'error',
      () => {
        if (signal && signal.aborted) return;
        fail('Could not load the plan image.');
        setHint('Plan image failed to load.');
      },
      { signal },
    );
  }

  // ---- revision compare (red deletions / blue additions) ----
  function overlaySheet() {
    if (!Number(page.overlay)) return null;
    const sheets = (project && project.sheets) || [];
    for (let i = 0; i < sheets.length; i += 1) {
      if (sheets[i] && sheets[i].id === page.overlay) return sheets[i];
    }
    return null;
  }

  function setCompareVisible(visible) {
    if (!compareCanvas) return;
    compareCanvas.hidden = !visible;
    if (base) base.style.visibility = visible && camera.mode === 'revision' ? 'hidden' : '';
  }

  async function updateCompare() {
    const my = (epoch.value += 1);
    const other = overlaySheet();
    if (!compareCanvas || !other) {
      setCompareVisible(false);
      return;
    }
    if (!other.asset || typeof asset !== 'function') {
      setCompareVisible(false);
      if (Number(page.overlay)) fail('Revision artwork is missing.');
      return;
    }
    try {
      const pair = await Promise.all([asset(page.asset), asset(other.asset)]);
      if (!alive(my)) return;
      const baseRes = pair[0];
      const revRes = pair[1];
      if (!baseRes || !baseRes.src || !revRes || !revRes.src) {
        throw new Error('missing artwork');
      }
      const loaded = await Promise.all([loadImage(baseRes.src), loadImage(revRes.src)]);
      if (!alive(my)) return;
      const baseImg = loaded[0];
      const revImg = loaded[1];

      const pixels = W * H;
      const S = pixels > 2000000 ? Math.sqrt(2000000 / pixels) : 1;
      const cw = Math.max(1, Math.round(W * S));
      const ch = Math.max(1, Math.round(H * S));

      const make = () => {
        const c = document.createElement('canvas');
        c.width = cw;
        c.height = ch;
        return c;
      };
      const baseC = make();
      const bctx = baseC.getContext('2d', { willReadFrequently: true });
      if (!bctx) throw new Error('no 2d context');
      bctx.fillStyle = '#ffffff';
      bctx.fillRect(0, 0, cw, ch);
      bctx.drawImage(baseImg, 0, 0, cw, ch);

      const revC = make();
      const rctx = revC.getContext('2d');
      if (!rctx) throw new Error('no 2d context');
      rctx.fillStyle = '#ffffff';
      rctx.fillRect(0, 0, cw, ch);
      rctx.drawImage(revImg, 0, 0, cw, ch);

      // Revision alignment: scale + rotate about the sheet center, then offset.
      const z = Number(page.zoom) > 0 ? Number(page.zoom) : 1;
      const a = ((Number(page.angle) || 0) * Math.PI) / 180;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const rcx = S * cx;
      const rcy = S * cy;
      const tx = S * (cx + (Number(page.dx) || 0)) - (z * cos * rcx - z * sin * rcy);
      const ty = S * (cy + (Number(page.dy) || 0)) - (z * sin * rcx + z * cos * rcy);
      const aligned = make();
      const actx = aligned.getContext('2d');
      if (!actx) throw new Error('no 2d context');
      actx.fillStyle = '#ffffff';
      actx.fillRect(0, 0, cw, ch);
      actx.setTransform(z * cos, z * sin, -z * sin, z * cos, tx, ty);
      actx.imageSmoothingEnabled = true;
      actx.drawImage(revC, 0, 0, cw, ch);
      actx.setTransform(1, 0, 0, 1, 0, 0);

      compareCanvas.width = cw;
      compareCanvas.height = ch;
      const cctx = compareCanvas.getContext('2d');
      if (!cctx) throw new Error('no 2d context');

      if (camera.mode === 'revision') {
        cctx.drawImage(aligned, 0, 0);
      } else if (camera.mode === 'both') {
        const baseData = bctx.getImageData(0, 0, cw, ch);
        const revData = actx.getImageData(0, 0, cw, ch);
        const bd = baseData.data;
        const rd = revData.data;
        const out = cctx.createImageData(cw, ch);
        const od = out.data;
        for (let i = 0; i < bd.length; i += 4) {
          const bl = 0.299 * bd[i] + 0.587 * bd[i + 1] + 0.114 * bd[i + 2];
          const rl = 0.299 * rd[i] + 0.587 * rd[i + 1] + 0.114 * rd[i + 2];
          const bInk = bl < 205;
          const rInk = rl < 205;
          if (bInk && !rInk) {
            od[i] = 200;
            od[i + 1] = 30;
            od[i + 2] = 30;
            od[i + 3] = 255;
          } else if (rInk && !bInk) {
            od[i] = 30;
            od[i + 1] = 80;
            od[i + 2] = 220;
            od[i + 3] = 255;
          } else {
            od[i + 3] = 0;
          }
        }
        cctx.clearRect(0, 0, cw, ch);
        cctx.putImageData(out, 0, 0);
      }
      if (!alive(my)) return;
      setCompareVisible(camera.mode !== 'base');
    } catch (ignore) {
      if (!alive(my)) return;
      setCompareVisible(false);
      fail('Could not compare revisions.');
    }
  }

  // ---- gesture state ----
  let draft = [];
  let cursor = null;
  let suppressClick = false;
  let spaceHeld = false;
  let panDrag = null;
  let moveDrag = null;
  let vertexDrag = null;
  let inkStroke = null;
  let downAt = null;
  let togglePending = null;

  const onOpts = { signal };

  // ---- wheel: cursor-centered zoom ----
  stage.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 0.05 : 0.0015;
      zoomAt(Math.exp(-e.deltaY * unit), e.clientX - rect.left, e.clientY - rect.top);
    },
    { signal, passive: false },
  );

  // ---- space-pan (window-scoped, released on abort) ----
  window.addEventListener(
    'keydown',
    (e) => {
      if (signal && signal.aborted) return;
      if (e.code !== 'Space') return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) {
        return;
      }
      if (t !== stage && t !== document.body && (!t || !stage.contains(t))) return;
      if (spaceHeld) {
        e.preventDefault();
        return;
      }
      spaceHeld = true;
      stage.style.cursor = 'grab';
      e.preventDefault();
    },
    onOpts,
  );
  window.addEventListener(
    'keyup',
    (e) => {
      if (e.code !== 'Space') return;
      spaceHeld = false;
      if (!panDrag) {
        stage.style.cursor = tool === 'pan' ? 'grab' : isDrawTool(tool) ? 'crosshair' : 'default';
      }
    },
    onOpts,
  );

  stage.style.cursor = tool === 'pan' ? 'grab' : isDrawTool(tool) ? 'crosshair' : 'default';

  const wantPan = (e) => tool === 'pan' || spaceHeld || e.button === 1;

  // ---- pointer gestures on the drawing surface ----
  svg.addEventListener(
    'pointerdown',
    (e) => {
      if (signal && signal.aborted) return;
      if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;

      // Middle-button or pan gesture always pans, in any tool.
      if (wantPan(e) && (tool === 'pan' || spaceHeld || e.button === 1)) {
        e.preventDefault();
        panDrag = { id: e.pointerId, x: e.clientX, y: e.clientY };
        stage.style.cursor = 'grabbing';
        try {
          svg.setPointerCapture(e.pointerId);
        } catch (ignore) {
          // Capture is best-effort.
        }
        return;
      }
      if (tool === 'pan' || inList(NEUTRAL_TOOLS, tool)) return;

      if (tool === 'select') {
        if (e.shiftKey) {
          // Shift-click toggles membership: never start a move/vertex
          // drag, and never let the trailing click deselect. The mark
          // (if any) is sent on pointerup; 0 marks an empty-area click
          // that is swallowed whole.
          const toggleGroup = markGroup(e.target);
          const toggleId = toggleGroup ? Number(toggleGroup.getAttribute('data-mark')) : 0;
          const toggleMark = toggleId ? markById(toggleId) : null;
          e.preventDefault();
          togglePending = { id: e.pointerId, mark: toggleMark ? toggleId : 0 };
          try {
            svg.setPointerCapture(e.pointerId);
          } catch (ignore) {
            // Capture is best-effort.
          }
          return;
        }
        const hit = e.target && e.target.closest ? e.target.closest('[data-vertex]') : null;
        const group = markGroup(e.target);
        if (hit && group) {
          const id = Number(group.getAttribute('data-mark'));
          const index = Number(hit.getAttribute('data-vertex'));
          const mark = markById(id);
          if (!mark || !Array.isArray(mark.points)) return;
          e.preventDefault();
          vertexDrag = {
            id: e.pointerId,
            mark: id,
            index,
            orig: mark.points.map((p) => ({ x: p.x, y: p.y })),
            moved: false,
            startX: e.clientX,
            startY: e.clientY,
            current: null,
          };
          try {
            svg.setPointerCapture(e.pointerId);
          } catch (ignore) {
            // Capture is best-effort.
          }
          return;
        }
        if (group) {
          const id = Number(group.getAttribute('data-mark'));
          const mark = markById(id);
          if (!mark) return;
          e.preventDefault();
          moveDrag = {
            id: e.pointerId,
            mark: id,
            start: clientToSheet(e.clientX, e.clientY),
            orig: mark.points.map((p) => ({ x: p.x, y: p.y })),
            group,
            moved: false,
            delta: null,
          };
          try {
            svg.setPointerCapture(e.pointerId);
          } catch (ignore) {
            // Capture is best-effort.
          }
          return;
        }
        downAt = { x: e.clientX, y: e.clientY };
        return;
      }

      // Drawing tools: click-added points land on 'click' so keyboard and
      // assistive-technology activation share one path. Freehand starts here.
      if (inList(FREE_TOOLS, tool)) {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        const start = snapPoint(clientToSheet(e.clientX, e.clientY));
        inkStroke = { id: e.pointerId, moved: false };
        draft = cleanPoints([start], W, H);
        try {
          svg.setPointerCapture(e.pointerId);
        } catch (ignore) {
          // Capture is best-effort.
        }
        renderPreview(draft, null);
        refreshHint(draft.length);
      }
    },
    onOpts,
  );

  svg.addEventListener(
    'pointermove',
    (e) => {
      if (signal && signal.aborted) return;
      if (panDrag && e.pointerId === panDrag.id) {
        camera.x += e.clientX - panDrag.x;
        camera.y += e.clientY - panDrag.y;
        panDrag.x = e.clientX;
        panDrag.y = e.clientY;
        suppressClick = true;
        apply();
        return;
      }
      if (togglePending && e.pointerId === togglePending.id) {
        suppressClick = true;
        return;
      }
      if (vertexDrag && e.pointerId === vertexDrag.id) {
        if (Math.hypot(e.clientX - vertexDrag.startX, e.clientY - vertexDrag.startY) > 4) {
          vertexDrag.moved = true;
          suppressClick = true;
        }
        if (!vertexDrag.moved) return;
        const raw = clientToSheet(e.clientX, e.clientY);
        const snapped = snapPoint(raw, vertexDrag.mark, vertexDrag.index);
        const p = cleanPoints([snapped], W, H)[0];
        vertexDrag.current = p;
        // Move the handle chrome live; the fill redraws on host rerender.
        const group = svg.querySelector('[data-mark="' + vertexDrag.mark + '"]');
        if (group) {
          const dots = group.querySelectorAll('[data-vertex="' + vertexDrag.index + '"]');
          for (let i = 0; i < dots.length; i += 1) {
            dots[i].setAttribute('cx', String(p.x));
            dots[i].setAttribute('cy', String(p.y));
          }
          const next = dots.length ? dots[dots.length - 1].nextElementSibling : null;
          if (next && next.classList && next.classList.contains('po-handle')) {
            next.setAttribute('cx', String(p.x));
            next.setAttribute('cy', String(p.y));
          }
          const shapes = group.querySelectorAll('polyline, polygon');
          for (let s = 0; s < shapes.length; s += 1) {
            const rawPts = shapes[s].getAttribute('points');
            if (!rawPts) continue;
            const pairs = rawPts.trim().split(/\s+/);
            if (vertexDrag.index < 0 || vertexDrag.index >= pairs.length) continue;
            pairs[vertexDrag.index] = p.x + ',' + p.y;
            shapes[s].setAttribute('points', pairs.join(' '));
          }
        }
        return;
      }
      if (moveDrag && e.pointerId === moveDrag.id) {
        const cur = clientToSheet(e.clientX, e.clientY);
        let dx = cur.x - moveDrag.start.x;
        let dy = cur.y - moveDrag.start.y;
        if (Math.abs(dx * camera.k) > 4 || Math.abs(dy * camera.k) > 4) {
          moveDrag.moved = true;
          suppressClick = true;
        }
        if (!moveDrag.moved) return;
        // Clamp the delta so every point stays on the sheet.
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let i = 0; i < moveDrag.orig.length; i += 1) {
          const q = moveDrag.orig[i];
          if (q.x < minX) minX = q.x;
          if (q.x > maxX) maxX = q.x;
          if (q.y < minY) minY = q.y;
          if (q.y > maxY) maxY = q.y;
        }
        if (Number.isFinite(minX)) {
          dx = clamp(dx, -minX, W - maxX);
          dy = clamp(dy, -minY, H - maxY);
        }
        moveDrag.delta = { x: round2(dx), y: round2(dy) };
        if (moveDrag.group) {
          moveDrag.group.setAttribute('transform', 'translate(' + dx + ' ' + dy + ')');
        }
        return;
      }
      if (inkStroke && e.pointerId === inkStroke.id) {
        const p = cleanPoints([clientToSheet(e.clientX, e.clientY)], W, H)[0];
        const last = draft[draft.length - 1];
        if (!last || dist(last, p) * camera.k >= 3) {
          draft.push(p);
          inkStroke.moved = true;
          suppressClick = true;
          renderPreview(draft, null);
          refreshHint(draft.length);
        }
        return;
      }
      if (downAt) {
        if (Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 6) {
          suppressClick = true;
        }
      }
      // Rubber band for click-added drafts.
      if (draft.length > 0 && !inList(SINGLE_TOOLS, tool) && !inList(FREE_TOOLS, tool)) {
        const raw = clientToSheet(e.clientX, e.clientY);
        const snapped = snapPoint(raw);
        const from = draft[draft.length - 1];
        const next = cleanPoints([constrainAngle(snapped, from, e.shiftKey)], W, H)[0];
        cursor = next;
        renderPreview(draft, cursor);
      }
    },
    onOpts,
  );

  function endPointer(e, cancelled) {
    downAt = null;
    if (panDrag && e.pointerId === panDrag.id) {
      panDrag = null;
      stage.style.cursor = tool === 'pan' || spaceHeld ? 'grab' : isDrawTool(tool) ? 'crosshair' : 'default';
      return;
    }
    if (togglePending && e.pointerId === togglePending.id) {
      const pending = togglePending;
      togglePending = null;
      suppressClick = true;
      if (!cancelled && pending.mark) {
        try {
          send({ op: 'toggle', id: pending.mark });
        } catch (ignore) {
          // Host owns delivery.
        }
      }
      return;
    }
    if (vertexDrag && e.pointerId === vertexDrag.id) {
      const drag = vertexDrag;
      vertexDrag = null;
      if (cancelled || !drag.moved || !drag.current) return;
      const next = drag.orig.map((p, i) => (
        i === drag.index ? { x: drag.current.x, y: drag.current.y } : { x: p.x, y: p.y }
      ));
      try {
        send({ op: 'vertices', id: drag.mark, points: cleanPoints(next, W, H) });
      } catch (ignore) {
        // Host owns delivery.
      }
      return;
    }
    if (moveDrag && e.pointerId === moveDrag.id) {
      const drag = moveDrag;
      moveDrag = null;
      if (drag.group && drag.group.hasAttribute('transform')) {
        drag.group.removeAttribute('transform');
      }
      if (cancelled) return;
      if (drag.moved && drag.delta && (drag.delta.x !== 0 || drag.delta.y !== 0)) {
        try {
          send({ op: 'move', id: drag.mark, points: [drag.delta] });
        } catch (ignore) {
          // Host owns delivery.
        }
      } else if (!drag.moved && drag.mark !== selectedId) {
        try {
          send({ op: 'select', id: drag.mark });
        } catch (ignore) {
          // Host owns delivery.
        }
      }
      return;
    }
    if (inkStroke && e.pointerId === inkStroke.id) {
      const stroke = inkStroke;
      inkStroke = null;
      if (cancelled) {
        draft = [];
        clearPreview();
        refreshHint(0);
        return;
      }
      if (draft.length >= 2 && stroke.moved) {
        const points = cleanPoints(draft.slice(), W, H);
        draft = [];
        clearPreview();
        try {
          send({ op: 'complete', points });
        } catch (ignore) {
          // Host owns delivery.
        }
        refreshHint(0);
      } else {
        draft = [];
        clearPreview();
        fail('Drag to draw a stroke.');
        refreshHint(0);
      }
    }
  }

  svg.addEventListener('pointerup', (e) => endPointer(e, false), onOpts);
  svg.addEventListener('pointercancel', (e) => endPointer(e, true), onOpts);

  svg.addEventListener(
    'click',
    (e) => {
      if (signal && signal.aborted) return;
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      if (e.button !== undefined && e.button !== 0) return;
      if (tool === 'select') {
        if (panDrag || moveDrag || vertexDrag || togglePending) return;
        if (e.shiftKey) {
          // A real shift-click already toggled on pointerup (and set
          // suppressClick); this covers a click dispatched on its own.
          const toggleGroup = markGroup(e.target);
          if (toggleGroup) {
            const toggleId = Number(toggleGroup.getAttribute('data-mark'));
            if (toggleId && markById(toggleId)) {
              try {
                send({ op: 'toggle', id: toggleId });
              } catch (ignore) {
                // Host owns delivery.
              }
            }
          }
          return;
        }
        const group = markGroup(e.target);
        if (!group) {
          if (selectedId !== 0) {
            try {
              send({ op: 'select', id: 0 });
            } catch (ignore) {
              // Host owns delivery.
            }
          }
          return;
        }
        // Mark picks are sent on pointerup (click vs drag); nothing to do.
        return;
      }
      if (tool === 'pan' || inList(NEUTRAL_TOOLS, tool)) return;
      if (inList(FREE_TOOLS, tool)) return; // strokes complete on pointerup
      if (inkStroke || moveDrag || vertexDrag || panDrag) return;
      if (inList(SINGLE_TOOLS, tool)) {
        const single = cleanPoints([snapPoint(clientToSheet(e.clientX, e.clientY))], W, H);
        draft = [];
        cursor = null;
        clearPreview();
        try {
          send({ op: 'complete', points: single });
        } catch (ignore) {
          // Host owns delivery.
        }
        refreshHint(0);
        return;
      }
      const raw = clientToSheet(e.clientX, e.clientY);
      const snapped = snapPoint(raw);
      const from = draft[draft.length - 1];
      const p = cleanPoints([constrainAngle(snapped, from, e.shiftKey)], W, H)[0];
      // Drop consecutive duplicates (second half of a double-click adds one).
      const last = draft[draft.length - 1];
      if (last && dist(last, p) < 0.01) return;
      draft.push(p);
      if ((inList(TWO_TOOLS, tool) && draft.length >= 2) || (tool === 'arc' && draft.length === 3)) {
        const points = cleanPoints(draft, W, H);
        draft = [];
        cursor = null;
        clearPreview();
        if (inList(TWO_TOOLS, tool)) {
          sendTwoComplete(points);
        } else {
          try {
            send({ op: 'complete', points });
          } catch (ignore) {
            // Host owns delivery.
          }
        }
        refreshHint(0);
        return;
      }
      renderPreview(draft, cursor);
      refreshHint(draft.length);
    },
    onOpts,
  );

  svg.addEventListener(
    'dblclick',
    (e) => {
      if (signal && signal.aborted) return;
      if (tool === 'select' || tool === 'pan' || inList(NEUTRAL_TOOLS, tool)) return;
      if (inList(FREE_TOOLS, tool) || inList(SINGLE_TOOLS, tool)) return;
      if (draft.length === 0) return;
      e.preventDefault();
      suppressClick = true;
      // The double-click lands two points; drop the echo before closing.
      if (draft.length >= 2) {
        const a = draft[draft.length - 1];
        const b = draft[draft.length - 2];
        if (dist(a, b) * camera.k < 12) draft.pop();
      }
      finishDraft();
    },
    onOpts,
  );

  // Middle-click autoscroll suppression.
  svg.addEventListener(
    'auxclick',
    (e) => {
      if (e.button === 1) e.preventDefault();
    },
    onOpts,
  );

  // ---- public API ----
  applyTextCounters();
  ensureInitialView();
  refreshHint(0);
  updateBase();
  updateCompare();

  return {
    zoom(factor) {
      if (signal && signal.aborted) return camera.k;
      if (!Number.isFinite(factor) || factor <= 0) return camera.k;
      const size = stageSize();
      return zoomAt(factor, size.w / 2, size.h / 2);
    },
    zoomTo(percent) {
      if (signal && signal.aborted) return camera.k;
      return zoomToView(percent);
    },
    fit() {
      if (signal && signal.aborted) return false;
      return fitView();
    },
    frame(a, b) {
      if (signal && signal.aborted) return false;
      return frameView(a, b);
    },
    focus(x, y) {
      if (signal && signal.aborted) return false;
      return focusPoint(x, y);
    },
    finish() {
      if (signal && signal.aborted) return false;
      return finishDraft();
    },
    cancel() {
      if (signal && signal.aborted) return true;
      if (inkStroke || draft.length > 0) {
        inkStroke = null;
        draft = [];
        cursor = null;
        clearPreview();
        refreshHint(0);
        return true;
      }
      return false;
    },
    back() {
      if (signal && signal.aborted) return true;
      if (draft.length > 0) {
        draft.pop();
        renderPreview(draft, cursor);
        refreshHint(draft.length);
        return true;
      }
      return false;
    },
    compare(mode) {
      if (mode !== 'base' && mode !== 'both' && mode !== 'revision') {
        return camera.mode;
      }
      camera.mode = mode;
      if (!(signal && signal.aborted)) updateCompare();
      return camera.mode;
    },
  };
}
