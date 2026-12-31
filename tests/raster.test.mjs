import { tmpdir } from 'node:os';
import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, loadImage } from "@napi-rs/canvas";

import { engine } from "../platform/engine.mjs";
import { IMPORT_LIMITS, PlanImportError } from "../platform/import.mjs";
import { decodeFiles, renderSheet } from "../desktop/raster.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRATCH = `${tmpdir()}/plumb-raster-tests-${process.pid}-${Date.now()}`;
mkdirSync(SCRATCH, { recursive: true });
let scratchCount = 0;
function scratchFile(name) {
  scratchCount += 1;
  return `${SCRATCH}/${scratchCount}-${name}`;
}

// ---------------------------------------------------------------------------
// Fixture and pixel helpers

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    let c = (crc ^ bytes[i]) & 0xff;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function pngWithPpi(width, height, ppm, draw) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  draw(context, canvas);
  const base = await canvas.encode("png");
  const chunk = Buffer.alloc(17);
  chunk.writeUInt32BE(9, 0);
  chunk.write("pHYs", 4, "ascii");
  chunk.writeUInt32BE(ppm, 8);
  chunk.writeUInt32BE(ppm, 12);
  chunk.writeUInt8(1, 16);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(chunk.subarray(4, 17)), 0);
  const iend = base.length - 12;
  return Buffer.concat([base.subarray(0, iend), chunk, crc, base.subarray(iend)]);
}

function tiffMulti(pages) {
  const entries = 12;
  const ifdSize = 2 + entries * 12 + 4;
  let nextOffset = 8 + pages.length * ifdSize;
  const rationalOffset = nextOffset;
  nextOffset += 8;
  const dataOffsets = [];
  for (const page of pages) {
    dataOffsets.push(nextOffset);
    nextOffset += page.width * page.height;
  }
  const buffer = Buffer.alloc(nextOffset);
  buffer.write("II", 0, "ascii");
  buffer.writeUInt16LE(42, 2);
  buffer.writeUInt32LE(8, 4);
  buffer.writeUInt32LE(150, rationalOffset);
  buffer.writeUInt32LE(1, rationalOffset + 4);
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    const ifd = 8 + index * ifdSize;
    buffer.writeUInt16LE(entries, ifd);
    let entry = 0;
    const writeEntry = (tag, type, count, value) => {
      const offset = ifd + 2 + entry * 12;
      buffer.writeUInt16LE(tag, offset);
      buffer.writeUInt16LE(type, offset + 2);
      buffer.writeUInt32LE(count, offset + 4);
      if (type === 3) buffer.writeUInt16LE(value, offset + 8);
      else buffer.writeUInt32LE(value, offset + 8);
      entry += 1;
    };
    writeEntry(256, 4, 1, page.width);
    writeEntry(257, 4, 1, page.height);
    writeEntry(258, 3, 1, 8);
    writeEntry(259, 3, 1, 1);
    writeEntry(262, 3, 1, 1);
    writeEntry(273, 4, 1, dataOffsets[index]);
    writeEntry(277, 3, 1, 1);
    writeEntry(278, 4, 1, page.height);
    writeEntry(279, 4, 1, page.width * page.height);
    writeEntry(282, 5, 1, rationalOffset);
    writeEntry(283, 5, 1, rationalOffset);
    writeEntry(296, 3, 1, 2);
    buffer.writeUInt32LE(
      index === pages.length - 1 ? 0 : ifd + ifdSize,
      ifd + 2 + entries * 12,
    );
    buffer.set(page.pixels, dataOffsets[index]);
  }
  return buffer;
}

async function dataUrlFromCanvas(width, height, draw, kind = "png") {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  draw(context, canvas);
  const bytes = await canvas.encode(kind === "jpeg" ? "jpeg" : "png", 92);
  const mime = kind === "jpeg" ? "image/jpeg" : "image/png";
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

function whiteDataUrl(width, height) {
  return dataUrlFromCanvas(width, height, (context) => {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
  });
}

async function rgbaOf(source) {
  const image = await loadImage(source);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  return {
    width: image.width,
    height: image.height,
    data: context.getImageData(0, 0, image.width, image.height).data,
  };
}

function pixelAt(rendered, x, y) {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || iy < 0 || ix >= rendered.width || iy >= rendered.height) {
    return [0, 0, 0, 0];
  }
  const offset = (iy * rendered.width + ix) * 4;
  return [
    rendered.data[offset],
    rendered.data[offset + 1],
    rendered.data[offset + 2],
    rendered.data[offset + 3],
  ];
}

function countPixels(rendered, x0, y0, x1, y1, predicate) {
  let count = 0;
  const left = Math.max(0, Math.floor(x0));
  const top = Math.max(0, Math.floor(y0));
  const right = Math.min(rendered.width, Math.ceil(x1));
  const bottom = Math.min(rendered.height, Math.ceil(y1));
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const offset = (y * rendered.width + x) * 4;
      if (
        predicate(
          rendered.data[offset],
          rendered.data[offset + 1],
          rendered.data[offset + 2],
          rendered.data[offset + 3],
        )
      ) {
        count += 1;
      }
    }
  }
  return count;
}

function bboxIn(rendered, x0, y0, x1, y1, predicate) {
  let n = 0;
  let minX = Infinity;
  let maxX = -1;
  let minY = Infinity;
  let maxY = -1;
  const left = Math.max(0, Math.floor(x0));
  const top = Math.max(0, Math.floor(y0));
  const right = Math.min(rendered.width, Math.ceil(x1));
  const bottom = Math.min(rendered.height, Math.ceil(y1));
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const offset = (y * rendered.width + x) * 4;
      if (
        predicate(
          rendered.data[offset],
          rendered.data[offset + 1],
          rendered.data[offset + 2],
          rendered.data[offset + 3],
        )
      ) {
        n += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { n, minX, maxX, minY, maxY, width: maxX - minX, height: maxY - minY };
}

function near(actual, expected, tolerance) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `expected ${actual} ~= ${expected} (±${tolerance})`,
  );
}

function colorNear(pixel, expected, tolerance = 6) {
  for (let channel = 0; channel < 3; channel += 1) {
    near(pixel[channel], expected[channel], tolerance);
  }
}

const isDark = (r, g, b, a) => a > 200 && r < 90 && g < 90 && b < 90;
const isWhite = (r, g, b, a) => a > 240 && r > 245 && g > 245 && b > 245;

