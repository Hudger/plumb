import { test } from 'bun:test';
import assert from 'node:assert/strict';

import {
  BITONAL_THRESHOLD,
  adjustedLuminance,
  applyBitonal,
  applyMatrix,
  bitonalValue,
  cssMatrix,
  filterCss,
  invertMatrix,
  multiplyMatrix,
  normalizeProjection,
  projectedBounds,
  projectPoint,
  rectFromPoints,
  textCounterMatrix,
  totalMatrix,
  unprojectPoint,
  viewMatrix,
} from '../platform/projection.mjs';

const W = 1200;
const H = 800;
const EPS = 1e-9;

function approx(actual, expected, eps = 1e-6) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    'expected ' + actual + ' ~= ' + expected,
  );
}

function approxPoint(actual, expected, eps = 1e-6) {
  approx(actual.x, expected.x, eps);
  approx(actual.y, expected.y, eps);
}

test('normalizeProjection supplies defaults and clamps to the sheet ranges', () => {
  assert.deepEqual(normalizeProjection({}), {
    deskew: 0,
    mirrorX: false,
    mirrorY: false,
    brightness: 100,
    contrast: 100,
    invert: false,
    bitonal: false,
  });
  assert.deepEqual(normalizeProjection(undefined), normalizeProjection({}));
  const clamped = normalizeProjection({
    deskew: 42,
    brightness: 999,
    contrast: 0,
    mirrorX: true,
    invert: true,
  });
  assert.equal(clamped.deskew, 15);
  assert.equal(clamped.brightness, 200);
  assert.equal(clamped.contrast, 25);
  assert.equal(clamped.mirrorX, true);
  assert.equal(clamped.invert, true);
  assert.equal(normalizeProjection({ deskew: -20 }).deskew, -15);
  assert.equal(normalizeProjection({ brightness: 10 }).brightness, 25);
  assert.equal(normalizeProjection({ contrast: 400 }).contrast, 300);
  // Non-finite input falls back instead of poisoning a transform.
  assert.equal(normalizeProjection({ deskew: 'tilted' }).deskew, 0);
  assert.equal(normalizeProjection({ brightness: NaN }).brightness, 100);
  assert.equal(normalizeProjection({ mirrorX: 'false' }).mirrorX, false);
});

test('identity projection leaves every point unchanged', () => {
  for (const p of [{ x: 0, y: 0 }, { x: 137.5, y: 42.25 }, { x: W, y: H }]) {
    approxPoint(projectPoint(p, W, H, {}), p, EPS);
    approxPoint(unprojectPoint(p, W, H, {}), p, EPS);
  }
});

test('mirroring flips about the centre and keeps the centre fixed', () => {
  approxPoint(projectPoint({ x: 0, y: 100 }, W, H, { mirrorX: true }), { x: W, y: 100 });
  approxPoint(projectPoint({ x: 100, y: 0 }, W, H, { mirrorY: true }), { x: 100, y: H });
  approxPoint(
    projectPoint({ x: 0, y: 0 }, W, H, { mirrorX: true, mirrorY: true }),
    { x: W, y: H },
  );
  const centre = { x: W / 2, y: H / 2 };
  approxPoint(
    projectPoint(centre, W, H, { mirrorX: true, mirrorY: true, deskew: 12 }),
    centre,
    EPS,
  );
});

test('positive deskew rotates clockwise in y-down sheet space', () => {
  // A point due east of centre moves south (down) under a positive,
  // clockwise rotation of 15 degrees.
  const east = { x: W, y: H / 2 };
  const out = projectPoint(east, W, H, { deskew: 15 });
  const rad = (15 * Math.PI) / 180;
  approxPoint(out, {
    x: W / 2 + (W / 2) * Math.cos(rad),
    y: H / 2 + (W / 2) * Math.sin(rad),
  });
  assert.ok(out.y > H / 2);
  const neg = projectPoint(east, W, H, { deskew: -15 });
  assert.ok(neg.y < H / 2);
});

