// platform/projection.mjs
//
// Shared, reversible display projection for one sheet.
//
// Stored sheet coordinates are canonical: marks, the base artwork, the
// revision comparison and SVG text all live in the original W x H space
// (x right, y down). A projection only changes how that space is shown:
//
//   1. mirrorX / mirrorY flip about the sheet centre, then
//   2. deskew rotates about the sheet centre.
//
// Positive deskew rotates the displayed sheet clockwise in screen
// coordinates (the CSS convention already used for page.rotation):
// a positive value straightens a scan that leans counter-clockwise.
// Ranges match the sheet fields owned by the host:
//   deskew     degrees,   -15..15,   default 0
//   brightness percent,    25..200,  default 100
//   contrast   percent,    25..300,  default 100
//   mirrorX, mirrorY, invert, bitonal: booleans, default false
//
// Every mapping in canvas.mjs (gestures, snap, focus, fit, zoom, frame and
// print) goes through these matrices and their inverses, so a point made
// on screen always lands back in original sheet coordinates. Nothing here
// mutates the page object or the source artwork; bitonal thresholding is
// applied to a caller-owned pixel copy (see applyBitonal).
//
// Matrices are [a, b, c, d, e, f] with
//   x' = a*x + c*y + e
//   y' = b*x + d*y + f
// matching SVG / CSS matrix() order.

export const DESKEW_MIN = -15;
export const DESKEW_MAX = 15;
export const BRIGHTNESS_MIN = 25;
export const BRIGHTNESS_MAX = 200;
export const CONTRAST_MIN = 25;
export const CONTRAST_MAX = 300;
export const BITONAL_THRESHOLD = 128;

export const DEFAULT_PROJECTION = Object.freeze({
  deskew: 0,
  mirrorX: false,
  mirrorY: false,
  brightness: 100,
  contrast: 100,
  invert: false,
  bitonal: false,
});

function finiteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampTo(value, lo, hi, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

function truthy(value) {
  return (
    value === true ||
    value === 1 ||
    value === 'true' ||
    value === 'yes'
  );
}

// Read the projection fields from a sheet/page-like object (or an already
// normalized projection) into a complete, clamped projection. Missing or
// non-finite numeric fields fall back to the defaults above rather than
// propagating NaN into a transform.
export function normalizeProjection(page) {
  const src = page && typeof page === 'object' ? page : {};
  return {
    deskew: clampTo(src.deskew, DESKEW_MIN, DESKEW_MAX, DEFAULT_PROJECTION.deskew),
    mirrorX: truthy(src.mirrorX),
    mirrorY: truthy(src.mirrorY),
    brightness: clampTo(
      src.brightness,
      BRIGHTNESS_MIN,
      BRIGHTNESS_MAX,
      DEFAULT_PROJECTION.brightness,
    ),
    contrast: clampTo(
      src.contrast,
      CONTRAST_MIN,
      CONTRAST_MAX,
      DEFAULT_PROJECTION.contrast,
    ),
    invert: truthy(src.invert),
    bitonal: truthy(src.bitonal),
  };
}

export function identityMatrix() {
  return [1, 0, 0, 1, 0, 0];
}

// Composition: multiply(outer, inner) applies inner first, then outer.
export function multiplyMatrix(outer, inner) {
  const [a2, b2, c2, d2, e2, f2] = outer;
  const [a1, b1, c1, d1, e1, f1] = inner;
  return [
    a2 * a1 + c2 * b1,
    b2 * a1 + d2 * b1,
    a2 * c1 + c2 * d1,
    b2 * c1 + d2 * d1,
    a2 * e1 + c2 * f1 + e2,
    b2 * e1 + d2 * f1 + f2,
  ];
}

export function applyMatrix(m, p) {
  return {
    x: m[0] * p.x + m[2] * p.y + m[4],
    y: m[1] * p.x + m[3] * p.y + m[5],
  };
}

export function invertMatrix(m) {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || det === 0) return null;
  const ia = d / det;
  const ib = -b / det;
  const ic = -c / det;
  const id = a / det;
  return [
    ia,
    ib,
    ic,
    id,
    -(ia * e + ic * f),
    -(ib * e + id * f),
  ];
}