let sampleCache = null;
function sample() {
  if (!sampleCache) {
    const run = engine(readFileSync(ROOT + "target/plumb.wasm"));
    const { project } = run({ action: { op: "sample" } });
    sampleCache = {
      run,
      project,
      src:
        "data:image/png;base64," +
        readFileSync(ROOT + "target/sample-ground.png").toString("base64"),
      revisionSrc:
        "data:image/png;base64," +
        readFileSync(ROOT + "target/sample-revision.png").toString("base64"),
    };
  }
  return sampleCache;
}

function sampleOverlay(view = {}) {
  const { run, project } = sample();
  const result = run({ project, view: { sheet: 1, tab: "takeoff", ...view } });
  const match = /<svg id='drawing'[^>]*>([\s\S]*?)<g id='preview'>/.exec(result.body);
  assert.ok(match, "engine should render the sheet overlay SVG");
  return match[1];
}

// ---------------------------------------------------------------------------
// decodeFiles

test("decodeFiles decodes the multipage PDF fixture with artwork, text and word boxes", async () => {
  const pdfPath = fileURLToPath(new URL("./fixtures/pages.pdf", import.meta.url));
  const pages = await decodeFiles([pdfPath]);
  assert.equal(pages.length, 3);
  const expectedText = [
    "PLUMB TEST PLAN\nPAGE ONE",
    "FLOOR PLAN\nROOM 101",
    "SHEET A2\nEXTERIOR ELEVATION",
  ];
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    assert.equal(page.name, `pages.pdf#${index + 1}`);
    assert.equal(page.width, 1275);
    assert.equal(page.height, 1650);
    near(page.ppi, 150, 0.5);
    assert.ok(page.src.startsWith("data:image/png;base64,"));
    assert.equal(page.text, expectedText[index]);
    assert.ok(page.words.length >= 4);
    for (const word of page.words) {
      assert.equal(typeof word.text, "string");
      assert.ok(word.text.length > 0);
      for (const key of ["x", "y", "w", "h"]) {
        assert.ok(Number.isFinite(word[key]), `word.${key} should be finite`);
      }
      assert.ok(word.x >= 0 && word.x + word.w <= page.width + 0.01);
      assert.ok(word.y >= 0 && word.y + word.h <= page.height + 0.01);
      assert.ok(word.w > 0 && word.h > 0);
    }
    const rendered = await rgbaOf(page.src);
    assert.equal(rendered.width, 1275);
    assert.equal(rendered.height, 1650);
    assert.ok(isWhite(...pixelAt(rendered, 2, 2)), "page paper should be white");
    const dark = countPixels(rendered, 0, 0, page.width, page.height, isDark);
    assert.ok(dark > 300, `page ${index + 1} should show rendered ink`);
  }

  // Word boxes share raster coordinates with the rendered PDF page.
  const page2 = pages[1];
  assert.deepEqual(
    page2.words.map((word) => word.text),
    ["FLOOR", "PLAN", "ROOM", "101"],
  );
  const rendered2 = await rgbaOf(page2.src);
  for (const word of page2.words) {
    const ink = countPixels(
      rendered2,
      word.x,
      word.y,
      word.x + word.w,
      word.y + word.h,
      (r, g, b, a) => a > 200 && r < 200 && g < 200 && b < 200,
    );
    assert.ok(ink > 3, `word "${word.text}" should cover visible glyph pixels`);
  }
  const first = page2.words[0];
  near(first.x, 150, 1);
  near(first.y, 141.67, 1);
  near(first.h, 50, 1);
  assert.notEqual(pages[0].src, pages[1].src);
  assert.notEqual(pages[1].src, pages[2].src);
});