test('flip is applied before deskew rotation', () => {
  // Independent expected value: mirror (0,0) -> (W,0), then rotate that
  // about the centre by +10 degrees (clockwise, y-down formula).
  const rad = (10 * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = W - W / 2;
  const dy = 0 - H / 2;
  const expected = {
    x: W / 2 + dx * cos - dy * sin,
    y: H / 2 + dx * sin + dy * cos,
  };
  approxPoint(
    projectPoint({ x: 0, y: 0 }, W, H, { mirrorX: true, deskew: 10 }),
    expected,
  );
});

test('project/unproject round-trips for every correction combination', () => {
  const combos = [
    {},
    { deskew: 15 },
    { deskew: -15 },
    { deskew: 7.5 },
    { mirrorX: true },
    { mirrorY: true },
    { mirrorX: true, mirrorY: true },
    { mirrorX: true, deskew: 15 },
    { mirrorY: true, deskew: -12.25 },
    { mirrorX: true, mirrorY: true, deskew: 3 },
    { brightness: 180, contrast: 60, invert: true, bitonal: true },
  ];
  const points = [
    { x: 0, y: 0 },
    { x: W, y: H },
    { x: 123.4, y: 678.9 },
    { x: W / 2, y: H / 2 },
    { x: 999, y: 1 },
  ];
  for (const proj of combos) {
    for (const p of points) {
      const shown = projectPoint(p, W, H, proj);
      approxPoint(unprojectPoint(shown, W, H, proj), p, 1e-6);
    }
  }
});

test('matrix inverse round-trips and singular matrices return null', () => {
  const m = totalMatrix(W, H, { mirrorX: true, deskew: -9 }, 90, { x: 40, y: -17, k: 2.5 });
  const inv = invertMatrix(m);
  assert.ok(inv);
  const p = { x: 321, y: 654 };
  approxPoint(applyMatrix(inv, applyMatrix(m, p)), p, 1e-6);
  assert.equal(invertMatrix([0, 0, 0, 0, 5, 5]), null);
  // multiplyMatrix applies the right-hand matrix first.
  const shift = [1, 0, 0, 1, 10, 20];
  const scale = [2, 0, 0, 3, 0, 0];
  approxPoint(applyMatrix(multiplyMatrix(shift, scale), { x: 1, y: 1 }), { x: 12, y: 23 });
});

test('view and total matrices carry rotation plus camera scale/pan', () => {
  // Rotation 90 about the centre swaps the sheet axes.
  const view = viewMatrix(W, H, {}, 90);
  approxPoint(applyMatrix(view, { x: 0, y: 0 }), { x: W / 2 + H / 2, y: H / 2 - W / 2 });
  const total = totalMatrix(W, H, { mirrorY: true, deskew: 5 }, 180, { x: 30, y: 60, k: 0.5 });
  const inv = invertMatrix(total);
  const stage = applyMatrix(total, { x: 200, y: 700 });
  approxPoint(applyMatrix(inv, stage), { x: 200, y: 700 }, 1e-6);
  assert.match(cssMatrix(total), /^matrix\(-?[0-9.]/);
});

test('identity projection reproduces the previous paper transform', () => {
  // The pre-projection mapping: rotate about the centre by the view
  // rotation, scale by k, then translate by the camera offset.
  const oldMap = (rotDeg, p) => {
    const a = (rotDeg * Math.PI) / 180;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    const mx = (p.x - W / 2) * cos - (p.y - H / 2) * sin + W / 2;
    const my = (p.x - W / 2) * sin + (p.y - H / 2) * cos + H / 2;
    return { x: 33 + 1.7 * mx, y: -21 + 1.7 * my };
  };
  for (const rot of [0, 90, 180, 270]) {
    const total = totalMatrix(W, H, {}, rot, { x: 33, y: -21, k: 1.7 });
    for (const p of [{ x: 0, y: 0 }, { x: W, y: H }, { x: 375, y: 129 }]) {
      approxPoint(applyMatrix(total, p), oldMap(rot, p), 1e-9);
    }
  }
});

test('projected bounds grow under deskew and are unchanged by mirrors', () => {
  const plain = projectedBounds(W, H, {});
  assert.deepEqual(
    { minX: plain.minX, minY: plain.minY, width: plain.width, height: plain.height },
    { minX: 0, minY: 0, width: W, height: H },
  );
  const mirrored = projectedBounds(W, H, { mirrorX: true, mirrorY: true });
  approx(mirrored.width, W);
  approx(mirrored.height, H);
  const rad = (15 * Math.PI) / 180;
  const tilted = projectedBounds(W, H, { deskew: 15 });
  approx(tilted.width, W * Math.cos(rad) + H * Math.sin(rad));
  approx(tilted.height, W * Math.sin(rad) + H * Math.cos(rad));
  assert.ok(tilted.minX < 0 && tilted.minY < 0);
});

test('text counter-transform keeps glyphs readable at the projected anchor', () => {
  const combos = [
    { deskew: 10 },
    { deskew: -15 },
    { mirrorX: true },
    { mirrorY: true },
    { mirrorX: true, deskew: -7 },
    { mirrorX: true, mirrorY: true, deskew: 15 },
  ];
  const pivot = { x: 300, y: 250 };
  for (const proj of combos) {
    const counter = textCounterMatrix(W, H, proj, pivot);
    // The anchor itself lands exactly where the projection puts it.
    const shownAnchor = projectPoint(applyMatrix(counter, pivot), W, H, proj);
    approxPoint(shownAnchor, projectPoint(pivot, W, H, proj), 1e-6);
    // A point 10 units east in text-local space is still due east on
    // screen: glyphs are neither mirrored nor tilted by the projection.
    const localEast = applyMatrix(counter, { x: pivot.x + 10, y: pivot.y });
    const shownEast = projectPoint(localEast, W, H, proj);
    approxPoint(shownEast, { x: shownAnchor.x + 10, y: shownAnchor.y }, 1e-6);
  }
  // Identity projection: counter-transform is the identity.
  const identity = textCounterMatrix(W, H, {}, pivot);
  approxPoint(applyMatrix(identity, { x: 9, y: 9 }), { x: 9, y: 9 }, EPS);
});

test('rectFromPoints normalizes corner order and clamps to the sheet', () => {
  assert.deepEqual(rectFromPoints({ x: 300, y: 400 }, { x: 100, y: 50 }, W, H), {
    x: 100,
    y: 50,
    x2: 300,
    y2: 400,
    width: 200,
    height: 350,
  });
  const clamped = rectFromPoints({ x: -50, y: 10 }, { x: W + 50, y: H + 5 }, W, H);
  assert.deepEqual(
    { x: clamped.x, y: clamped.y, width: clamped.width, height: clamped.height },
    { x: 0, y: 10, width: W, height: H - 10 },
  );
  const point = rectFromPoints({ x: 5, y: 6 }, { x: 5, y: 6 }, W, H);
  assert.equal(point.width, 0);
  assert.equal(point.height, 0);
  assert.equal(rectFromPoints({ x: NaN, y: 0 }, { x: 1, y: 1 }, W, H), null);
  assert.equal(rectFromPoints(null, { x: 1, y: 1 }, W, H), null);
});

test('filterCss emits brightness, contrast and invert in pipeline order', () => {
  assert.equal(filterCss({}), '');
  assert.equal(filterCss({ brightness: 100, contrast: 100 }), '');
  assert.equal(filterCss({ brightness: 150 }), 'brightness(150%)');
  assert.equal(filterCss({ contrast: 80 }), 'contrast(80%)');
  assert.equal(filterCss({ invert: true }), 'invert(100%)');
  assert.equal(
    filterCss({ brightness: 120, contrast: 90, invert: true }),
    'brightness(120%) contrast(90%) invert(100%)',
  );
  // Bitonal alone adds no CSS filter; it is a pixel step (applyBitonal).
  assert.equal(filterCss({ bitonal: true }), '');
  // Out-of-range values are clamped through normalizeProjection.
  assert.equal(filterCss({ brightness: 999 }), 'brightness(200%)');
});

test('bitonal threshold splits adjusted luminance at 128', () => {
  assert.equal(BITONAL_THRESHOLD, 128);
  assert.equal(bitonalValue(0, 0, 0, {}), 0);
  assert.equal(bitonalValue(255, 255, 255, {}), 255);
  assert.equal(bitonalValue(127, 127, 127, {}), 0);
  assert.equal(bitonalValue(128, 128, 128, {}), 255);
  // Rec.601 luma: pure red reads dark, pure green reads light.
  assert.equal(bitonalValue(255, 0, 0, {}), 0);
  assert.equal(bitonalValue(0, 255, 0, {}), 255);
  assert.equal(bitonalValue(0, 0, 255, {}), 0);
  approx(adjustedLuminance(100, {}), 100);
  approx(adjustedLuminance(100, { brightness: 200 }), 200);
  approx(adjustedLuminance(100, { contrast: 200 }), 72.5);
  approx(adjustedLuminance(100, { invert: true }), 155);
  assert.equal(adjustedLuminance(255, { brightness: 200 }), 255);
});

test('applyBitonal thresholds a pixel copy and preserves alpha', () => {
  const data = new Uint8ClampedArray([
    127, 127, 127, 200,
    128, 128, 128, 255,
    255, 0, 0, 90,
    0, 255, 0, 0,
  ]);
  const out = applyBitonal(data, {});
  assert.equal(out, data);
  assert.deepEqual([...data], [
    0, 0, 0, 200,
    255, 255, 255, 255,
    0, 0, 0, 90,
    255, 255, 255, 0,
  ]);
  // Brightness 200 lifts a mid-dark pixel over the threshold.
  const lifted = new Uint8ClampedArray([70, 70, 70, 255]);
  applyBitonal(lifted, { brightness: 200 });
  assert.deepEqual([...lifted], [255, 255, 255, 255]);
  const unlifted = new Uint8ClampedArray([70, 70, 70, 255]);
  applyBitonal(unlifted, {});
  assert.deepEqual([...unlifted], [0, 0, 0, 255]);
  // Invert flips the threshold outcome.
  const inverted = new Uint8ClampedArray([200, 200, 200, 255, 40, 40, 40, 255]);
  applyBitonal(inverted, { invert: true });
  assert.deepEqual([...inverted], [0, 0, 0, 255, 255, 255, 255, 255]);
});