function translationMatrix(tx, ty) {
  return [1, 0, 0, 1, tx, ty];
}

// Rotation about the sheet centre. Positive angle is clockwise in the
// y-down sheet/screen space: east of centre moves south.
export function rotationAboutCentreMatrix(width, height, deg) {
  const a = (deg * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const cx = width / 2;
  const cy = height / 2;
  const rot = [cos, sin, -sin, cos, 0, 0];
  return multiplyMatrix(
    translationMatrix(cx, cy),
    multiplyMatrix(rot, translationMatrix(-cx, -cy)),
  );
}

// Original sheet -> corrected sheet: flip about the centre first, then
// deskew-rotate about the centre.
export function projectionMatrix(width, height, proj) {
  const p = normalizeProjection(proj);
  const flip = [
    p.mirrorX ? -1 : 1,
    0,
    0,
    p.mirrorY ? -1 : 1,
    0,
    0,
  ];
  const aboutCentreFlip = multiplyMatrix(
    translationMatrix(width / 2, height / 2),
    multiplyMatrix(flip, translationMatrix(-width / 2, -height / 2)),
  );
  const rotate = rotationAboutCentreMatrix(width, height, p.deskew);
  return multiplyMatrix(rotate, aboutCentreFlip);
}

export function projectPoint(p, width, height, proj) {
  return applyMatrix(projectionMatrix(width, height, proj), p);
}

export function unprojectPoint(p, width, height, proj) {
  const inv = invertMatrix(projectionMatrix(width, height, proj));
  return inv ? applyMatrix(inv, p) : { x: p.x, y: p.y };
}

// Axis-aligned bounds of the four projected sheet corners, in corrected
// sheet coordinates. Mirroring keeps the original rectangle; deskew grows
// it. Used for fit/frame and for sizing printed output.
export function projectedBounds(width, height, proj) {
  const m = projectionMatrix(width, height, proj);
  const corners = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ].map((corner) => applyMatrix(m, corner));
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

// Original sheet -> view space (before camera pan/zoom):
// view rotation (page.rotation, about the centre) after the projection.
export function viewMatrix(width, height, proj, rotationDeg) {
  const rot = finiteNumber(rotationDeg, 0);
  return multiplyMatrix(
    rotationAboutCentreMatrix(width, height, rot),
    projectionMatrix(width, height, proj),
  );
}

// Original sheet -> stage CSS pixels: translate/scale the view matrix.
// camera is {x, y, k}; missing/invalid entries read as 0, 0, 1.
export function totalMatrix(width, height, proj, rotationDeg, camera) {
  const cam = camera && typeof camera === 'object' ? camera : {};
  const k = Number(cam.k);
  const scale = Number.isFinite(k) && k > 0 ? k : 1;
  const tx = finiteNumber(cam.x, 0);
  const ty = finiteNumber(cam.y, 0);
  const cameraM = multiplyMatrix(
    translationMatrix(tx, ty),
    [scale, 0, 0, scale, 0, 0],
  );
  return multiplyMatrix(cameraM, viewMatrix(width, height, proj, rotationDeg));
}

function formatNumber(n) {
  const rounded = Math.round(n * 1e6) / 1e6;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

// CSS matrix(...) / SVG matrix(...) string. Both use [a,b,c,d,e,f] order.
export function cssMatrix(m) {
  return 'matrix(' + m.map(formatNumber).join(',') + ')';
}

// Same string, named for SVG transform attributes.
export const svgMatrix = cssMatrix;

// Local counter-transform for an SVG text anchored at pivot: applying it
// to the text's own coordinates cancels the projection's rotation/flip
// linear part about the anchor, while the anchor itself still lands where
// the projection puts it. The result is glyphs that stay readable (not
// mirrored, not tilted by the deskew) at the projected position.
export function textCounterMatrix(width, height, proj, pivot) {
  const inv = invertMatrix(projectionMatrix(width, height, proj));
  if (!inv || !pivot || !Number.isFinite(pivot.x) || !Number.isFinite(pivot.y)) {
    return identityMatrix();
  }
  const linear = [inv[0], inv[1], inv[2], inv[3], 0, 0];
  return multiplyMatrix(
    translationMatrix(pivot.x, pivot.y),
    multiplyMatrix(linear, translationMatrix(-pivot.x, -pivot.y)),
  );
}

// CSS filter for the non-pixel display adjustments, in the same order the
// bitonal pipeline applies them: brightness, then contrast, then invert.
// Empty string means "no filter". Bitonal is a pixel step and is handled
// by applyBitonal; when a baked bitonal rendition is shown the caller
// uses 'none' instead of this filter so whites stay white.
export function filterCss(proj) {
  const p = normalizeProjection(proj);
  const parts = [];
  if (p.brightness !== 100) parts.push('brightness(' + formatNumber(p.brightness) + '%)');
  if (p.contrast !== 100) parts.push('contrast(' + formatNumber(p.contrast) + '%)');
  if (p.invert) parts.push('invert(100%)');
  return parts.join(' ');
}

export function luminance255(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

// One luminance value (0..255) through brightness -> contrast -> invert,
// clamped back to 0..255. Mirrors the CSS filter math in filterCss.
export function adjustedLuminance(lum, proj) {
  const p = normalizeProjection(proj);
  let v = (finiteNumber(lum, 0) / 255) * (p.brightness / 100);
  v = (v - 0.5) * (p.contrast / 100) + 0.5;
  if (p.invert) v = 1 - v;
  return Math.min(255, Math.max(0, v * 255));
}

// Real bitonal value for one pixel: adjusted luminance at or above the
// threshold becomes white (255), below becomes black (0).
export function bitonalValue(r, g, b, proj) {
  return adjustedLuminance(luminance255(r, g, b), proj) >= BITONAL_THRESHOLD
    ? 255
    : 0;
}

// Threshold an RGBA pixel array in place. The caller owns the array (a
// copy drawn to an offscreen canvas in canvas.mjs); alpha is preserved
// and the source artwork is never touched. Returns the same array.
export function applyBitonal(data, proj) {
  const p = normalizeProjection(proj);
  if (!data || typeof data.length !== 'number') return data;
  // Inline the per-pixel pipeline (same math as bitonalValue) so large
  // scans do not renormalize the projection for every pixel.
  const brightness = p.brightness / 100;
  const contrast = p.contrast / 100;
  for (let i = 0; i + 3 < data.length; i += 4) {
    let v = (luminance255(data[i], data[i + 1], data[i + 2]) / 255) * brightness;
    v = (v - 0.5) * contrast + 0.5;
    if (p.invert) v = 1 - v;
    const out = v * 255 >= BITONAL_THRESHOLD ? 255 : 0;
    data[i] = out;
    data[i + 1] = out;
    data[i + 2] = out;
  }
  return data;
}

// Normalized rectangle from two opposite corners, clamped to the sheet.
// Either corner order works. Returns null for non-finite input.
export function rectFromPoints(a, b, width, height) {
  if (!a || !b) return null;
  const vals = [a.x, a.y, b.x, b.y, width, height];
  if (!vals.every(Number.isFinite) || width < 1 || height < 1) return null;
  const x1 = Math.min(width, Math.max(0, Math.min(a.x, b.x)));
  const x2 = Math.min(width, Math.max(0, Math.max(a.x, b.x)));
  const y1 = Math.min(height, Math.max(0, Math.min(a.y, b.y)));
  const y2 = Math.min(height, Math.max(0, Math.max(a.y, b.y)));
  return {
    x: x1,
    y: y1,
    x2,
    y2,
    width: x2 - x1,
    height: y2 - y1,
  };
}