test("decodeFiles decodes PNG, JPEG and multipage TIFF with limits and clean errors", async () => {
  const pngPath = scratchFile("sample.png");
  writeFileSync(
    pngPath,
    await pngWithPpi(120, 80, 3937, (context) => {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, 120, 80);
      context.fillStyle = "#123456";
      context.fillRect(10, 10, 30, 20);
    }),
  );
  const jpegPath = scratchFile("sample.jpg");
  {
    const canvas = createCanvas(90, 60);
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 90, 60);
    context.fillStyle = "#000000";
    context.fillRect(20, 15, 40, 20);
    writeFileSync(jpegPath, await canvas.encode("jpeg", 92));
  }
  const pixels1 = new Uint8Array(40 * 30);
  const pixels2 = new Uint8Array(60 * 20);
  for (let y = 0; y < 30; y += 1) {
    for (let x = 0; x < 40; x += 1) {
      pixels1[y * 40 + x] = x < 20 && y < 15 ? 40 : 230;
    }
  }
  for (let y = 0; y < 20; y += 1) {
    for (let x = 0; x < 60; x += 1) {
      pixels2[y * 60 + x] = x < 30 && y < 10 ? 60 : 220;
    }
  }
  const tiffPath = scratchFile("multi.tiff");
  writeFileSync(
    tiffPath,
    tiffMulti([
      { width: 40, height: 30, pixels: pixels1 },
      { width: 60, height: 20, pixels: pixels2 },
    ]),
  );

  assert.deepEqual(await decodeFiles([]), []);
  assert.deepEqual(await decodeFiles(null), []);

  const pages = await decodeFiles([pngPath, jpegPath, tiffPath]);
  assert.deepEqual(
    pages.map((page) => page.name),
    [
      basename(pngPath),
      basename(jpegPath),
      `${basename(tiffPath)}#1`,
      `${basename(tiffPath)}#2`,
    ],
  );
  assert.deepEqual(
    pages.map((page) => [page.width, page.height]),
    [
      [120, 80],
      [90, 60],
      [40, 30],
      [60, 20],
    ],
  );
  near(pages[0].ppi, 100, 0.1);
  assert.equal(pages[1].ppi, 0);
  near(pages[2].ppi, 150, 0.1);
  near(pages[3].ppi, 150, 0.1);
  for (const page of pages) {
    assert.equal(page.text, "");
    assert.deepEqual(page.words, []);
    assert.ok(page.src.startsWith("data:image/png;base64,"));
  }

  const decodedPng = await rgbaOf(pages[0].src);
  colorNear(pixelAt(decodedPng, 20, 20), [0x12, 0x34, 0x56], 4);
  assert.ok(isWhite(...pixelAt(decodedPng, 2, 2)));

  const decodedJpeg = await rgbaOf(pages[1].src);
  assert.ok(
    countPixels(decodedJpeg, 30, 20, 50, 30, (r, g, b) => r < 40 && g < 40 && b < 40) >
      100,
  );
  assert.ok(isWhite(...pixelAt(decodedJpeg, 2, 2)));

  const decodedTiff1 = await rgbaOf(pages[2].src);
  assert.ok(
    countPixels(decodedTiff1, 5, 5, 18, 13, (r, g, b) => r < 110 && g < 110 && b < 110) >
      50,
  );
  assert.ok(
    countPixels(decodedTiff1, 25, 20, 38, 28, (r, g, b) => r > 180 && g > 180 && b > 180) >
      50,
  );
  const decodedTiff2 = await rgbaOf(pages[3].src);
  assert.ok(
    countPixels(decodedTiff2, 5, 2, 28, 8, (r, g, b) => r < 120 && g < 120 && b < 120) >
      50,
  );
  assert.ok(
    countPixels(decodedTiff2, 35, 12, 55, 18, (r, g, b) => r > 190 && g > 190 && b > 190) >
      50,
  );

  // EXIF orientation is honored (Skia reports oriented dimensions).
  {
    const canvas = createCanvas(80, 40);
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 80, 40);
    context.fillStyle = "#e01010";
    context.fillRect(2, 2, 14, 14); // top-left
    context.fillStyle = "#1030e0";
    context.fillRect(64, 24, 14, 14); // bottom-right
    const jpeg = await canvas.encode("jpeg", 95);
    const tiff = Buffer.alloc(8 + 2 + 12 + 4);
    tiff.write("II", 0, "ascii");
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(274, 10);
    tiff.writeUInt16LE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(6, 18);
    tiff.writeUInt32LE(0, 22);
    const payload = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
    const segment = Buffer.alloc(4 + payload.length);
    segment[0] = 0xff;
    segment[1] = 0xe1;
    segment.writeUInt16BE(payload.length + 2, 2);
    payload.copy(segment, 4);
    const rotated = Buffer.concat([
      jpeg.subarray(0, 2),
      segment,
      jpeg.subarray(2),
    ]);
    const exifPath = scratchFile("rotated.jpg");
    writeFileSync(exifPath, rotated);
    const exifPages = await decodeFiles([exifPath]);
    assert.equal(exifPages.length, 1);
    assert.deepEqual([exifPages[0].width, exifPages[0].height], [40, 80]);
    const exifRendered = await rgbaOf(exifPages[0].src);
    assert.ok(
      countPixels(exifRendered, 24, 2, 38, 16, (r, g, b) => r > 170 && g < 90 && b < 90) >
        20,
      "orientation 6 rotates the red marker to the top-right",
    );
    assert.ok(
      countPixels(exifRendered, 2, 64, 16, 78, (r, g, b) => b > 160 && r < 110 && g < 130) >
        20,
      "orientation 6 rotates the blue marker to the bottom-left",
    );
    assert.ok(isWhite(...pixelAt(exifRendered, 20, 40)));
  }

  const notesPath = scratchFile("notes.txt");
  writeFileSync(notesPath, "hello");
  await assert.rejects(
    decodeFiles([notesPath]),
    (error) => error instanceof PlanImportError && error.code === "UNSUPPORTED_TYPE",
  );

  const emptyPath = scratchFile("empty.pdf");
  writeFileSync(emptyPath, "");
  await assert.rejects(
    decodeFiles([emptyPath]),
    (error) => error instanceof PlanImportError && error.code === "CORRUPT_FILE",
  );

  const corruptPath = scratchFile("corrupt.png");
  writeFileSync(corruptPath, "not a png");
  await assert.rejects(
    decodeFiles([corruptPath]),
    (error) =>
      error instanceof PlanImportError &&
      error.code === "CORRUPT_FILE" &&
      error.fileName === basename(corruptPath),
  );

  const bigTiffPath = scratchFile("big.tiff");
  const bigTiff = Buffer.alloc(16);
  bigTiff.write("II", 0, "ascii");
  bigTiff.writeUInt16LE(43, 2);
  bigTiff.writeUInt32LE(8, 4);
  writeFileSync(bigTiffPath, bigTiff);
  await assert.rejects(
    decodeFiles([bigTiffPath]),
    (error) => error instanceof PlanImportError && error.code === "UNSUPPORTED_TYPE",
  );

  await assert.rejects(
    decodeFiles([scratchFile("missing.pdf")]),
    (error) => error instanceof PlanImportError && error.code === "DECODE_FAILED",
  );

  const tooMany = Array.from(
    { length: IMPORT_LIMITS.maxFiles + 1 },
    (_, index) => `/nonexistent/${index}.pdf`,
  );
  await assert.rejects(
    decodeFiles(tooMany),
    (error) => error instanceof PlanImportError && error.code === "TOO_MANY_FILES",
  );

  const oversizedPath = scratchFile("oversized.bin");
  const oversizedFd = openSync(oversizedPath, "w");
  ftruncateSync(oversizedFd, IMPORT_LIMITS.maxFileBytes + 1);
  closeSync(oversizedFd);
  await assert.rejects(
    decodeFiles([oversizedPath]),
    (error) => error instanceof PlanImportError && error.code === "FILE_TOO_LARGE",
  );

  const chunkPath = scratchFile("chunk.bin");
  const chunkFd = openSync(chunkPath, "w");
  ftruncateSync(chunkFd, IMPORT_LIMITS.maxFileBytes);
  closeSync(chunkFd);
  await assert.rejects(
    decodeFiles([chunkPath, chunkPath, chunkPath]),
    (error) =>
      error instanceof PlanImportError && error.code === "TOTAL_INPUT_TOO_LARGE",
  );

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    decodeFiles([pngPath], { signal: controller.signal }),
    (error) => error.name === "AbortError",
  );
});

// ---------------------------------------------------------------------------
// renderSheet: sample artwork, marks, labels, legend

test("renderSheet composites sample artwork, marks, filtered areas and labels", async () => {
  const { project, src } = sample();
  const sheet = project.sheets[0];
  const overlay = sampleOverlay({ legend: true });
  assert.match(overlay, /129\.92/);
  assert.match(overlay, /White oak/);

  const buffer = await renderSheet({ sheet, src, overlay, mode: "base" });
  assert.ok(Buffer.isBuffer(buffer));
  assert.deepEqual([...buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const rendered = await rgbaOf(buffer);
  assert.equal(rendered.width, 3000);
  assert.equal(rendered.height, 2100);
  assert.ok(isWhite(...pixelAt(rendered, 2, 2)), "sheet paper is white");
  assert.equal(pixelAt(rendered, 10, 10)[3], 255);

  // Natural sample artwork and notes are really visible.
  const dark = countPixels(rendered, 0, 0, 3000, 2100, isDark);
  assert.ok(dark > 50000, `sample artwork should contain ink, saw ${dark}`);
  const nonWhite = countPixels(
    rendered,
    0,
    0,
    3000,
    2100,
    (r, g, b) => r < 250 || g < 250 || b < 250,
  );
  assert.ok(nonWhite > 300000);
  // Title block is base artwork and holds no marks on sheet 1.
  const titleInk = countPixels(
    rendered,
    820 * 2.5,
    650 * 2.5,
    1100 * 2.5,
    780 * 2.5,
    isDark,
  );
  assert.ok(titleInk > 300, `title block artwork should be visible, saw ${titleInk}`);

  // Overlay area fills land in the right rooms with the documented tint.
  colorNear(pixelAt(rendered, 460 * 2.5, 205 * 2.5), [213, 235, 230], 8); // White oak
  colorNear(pixelAt(rendered, 290 * 2.5, 200 * 2.5), [232, 223, 252], 8); // Porcelain tile
  colorNear(pixelAt(rendered, 560 * 2.5, 200 * 2.5), [218, 232, 250], 8); // Wool carpet
  const diningFill = pixelAt(rendered, 460 * 2.5, 205 * 2.5);
  assert.ok(diningFill[1] > diningFill[0] && diningFill[1] > diningFill[2]);

  // Base cabinets line run is visible in its condition colour.
  const linePixels = countPixels(
    rendered,
    280 * 2.5,
    210 * 2.5,
    400 * 2.5,
    315 * 2.5,
    (r, g, b) => r > 170 && g > 70 && g < 170 && b < 80,
  );
  assert.ok(linePixels > 50, `cabinets line should be visible, saw ${linePixels}`);

  // Render the same engine overlay over blank white paper so the label and
  // legend glyph pixels are not mixed with base-artwork linework.
  const overlayPaper = await whiteDataUrl(3000, 2100);
  const inkOnly = await rgbaOf(
    await renderSheet({ sheet, src: overlayPaper, overlay, mode: "base" }),
  );
  assert.deepEqual([inkOnly.width, inkOnly.height], [3000, 2100]);
  assert.ok(isWhite(...pixelAt(inkOnly, 600 * 2.5, 700 * 2.5)));
  colorNear(pixelAt(inkOnly, 460 * 2.5, 205 * 2.5), [213, 235, 230], 6);
  colorNear(pixelAt(inkOnly, 290 * 2.5, 200 * 2.5), [232, 223, 252], 6);
  colorNear(pixelAt(inkOnly, 560 * 2.5, 200 * 2.5), [218, 232, 250], 6);

  // Dining measurement label "129.92 ft²" is rendered and readable.
  const labelBox = bboxIn(
    inkOnly,
    (480 - 60) * 2.5,
    (268.87 - 12) * 2.5,
    (480 + 60) * 2.5,
    (268.87 + 12) * 2.5,
    isDark,
  );
  assert.ok(labelBox.n > 80, `measurement label should have glyph pixels, saw ${labelBox.n}`);
  assert.ok(labelBox.width > 40 && labelBox.width < 140, `label width ${labelBox.width}`);
  assert.ok(labelBox.height > 5 && labelBox.height < 25, `label height ${labelBox.height}`);
  near((labelBox.minX + labelBox.maxX) / 2, 480 * 2.5, 12);
  near((labelBox.minY + labelBox.maxY) / 2, 268.87 * 2.5, 12);

  // Legend renders its coloured swatches and text in the top-left corner.
  const unit = 0.65;
  const swX = (16 + 14) * unit * 2.5;
  const rowY = (16 * unit + 14 * unit + 12 * unit + 21 * unit + 11 * unit) * 2.5;
  const rowStep = 22 * unit * 2.5;
  const greenSwatch = countPixels(
    inkOnly,
    swX,
    rowY - 7,
    swX + 36 * unit * 2.5,
    rowY + 7,
    (r, g, b) => g > 100 && r < 90 && b < 150,
  );
  assert.ok(greenSwatch > 10, `legend White oak swatch visible, saw ${greenSwatch}`);
  const purpleSwatch = countPixels(
    inkOnly,
    swX - 4,
    rowY + rowStep - 10,
    swX + 36 * unit * 2.5 + 4,
    rowY + rowStep + 10,
    (r, g, b) => b > 150 && b > r + 40 && b > g + 40,
  );
  assert.ok(purpleSwatch > 10, `legend Porcelain tile swatch visible, saw ${purpleSwatch}`);
  const legendText = countPixels(
    inkOnly,
    swX + 30 * unit * 2.5,
    rowY - 9,
    swX + 170 * unit * 2.5,
    rowY + 9,
    isDark,
  );
  assert.ok(legendText > 10, `legend text visible, saw ${legendText}`);
});

// ---------------------------------------------------------------------------
// Projection: mirror before rotate, rotation + deskew, expanded bounds, cap

test("renderSheet applies mirror then rotation+deskew to every layer and expands bounds", async () => {
  const baseSrc = await dataUrlFromCanvas(200, 100, (context) => {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 200, 100);
    context.fillStyle = "#df2020";
    context.fillRect(10, 10, 20, 20); // centre (20, 20)
    context.fillStyle = "#2040df";
    context.fillRect(150, 70, 20, 20); // centre (160, 80)
  });
  const overlay =
    "<g class='plumb-overlay' style='--po-u:1'>" +
    "<path class='po-shape' d='M130 70 L150 70' fill='none' stroke='#00cc44' stroke-width='6'/>" +
    "</g>";
  const sheet = { width: 200, height: 100, mirrorX: true, deskew: 5, rotation: 90 };
  const buffer = await renderSheet({ sheet, src: baseSrc, overlay, mode: "base" });
  const rendered = await rgbaOf(buffer);

  // Independent geometry: mirror about the centre first, then rotate
  // clockwise by rotation + deskew about the same centre.
  const W = 200;
  const H = 100;
  const angle = ((90 + 5) * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const and = (point) => {
    const mx = W - point.x;
    const my = point.y;
    const dx = mx - W / 2;
    const dy = my - H / 2;
    return {
      x: W / 2 + cos * dx - sin * dy,
      y: H / 2 + sin * dx + cos * dy,
    };
  };
  const corners = [
    { x: 0, y: 0 },
    { x: W, y: 0 },
    { x: W, y: H },
    { x: 0, y: H },
  ].map(and);
  const minX = Math.min(...corners.map((corner) => corner.x));
  const minY = Math.min(...corners.map((corner) => corner.y));
  const maxX = Math.max(...corners.map((corner) => corner.x));
  const maxY = Math.max(...corners.map((corner) => corner.y));
  assert.equal(rendered.width, Math.ceil(maxX - minX - 1e-5));
  assert.equal(rendered.height, Math.ceil(maxY - minY - 1e-5));
  assert.ok(isWhite(...pixelAt(rendered, 1, 1)), "outside the projected sheet is white");

  const toPixel = (point) => {
    const mapped = and(point);
    return { x: mapped.x - minX, y: mapped.y - minY };
  };
  const red = toPixel({ x: 20, y: 20 });
  const blue = toPixel({ x: 160, y: 80 });
  const green = toPixel({ x: 140, y: 70 });
  assert.ok(
    countPixels(rendered, red.x - 7, red.y - 7, red.x + 7, red.y + 7, (r, g, b) => r > 180 && g < 80 && b < 80) >
      10,
    "mirrored and rotated red marker should land at its projected point",
  );
  assert.ok(
    countPixels(rendered, blue.x - 7, blue.y - 7, blue.x + 7, blue.y + 7, (r, g, b) => b > 170 && r < 90 && g < 110) >
      10,
    "blue marker should share the same projection",
  );
  assert.ok(
    countPixels(rendered, green.x - 8, green.y - 8, green.x + 8, green.y + 8, (r, g, b) => g > 150 && r < 80 && b < 100) >
      3,
    "overlay mark should share the same projection",
  );
});

test("renderSheet handles 90 degree rotation and caps output at 3000px with natural aspect", async () => {
  // 90 degree rotation swaps axes and moves top-left to top-right.
  const src = await dataUrlFromCanvas(200, 100, (context) => {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 200, 100);
    context.fillStyle = "#df2020";
    context.fillRect(0, 0, 20, 20);
    context.fillStyle = "#2040df";
    context.fillRect(180, 80, 20, 20);
  });
  const rotated = await rgbaOf(
    await renderSheet({ sheet: { width: 200, height: 100, rotation: 90 }, src, mode: "base" }),
  );
  assert.deepEqual([rotated.width, rotated.height], [100, 200]);
  // (10,10) -> clockwise 90 about (100,50), then shifted by bounds min.
  assert.ok(
    countPixels(rotated, 82, 2, 98, 18, (r, g, b) => r > 180 && g < 80 && b < 80) > 10,
  );
  assert.ok(
    countPixels(rotated, 2, 182, 18, 198, (r, g, b) => b > 170 && r < 90 && g < 110) > 10,
  );

  // Vertical mirroring flips top and bottom about the sheet centre.
  const mirroredY = await rgbaOf(
    await renderSheet({
      sheet: { width: 200, height: 100, mirrorY: true },
      src,
      mode: "base",
    }),
  );
  assert.deepEqual([mirroredY.width, mirroredY.height], [200, 100]);
  assert.ok(
    countPixels(mirroredY, 2, 82, 18, 98, (r, g, b) => r > 180 && g < 80 && b < 80) > 10,
  );
  assert.ok(
    countPixels(mirroredY, 182, 2, 198, 18, (r, g, b) => b > 170 && r < 90 && g < 110) > 10,
  );

  // A high-resolution source is downscaled to a 3000px long side, aspect kept.
  const bigSrc = await dataUrlFromCanvas(3600, 1800, (context) => {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 3600, 1800);
    context.fillStyle = "#2040df";
    context.fillRect(1800, 600, 1800, 600);
  });
  const capped = await rgbaOf(
    await renderSheet({
      sheet: { width: 1800, height: 900 },
      src: bigSrc,
      mode: "base",
    }),
  );
  assert.deepEqual([capped.width, capped.height], [3000, 1500]);
  assert.ok(
    countPixels(capped, 1500, 500, 2980, 990, (r, g, b) => b > 170 && r < 90) > 100000,
  );
});

test("renderSheet sample artwork, areas and labels share rotation, deskew and mirror", async () => {
  const { project, src } = sample();
  const sheet = {
    ...project.sheets[0],
    deskew: 10,
    mirrorX: true,
    rotation: 90,
  };
  const overlay = sampleOverlay({ legend: false });
  const rendered = await rgbaOf(
    await renderSheet({ sheet, src, overlay, mode: "base" }),
  );

  const W = 1200;
  const H = 840;
  const angle = ((90 + 10) * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const mapPoint = (point) => {
    const mx = W - point.x;
    const my = point.y;
    const dx = mx - W / 2;
    const dy = my - H / 2;
    return {
      x: W / 2 + cos * dx - sin * dy,
      y: H / 2 + sin * dx + cos * dy,
    };
  };
  const corners = [
    { x: 0, y: 0 },
    { x: W, y: 0 },
    { x: W, y: H },
    { x: 0, y: H },
  ].map(mapPoint);
  const minX = Math.min(...corners.map((corner) => corner.x));
  const minY = Math.min(...corners.map((corner) => corner.y));
  const boundsWidth = Math.max(...corners.map((corner) => corner.x)) - minX;
  const boundsHeight = Math.max(...corners.map((corner) => corner.y)) - minY;
  const scale = Math.min(
    2.5,
    (3000 - 1e-5) / Math.max(boundsWidth, boundsHeight),
  );
  const expectedWidth = Math.ceil(boundsWidth * scale - 1e-5);
  const expectedHeight = Math.ceil(boundsHeight * scale - 1e-5);
  assert.deepEqual([rendered.width, rendered.height], [expectedWidth, expectedHeight]);
  assert.equal(Math.max(rendered.width, rendered.height), 3000);
  assert.ok(isWhite(...pixelAt(rendered, 1, 1)), "expanded bounds corner stays white");

  const toPixel = (point) => {
    const mapped = mapPoint(point);
    return { x: (mapped.x - minX) * scale, y: (mapped.y - minY) * scale };
  };
  const diningFill = toPixel({ x: 460, y: 205 });
  colorNear(pixelAt(rendered, diningFill.x, diningFill.y), [213, 235, 230], 10);
  const label = toPixel({ x: 480, y: 268.87 });
  const labelInk = countPixels(
    rendered,
    label.x - 70,
    label.y - 45,
    label.x + 70,
    label.y + 45,
    isDark,
  );
  assert.ok(labelInk > 80, `rotated measurement label stays visible, saw ${labelInk}`);
  const dark = countPixels(rendered, 0, 0, rendered.width, rendered.height, isDark);
  assert.ok(dark > 20000, `rotated sample artwork remains visible, saw ${dark}`);
});

test("labels stay upright under mirror and deskew via text counter transforms", async () => {
  const src = await whiteDataUrl(400, 200);
  const overlay =
    "<g class='plumb-overlay' style='--po-u:1'>" +
    "<text class='po-label' x='200' y='100' font-size='13' text-anchor='middle' dominant-baseline='central'>129.92 ft²</text>" +
    "</g>";
  const render = async (fields) => {
    const buffer = await renderSheet({
      sheet: { width: 400, height: 200, ...fields },
      src,
      overlay,
      mode: "base",
    });
    const rendered = await rgbaOf(buffer);
    const box = bboxIn(rendered, 0, 0, rendered.width, rendered.height, isDark);
    return { rendered, box };
  };
  const plain = await render({});
  const mirror = await render({ mirrorX: true });
  const deskew = await render({ deskew: 12 });
  const both = await render({ mirrorX: true, deskew: -12 });

  assert.deepEqual([plain.rendered.width, plain.rendered.height], [400, 200]);
  assert.deepEqual([mirror.rendered.width, mirror.rendered.height], [400, 200]);
  assert.deepEqual([deskew.rendered.width, deskew.rendered.height], [433, 279]);
  assert.deepEqual([both.rendered.width, both.rendered.height], [433, 279]);

  // Mirroring does not flip the glyphs: the centred label is unchanged.
  assert.ok(Math.abs(mirror.box.width - plain.box.width) <= 1);
  assert.ok(Math.abs(mirror.box.height - plain.box.height) <= 1);
  assert.ok(Math.abs(mirror.box.n - plain.box.n) <= 3);

  // Deskew counter-transform keeps the text horizontal and same height.
  for (const corrected of [deskew, both]) {
    assert.ok(Math.abs(corrected.box.width - plain.box.width) <= 4);
    assert.ok(Math.abs(corrected.box.height - plain.box.height) <= 2);
    near(corrected.box.maxX - corrected.box.width / 2, corrected.rendered.width / 2, 3);
    near(corrected.box.maxY - corrected.box.height / 2, corrected.rendered.height / 2, 3);
  }
  assert.ok(plain.box.height < 15, "sanity: label glyphs are upright");
});

// ---------------------------------------------------------------------------
// Filters, bitonal and overlay colours

test("renderSheet applies brightness, contrast, invert and bitonal only to the base artwork", async () => {
  const src = await dataUrlFromCanvas(200, 100, (context) => {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 200, 100);
    context.fillStyle = "rgb(100, 100, 100)";
    context.fillRect(20, 15, 60, 25);
    context.fillStyle = "rgb(128, 128, 128)";
    context.fillRect(100, 15, 70, 25);
    context.fillStyle = "rgb(100, 100, 100)";
    context.fillRect(20, 60, 60, 25);
  });
  const overlay =
    "<g class='plumb-overlay' style='--po-u:1'>" +
    "<line class='po-line' x1='10' y1='50' x2='190' y2='50' stroke='#00cc44'/>" +
    "<path class='po-shape po-area-fill' d='M110 60L170 60L170 85L110 85Z' fill='#8150ec' stroke='#8150ec' fill-rule='evenodd'/>" +
    "</g>";
  const render = async (fields) => {
    const buffer = await renderSheet({
      sheet: { width: 200, height: 100, ...fields },
      src,
      overlay,
      mode: "base",
    });
    return rgbaOf(buffer);
  };

  const plain = await render({});
  colorNear(pixelAt(plain, 40, 25), [100, 100, 100], 1);
  colorNear(pixelAt(plain, 135, 25), [128, 128, 128], 1);
  colorNear(pixelAt(plain, 100, 50), [0, 204, 68], 3);
  colorNear(pixelAt(plain, 110, 70), [129, 80, 236], 3);
  colorNear(pixelAt(plain, 140, 72), [232, 223, 252], 4);

  const bright = await render({ brightness: 150 });
  colorNear(pixelAt(bright, 40, 25), [150, 150, 150], 2);
  colorNear(pixelAt(bright, 135, 25), [192, 192, 192], 2);
  colorNear(pixelAt(bright, 5, 5), [255, 255, 255], 1);
  colorNear(pixelAt(bright, 100, 50), [0, 204, 68], 3);

  const contrast = await render({ contrast: 200 });
  colorNear(pixelAt(contrast, 40, 25), [73, 73, 73], 3);
  colorNear(pixelAt(contrast, 135, 25), [129, 129, 129], 3);

  const inverted = await render({ invert: true });
  colorNear(pixelAt(inverted, 40, 25), [155, 155, 155], 2);
  colorNear(pixelAt(inverted, 135, 25), [127, 127, 127], 2);
  colorNear(pixelAt(inverted, 5, 5), [0, 0, 0], 2);
  // Overlay mark colours are not inverted or filtered.
  colorNear(pixelAt(inverted, 100, 50), [0, 204, 68], 3);
  colorNear(pixelAt(inverted, 110, 70), [129, 80, 236], 3);
  const invertedFill = pixelAt(inverted, 140, 72);
  assert.ok(invertedFill[2] > invertedFill[1] && invertedFill[2] > invertedFill[0]);

  const bitonal = await render({ bitonal: true });
  colorNear(pixelAt(bitonal, 40, 25), [0, 0, 0], 1);
  colorNear(pixelAt(bitonal, 135, 25), [255, 255, 255], 1);
  colorNear(pixelAt(bitonal, 5, 5), [255, 255, 255], 1);
  colorNear(pixelAt(bitonal, 100, 50), [0, 204, 68], 3);
  colorNear(pixelAt(bitonal, 110, 70), [129, 80, 236], 3);
  colorNear(pixelAt(bitonal, 140, 72), [232, 223, 252], 4);

  const lifted = await render({ bitonal: true, brightness: 150 });
  colorNear(pixelAt(lifted, 40, 25), [255, 255, 255], 1);
  colorNear(pixelAt(lifted, 135, 25), [255, 255, 255], 1);
});

// ---------------------------------------------------------------------------
// Revision comparison and alignment

test("renderSheet comparison modes produce red deletions, blue additions and aligned revisions", async () => {
  const baseSrc = await dataUrlFromCanvas(200, 120, (context) => {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 200, 120);
    context.fillStyle = "#000000";
    context.fillRect(20, 20, 30, 30); // removed: centre (35, 35)
    context.fillRect(80, 80, 20, 20); // unchanged: centre (90, 90)
  });
  const revisionSrc = await dataUrlFromCanvas(200, 120, (context) => {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 200, 120);
    context.fillStyle = "#000000";
    context.fillRect(120, 20, 30, 30); // added: centre (135, 35)
    context.fillRect(80, 80, 20, 20);
  });
  const sheet = { width: 200, height: 120 };

  const base = await rgbaOf(
    await renderSheet({ sheet, src: baseSrc, mode: "base" }),
  );
  assert.ok(isDark(...pixelAt(base, 35, 35)));
  assert.ok(isWhite(...pixelAt(base, 135, 35)));
  assert.ok(isDark(...pixelAt(base, 90, 90)));

  const revision = await rgbaOf(
    await renderSheet({
      sheet,
      src: baseSrc,
      revisionSrc,
      mode: "revision",
    }),
  );
  assert.ok(isWhite(...pixelAt(revision, 35, 35)), "revision mode hides the base sheet");
  assert.ok(isDark(...pixelAt(revision, 135, 35)));
  assert.ok(isDark(...pixelAt(revision, 90, 90)));

  const both = await rgbaOf(
    await renderSheet({ sheet, src: baseSrc, revisionSrc, mode: "both" }),
  );
  colorNear(pixelAt(both, 35, 35), [200, 30, 30], 6);
  colorNear(pixelAt(both, 135, 35), [30, 80, 220], 6);
  assert.ok(isDark(...pixelAt(both, 90, 90)), "unchanged ink remains base ink");
  assert.ok(isWhite(...pixelAt(both, 5, 5)));
  assert.ok(
    countPixels(both, 20, 20, 50, 50, (r, g, b) => r > 170 && g < 80 && b < 80) > 500,
  );
  assert.ok(
    countPixels(both, 120, 20, 150, 50, (r, g, b) => b > 170 && r < 80 && g < 120) > 500,
  );

  // Base filters do not alter the comparison diff colours.
  const filteredBoth = await rgbaOf(
    await renderSheet({
      sheet: { width: 200, height: 120, invert: true },
      src: baseSrc,
      revisionSrc,
      mode: "both",
    }),
  );
  colorNear(pixelAt(filteredBoth, 35, 35), [200, 30, 30], 6);
  colorNear(pixelAt(filteredBoth, 135, 35), [30, 80, 220], 6);
  assert.ok(isDark(...pixelAt(filteredBoth, 5, 5)), "inverted base background is dark");

  // Alignment: zoom about the centre, rotate clockwise, then offset.
  const markerSrc = await whiteDataUrl(200, 120);
  const markerRevision = await dataUrlFromCanvas(200, 120, (context) => {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 200, 120);
    context.fillStyle = "rgb(32, 80, 224)";
    context.fillRect(125, 55, 10, 10); // centre (130, 60)
  });
  const aligned = await rgbaOf(
    await renderSheet({
      sheet: { width: 200, height: 120, zoom: 1.5, angle: 90, dx: 10, dy: 5 },
      src: markerSrc,
      revisionSrc: markerRevision,
      mode: "revision",
    }),
  );
  // p = (130, 60); centre (100, 60); R90 clockwise -> (0, 30);
  // x1.5 -> (0, 45); + centre + (10, 5) -> (110, 110).
  assert.ok(
    countPixels(aligned, 101, 101, 119, 119, (r, g, b) => b > 140 && r < 130 && g < 150) >
      20,
    "aligned revision marker lands at the transformed point",
  );
  assert.ok(isWhite(...pixelAt(aligned, 130, 60)), "marker moved off its original spot");

  await assert.rejects(
    renderSheet({ sheet, src: baseSrc, mode: "both" }),
    /Revision artwork is required/,
  );
  await assert.rejects(
    renderSheet({ sheet, src: baseSrc, mode: "revision" }),
    /Revision artwork is required/,
  );
  await assert.rejects(
    renderSheet({ sheet, src: baseSrc, mode: "sideways" }),
    /Unsupported sheet render mode/,
  );
  await assert.rejects(
    renderSheet({ sheet, src: baseSrc, format: "webp" }),
    /Unsupported sheet render format/,
  );
});

test("renderSheet comparison of the real sample sheets shows the kitchen revision", async () => {
  const { project, src, revisionSrc } = sample();
  const overlay = sampleOverlay({ legend: false });
  const sheet = {
    ...project.sheets[0],
    overlay: 2,
    zoom: 1,
    angle: 0,
    dx: 0,
    dy: 0,
  };
  const bothBuffer = await renderSheet({
    sheet,
    src,
    revisionSrc,
    overlay,
    mode: "both",
  });
  const both = await rgbaOf(bothBuffer);
  assert.deepEqual([both.width, both.height], [3000, 2100]);
  const scale = 2.5;
  const redOldWall = countPixels(
    both,
    270 * scale,
    175 * scale,
    416 * scale,
    195 * scale,
    (r, g, b) => r > 150 && g < 100 && b < 100,
  );
  const blueExtension = countPixels(
    both,
    270 * scale,
    100 * scale,
    416 * scale,
    125 * scale,
    (r, g, b) => b > 150 && r < 100 && g < 140,
  );
  assert.ok(redOldWall > 500, `removed kitchen wall should be red, saw ${redOldWall}`);
  assert.ok(blueExtension > 500, `new extension should be blue, saw ${blueExtension}`);
  const redTotal = countPixels(
    both,
    0,
    0,
    both.width,
    both.height,
    (r, g, b) => r > 170 && g < 80 && b < 80,
  );
  const blueTotal = countPixels(
    both,
    0,
    0,
    both.width,
    both.height,
    (r, g, b) => b > 170 && r < 80 && g < 110,
  );
  assert.ok(redTotal > 1000 && blueTotal > 1000);
  // Overlay marks stay visible over the comparison.
  colorNear(pixelAt(both, 460 * scale, 205 * scale), [213, 235, 230], 10);
  const orangeMark = countPixels(
    both,
    280 * scale,
    210 * scale,
    400 * scale,
    315 * scale,
    (r, g, b) => r > 170 && g > 70 && g < 170 && b < 80,
  );
  assert.ok(orangeMark > 50, `overlay marks stay visible in both mode, saw ${orangeMark}`);

  const revision = await rgbaOf(
    await renderSheet({
      sheet,
      src,
      revisionSrc,
      overlay,
      mode: "revision",
    }),
  );
  assert.deepEqual([revision.width, revision.height], [3000, 2100]);
  assert.equal(
    countPixels(
      revision,
      0,
      0,
      revision.width,
      revision.height,
      (r, g, b) => r > 170 && g < 80 && b < 80,
    ),
    0,
    "revision mode shows the revision artwork, not the red diff",
  );
  assert.equal(
    countPixels(
      revision,
      0,
      0,
      revision.width,
      revision.height,
      (r, g, b) => b > 170 && r < 80 && g < 110,
    ),
    0,
    "revision mode shows the revision artwork, not the blue diff",
  );
  assert.ok(
    countPixels(
      revision,
      270 * scale,
      100 * scale,
      416 * scale,
      130 * scale,
      isDark,
    ) > 100,
    "revision artwork shows the kitchen extension",
  );
  colorNear(pixelAt(revision, 460 * scale, 205 * scale), [213, 235, 230], 10);
});

// ---------------------------------------------------------------------------
// PDF output, security and overlay chrome

test("renderSheet format pdf produces a standalone single-page PDF of the composed sheet", async () => {
  const { project, src } = sample();
  const sheet = project.sheets[0];
  const overlay = sampleOverlay({ legend: false });
  const png = await renderSheet({ sheet, src, overlay, mode: "base" });
  const pdf = await renderSheet({ sheet, src, overlay, mode: "base", format: "pdf" });
  assert.ok(Buffer.isBuffer(pdf));
  assert.equal(pdf.subarray(0, 8).toString("latin1"), "%PDF-1.4");
  const latin = pdf.toString("latin1");
  assert.match(latin, /\/Count 1\b/);
  assert.match(latin, /\/Subtype \/Image\b/);
  assert.match(latin, /\/FlateDecode\b/);
  const boxMatch = /\/MediaBox\s*\[\s*0\s+0\s+([0-9.]+)\s+([0-9.]+)\s*\]/.exec(latin);
  assert.ok(boxMatch, "PDF should declare a single page MediaBox");
  const pageWidthPt = Number(boxMatch[1]);
  const pageHeightPt = Number(boxMatch[2]);
  near(pageWidthPt / pageHeightPt, 3000 / 2100, 1e-4);

  const renderedPng = await rgbaOf(png);
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(pdf),
    isEvalSupported: false,
    useWorkerFetch: false,
    verbosity: 0,
  });
  try {
    const document = await task.promise;
    assert.equal(document.numPages, 1);
    const page = await document.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    near(viewport.width / viewport.height, 3000 / 2100, 1e-4);
    const renderVp = page.getViewport({ scale: renderedPng.width / viewport.width });
    const canvas = createCanvas(
      renderedPng.width,
      renderedPng.height,
    );
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: context, viewport: renderVp, canvas }).promise;
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    const renderedPdf = {
      width: canvas.width,
      height: canvas.height,
      data: pixels.data,
    };
    assert.ok(isWhite(...pixelAt(renderedPdf, 2, 2)));
    const dark = countPixels(
      renderedPdf,
      0,
      0,
      renderedPdf.width,
      renderedPdf.height,
      isDark,
    );
    assert.ok(dark > 50000, `PDF page should show sample artwork, saw ${dark}`);
    colorNear(pixelAt(renderedPdf, 460 * 2.5, 205 * 2.5), [213, 235, 230], 10);
    const labelBox = bboxIn(
      renderedPdf,
      (480 - 60) * 2.5,
      (268.87 - 12) * 2.5,
      (480 + 60) * 2.5,
      (268.87 + 12) * 2.5,
      isDark,
    );
    assert.ok(labelBox.n > 80, "PDF output includes overlay labels");
  } finally {
    await task.destroy();
  }
});

test("renderSheet hides editor chrome and rejects overlay markup with external references", async () => {
  const src = await whiteDataUrl(120, 80);
  const sheet = { width: 120, height: 80 };
  const plain = await renderSheet({ sheet, src, mode: "base" });
  const empty = await renderSheet({ sheet, src, overlay: "   \n ", mode: "base" });
  assert.deepEqual(empty, plain);

  const selected =
    "<g class='plumb-overlay' style='--po-u:1'>" +
    "<g class='po-mark is-selected'>" +
    "<rect class='po-shape po-area-fill' x='10' y='10' width='30' height='20' fill='#ff0000'/>" +
    "<circle class='po-handle' cx='50' cy='50' r='10' fill='#00ff00'/>" +
    "<circle class='po-hit' cx='60' cy='60' r='15' fill='#0000ff'/>" +
    "</g></g>";
  const chrome = await rgbaOf(
    await renderSheet({ sheet, src, overlay: selected, mode: "base" }),
  );
  const fill = pixelAt(chrome, 20, 20);
  assert.ok(fill[0] > fill[1] + 20 && fill[0] > fill[2] + 20);
  assert.ok(isWhite(...pixelAt(chrome, 50, 50)), "selection handles are hidden");
  assert.ok(isWhite(...pixelAt(chrome, 60, 60)), "selection hit targets are hidden");

  const dangerous = [
    `<g class='plumb-overlay'><script>alert(1)</script></g>`,
    `<g class='plumb-overlay'><image href='http://127.0.0.1:9/ext.png'/></g>`,
    `<g class='plumb-overlay'><foreignObject><iframe src='https://example.test/'/></foreignObject></g>`,
    `<g class='plumb-overlay' onclick='alert(1)'><rect x='1' y='1' width='2' height='2'/></g>`,
    `<g class='plumb-overlay'><use href='#mark'/></g>`,
    `<g class='plumb-overlay'><path d='M0 0' fill='url(http://127.0.0.1/x)'/></g>`,
    `<g class='plumb-overlay'><rect style='fill:url(http://127.0.0.1/x)' x='1' y='1' width='2' height='2'/></g>`,
  ];
  for (const overlay of dangerous) {
    await assert.rejects(
      renderSheet({ sheet, src, overlay, mode: "base" }),
      (error) => error instanceof Error && /overlay/i.test(error.message),
    );
  }

  await assert.rejects(
    renderSheet({ sheet, src: "https://example.test/plan.png", mode: "base" }),
    /PNG or JPEG data URL/,
  );
  await assert.rejects(
    renderSheet({
      sheet,
      src: "data:image/svg+xml;base64,PHN2Zy8+",
      mode: "base",
    }),
    /PNG or JPEG data URL/,
  );
  await assert.rejects(
    renderSheet({ sheet, src: "data:image/png;base64,AAAA", mode: "base" }),
    /valid PNG/,
  );
});
