import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  decodePlans,
  IMPORT_LIMITS,
  PlanImportError,
  __internal,
} from "../platform/import.mjs";

const {
  accountOutput,
  assertPageOutputWithinLimits,
  buildPageContent,
  planPdfRender,
  readRasterInfo,
  readTiffInfo,
  utf8ByteLength,
} = __internal;

function pngBytes(width, height, ppm) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;
  ihdr[17] = 6;
  const phys = Buffer.alloc(21);
  phys.writeUInt32BE(9, 0);
  phys.write("pHYs", 4, "ascii");
  phys.writeUInt32BE(ppm, 8);
  phys.writeUInt32BE(ppm, 12);
  phys[16] = 1;
  const iend = Buffer.alloc(12);
  iend.write("IEND", 4, "ascii");
  return new Uint8Array(Buffer.concat([signature, ihdr, phys, iend]));
}

function bmpBytes(width, height, ppm) {
  const data = Buffer.alloc(54);
  data.write("BM", 0, "ascii");
  data.writeUInt32LE(54, 2);
  data.writeUInt32LE(54, 10);
  data.writeUInt32LE(40, 14);
  data.writeInt32LE(width, 18);
  data.writeInt32LE(height, 22);
  data.writeUInt16LE(1, 26);
  data.writeUInt16LE(24, 28);
  data.writeUInt32LE(0, 30);
  data.writeUInt32LE(0, 34);
  data.writeInt32LE(ppm, 38);
  data.writeInt32LE(ppm, 42);
  data.writeUInt32LE(0, 46);
  data.writeUInt32LE(0, 50);
  return new Uint8Array(data);
}

function jpegBytes(width, height, density) {
  const app0Payload = Buffer.alloc(14);
  app0Payload.write("JFIF\0", 0, "binary");
  app0Payload[5] = 1;
  app0Payload[6] = 1;
  app0Payload[7] = 1; // dots per inch
  app0Payload.writeUInt16BE(density, 8);
  app0Payload.writeUInt16BE(density, 10);
  app0Payload[12] = 0;
  app0Payload[13] = 0;
  const app0 = Buffer.concat([
    Buffer.from([0xff, 0xe0]),
    Buffer.from([0x00, app0Payload.length + 2]),
    app0Payload,
  ]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      app0,
      sof,
      Buffer.from([0xff, 0xd9]),
    ]),
  );
}

function webpVp8xBytes(width, height) {
  const data = Buffer.alloc(30);
  data.write("RIFF", 0, "ascii");
  data.writeUInt32LE(22, 4);
  data.write("WEBP", 8, "ascii");
  data.write("VP8X", 12, "ascii");
  data.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  data[20] = 0;
  data[24] = w & 0xff;
  data[25] = (w >> 8) & 0xff;
  data[26] = (w >> 16) & 0xff;
  data[27] = h & 0xff;
  data[28] = (h >> 8) & 0xff;
  data[29] = (h >> 16) & 0xff;
  return new Uint8Array(data);
}

function tiffBytes(pages) {
  const entriesPerIfd = 5;
  const ifdSize = 2 + entriesPerIfd * 12 + 4;
  const firstIfd = 8;
  const rationalOffset = firstIfd + pages.length * ifdSize;
  const full = Buffer.alloc(rationalOffset + 8);
  full.write("II", 0, "ascii");
  full.writeUInt16LE(42, 2);
  full.writeUInt32LE(firstIfd, 4);
  const writeEntry = (ifdOffset, entryOffset, tag, type, count, value) => {
    const entry = ifdOffset + 2 + entryOffset * 12;
    full.writeUInt16LE(tag, entry);
    full.writeUInt16LE(type, entry + 2);
    full.writeUInt32LE(count, entry + 4);
    if (type === 3) full.writeUInt16LE(value, entry + 8);
    else full.writeUInt32LE(value, entry + 8);
  };
  for (let i = 0; i < pages.length; i += 1) {
    const ifdOffset = firstIfd + i * ifdSize;
    full.writeUInt16LE(entriesPerIfd, ifdOffset);
    writeEntry(ifdOffset, 0, 256, 3, 1, pages[i].width);
    writeEntry(ifdOffset, 1, 257, 3, 1, pages[i].height);
    writeEntry(ifdOffset, 2, 282, 5, 1, rationalOffset);
    writeEntry(ifdOffset, 3, 283, 5, 1, rationalOffset);
    writeEntry(ifdOffset, 4, 296, 3, 1, 2);
    const nextOffset = i === pages.length - 1 ? 0 : ifdOffset + ifdSize;
    full.writeUInt32LE(nextOffset, ifdOffset + 2 + entriesPerIfd * 12);
  }
  full.writeUInt32LE(150, rationalOffset);
  full.writeUInt32LE(1, rationalOffset + 4);
  return new Uint8Array(full);
}

function fakeFile(name, content) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return {
    name,
    size: buffer.length,
    async arrayBuffer() {
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    },
  };
}

test("limits and API contract", async () => {
  assert.equal(typeof decodePlans, "function");
  assert.ok(IMPORT_LIMITS.maxFileBytes > 0);
  assert.ok(IMPORT_LIMITS.maxTotalInputBytes >= IMPORT_LIMITS.maxFileBytes);
  assert.ok(IMPORT_LIMITS.maxTotalPixels >= IMPORT_LIMITS.maxPagePixels);
  assert.deepEqual(await decodePlans([]), []);
  assert.deepEqual(await decodePlans(null), []);
});

test("abort signal is honored before work starts", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    decodePlans([], { signal: controller.signal }),
    (error) => error.name === "AbortError",
  );
});

test("preflight bounds file count, file size and total input size", async () => {
  const neverRead = {
    name: "never.pdf",
    size: 1,
    async arrayBuffer() {
      throw new Error("should not be read");
    },
  };

  await assert.rejects(
    decodePlans(
      Array.from({ length: IMPORT_LIMITS.maxFiles + 1 }, () => neverRead),
    ),
    (error) =>
      error instanceof PlanImportError && error.code === "TOO_MANY_FILES",
  );

  await assert.rejects(
    decodePlans([
      {
        name: "huge.pdf",
        size: IMPORT_LIMITS.maxFileBytes + 1,
        async arrayBuffer() {
          throw new Error("should not be read");
        },
      },
    ]),
    (error) =>
      error instanceof PlanImportError && error.code === "FILE_TOO_LARGE",
  );

  const chunk = IMPORT_LIMITS.maxFileBytes;
  const files = [0, 1, 2].map((index) => ({
    name: `chunk-${index}.pdf`,
    size: chunk,
    async arrayBuffer() {
      throw new Error("should not be read");
    },
  }));
  await assert.rejects(
    decodePlans(files),
    (error) =>
      error instanceof PlanImportError &&
      error.code === "TOTAL_INPUT_TOO_LARGE",
  );
});

test("unsupported and empty files fail cleanly", async () => {
  await assert.rejects(
    decodePlans([fakeFile("notes.txt", "hello")]),
    (error) =>
      error instanceof PlanImportError && error.code === "UNSUPPORTED_TYPE",
  );
  await assert.rejects(
    decodePlans([fakeFile("empty.pdf", "")]),
    (error) =>
      error instanceof PlanImportError && error.code === "CORRUPT_FILE",
  );
});

test("raster header parsers read dimensions and print density", () => {
  const png = readRasterInfo(pngBytes(100, 50, 3937));
  assert.equal(png.kind, "png");
  assert.equal(png.width, 100);
  assert.equal(png.height, 50);
  assert.equal(png.ppi, 100);

  const bmp = readRasterInfo(bmpBytes(640, 480, 3937));
  assert.equal(bmp.kind, "bmp");
  assert.equal(bmp.width, 640);
  assert.equal(bmp.height, 480);
  assert.equal(bmp.ppi, 100);

  const jpeg = readRasterInfo(jpegBytes(400, 300, 150));
  assert.equal(jpeg.kind, "jpeg");
  assert.equal(jpeg.width, 400);
  assert.equal(jpeg.height, 300);
  assert.equal(jpeg.ppi, 150);

  const webp = readRasterInfo(webpVp8xBytes(1024, 768));
  assert.equal(webp.kind, "webp");
  assert.equal(webp.width, 1024);
  assert.equal(webp.height, 768);
  assert.equal(webp.ppi, 0);
});

test("corrupt raster headers are rejected", () => {
  assert.throws(
    () => readRasterInfo(new Uint8Array([1, 2, 3]), "png"),
    /PNG/,
  );
  assert.throws(
    () => readRasterInfo(new Uint8Array([0xff, 0xd8, 0xff]), "jpeg"),
    /JPEG/,
  );
});

test("TIFF parser reads single and multi-page frames with ppi", () => {
  const single = readTiffInfo(tiffBytes([{ width: 80, height: 60 }]));
  assert.deepEqual(single, [{ width: 80, height: 60, ppi: 150 }]);

  const multi = readTiffInfo(
    tiffBytes([
      { width: 100, height: 200 },
      { width: 300, height: 400 },
    ]),
  );
  assert.deepEqual(multi, [
    { width: 100, height: 200, ppi: 150 },
    { width: 300, height: 400, ppi: 150 },
  ]);
});

test("PDF render plan targets 150 ppi for letter and caps oversized pages", () => {
  const letter = planPdfRender(612, 792);
  assert.equal(letter.width, 1275);
  assert.equal(letter.height, 1650);
  assert.equal(letter.ppi, 150);

  const square = planPdfRender(3456, 3456);
  assert.ok(square.width <= IMPORT_LIMITS.maxDimension);
  assert.ok(square.height <= IMPORT_LIMITS.maxDimension);
  assert.ok(square.width * square.height <= IMPORT_LIMITS.maxPagePixels);
  assert.ok(square.ppi <= 150);

  const extreme = planPdfRender(100000, 100);
  assert.ok(extreme.width <= IMPORT_LIMITS.maxDimension);
  assert.ok(extreme.height <= IMPORT_LIMITS.maxDimension);
  assert.ok(extreme.width * extreme.height <= IMPORT_LIMITS.maxPagePixels);
});

test("PDF word boxes share raster coordinates and text keeps lines", () => {
  // Page is 1000x1000 pt rendered at scale 2: viewport maps PDF y-up to
  // raster y-down with a 2000px page height.
  const viewportTransform = [2, 0, 0, -2, 0, 2000];
  const items = [
    {
      str: "FLOOR PLAN",
      transform: [10, 0, 0, 10, 100, 900],
      width: 100,
      height: 10,
      hasEOL: false,
    },
    {
      str: "ROOM 101",
      transform: [10, 0, 0, 10, 100, 850],
      width: 80,
      height: 10,
      hasEOL: false,
    },
  ];
  const content = buildPageContent(items, viewportTransform, 2000, 2000);
  assert.equal(content.text, "FLOOR PLAN\nROOM 101");
  assert.deepEqual(
    content.words.map((word) => word.text),
    ["FLOOR", "PLAN", "ROOM", "101"],
  );
  assert.deepEqual(content.words[0], {
    text: "FLOOR",
    x: 200,
    y: 180,
    w: 100,
    h: 20,
  });
  assert.deepEqual(content.words[1], {
    text: "PLAN",
    x: 320,
    y: 180,
    w: 80,
    h: 20,
  });
  assert.deepEqual(content.words[2], {
    text: "ROOM",
    x: 200,
    y: 280,
    w: 80,
    h: 20,
  });
  assert.deepEqual(content.words[3], {
    text: "101",
    x: 300,
    y: 280,
    w: 60,
    h: 20,
  });
});

test("PDF fixture extracts through pdfjs-dist when installed", async (t) => {
  let pdfjs;
  try {
    pdfjs = await import("pdfjs-dist");
  } catch {
    t.skip("pdfjs-dist is not installed");
    return;
  }
  const bytes = new Uint8Array(
    await readFile(new URL("./fixtures/pages.pdf", import.meta.url)),
  );
  const task = pdfjs.getDocument({
    data: bytes,
    useSystemFonts: true,
    isEvalSupported: false,
    useWorkerFetch: false,
    disableAutoFetch: true,
    disableStream: true,
    verbosity: 0,
  });
  try {
    const document = await task.promise;
    assert.equal(document.numPages, 3);
    const page = await document.getPage(2);
    const scale = 150 / 72;
    const viewport = page.getViewport({ scale });
    const textContent = await page.getTextContent();
    const content = buildPageContent(
      textContent.items,
      viewport.transform,
      1275,
      1650,
    );
    assert.equal(content.text, "FLOOR PLAN\nROOM 101");
    assert.deepEqual(
      content.words.map((word) => word.text),
      ["FLOOR", "PLAN", "ROOM", "101"],
    );
    const first = content.words[0];
    assert.ok(Math.abs(first.x - 150) < 0.5);
    assert.ok(Math.abs(first.y - 141.667) < 0.5);
    assert.ok(Math.abs(first.h - 50) < 0.5);
    assert.ok(first.w > 50);
    page.cleanup();
  } finally {
    await task.destroy();
  }
});

test("multipage PDF fixture has valid xref offsets and searchable text", async () => {
  const fileUrl = new URL("./fixtures/pages.pdf", import.meta.url);
  const buffer = await readFile(fileUrl);
  const pdf = buffer.toString("latin1");
  assert.ok(pdf.startsWith("%PDF-1.4"));
  assert.equal((pdf.match(/\/Type\s*\/Page\b/g) || []).length, 3);
  for (const phrase of [
    "PLUMB TEST PLAN",
    "PAGE ONE",
    "FLOOR PLAN",
    "ROOM 101",
    "SHEET A2",
    "EXTERIOR ELEVATION",
  ]) {
    assert.ok(pdf.includes(phrase), `fixture should contain ${phrase}`);
  }
  const startxrefMatch = /startxref\s+(\d+)/.exec(pdf);
  assert.ok(startxrefMatch);
  const xrefOffset = Number(startxrefMatch[1]);
  assert.ok(xrefOffset > 0 && xrefOffset < buffer.length);
  const xrefText = buffer.subarray(xrefOffset).toString("latin1");
  assert.ok(xrefText.startsWith("xref"));
  const lines = xrefText.split("\n");
  const [, size] = lines[1].trim().split(/\s+/).map(Number);
  assert.equal(size, 10);
  for (let objectId = 1; objectId < size; objectId += 1) {
    const entry = lines[2 + objectId];
    const match = /^(\d{10}) 00000 n /.exec(entry);
    assert.ok(match, `missing xref entry for object ${objectId}`);
    const offset = Number(match[1]);
    assert.ok(
      pdf.startsWith(`${objectId} 0 obj`, offset),
      `object ${objectId} should start at xref offset ${offset}`,
    );
  }
});

test("per-page encoded output limits match the desktop asset store", () => {
  assert.equal(IMPORT_LIMITS.maxPageDataUrlLength, 32 * 1024 * 1024);
  assert.equal(IMPORT_LIMITS.maxPageTextBytes, 8 * 1024 * 1024);
  assert.equal(IMPORT_LIMITS.maxPageWordsJsonBytes, 8 * 1024 * 1024);
});

test("utf8ByteLength counts UTF-8 bytes, not characters", () => {
  const samples = [
    "",
    "abc",
    "\u00e9\u00e9",
    "\u20ac",
    "\u{1F600}",
    "a\u{1F600}b",
    String.fromCharCode(0xd800),
    "x" + String.fromCharCode(0xd800) + "y",
  ];
  for (const sample of samples) {
    assert.equal(utf8ByteLength(sample), Buffer.byteLength(sample, "utf8"));
  }
});

test("page output at each per-page limit passes, one unit over fails with an actionable error", () => {
  const limits = {
    ...IMPORT_LIMITS,
    maxPageDataUrlLength: 10,
    maxPageTextBytes: 4,
    maxPageWordsJsonBytes: 10,
  };
  const label = "plan.pdf page 2";
  assert.doesNotThrow(() =>
    assertPageOutputWithinLimits(
      { src: "0123456789", text: "\u00e9\u00e9", words: ["abcdef"] },
      limits,
      label,
    ),
  );
  const over = [
    [
      { src: "0123456789A" },
      /encoded image is 11 characters; the per-page limit is 10 characters/,
    ],
    [
      { text: "\u00e9\u00e9x" },
      /searchable text is 5 UTF-8 bytes; the per-page limit is 4 bytes/,
    ],
    [
      { words: ["abcdefg"] },
      /searchable word JSON is 11 UTF-8 bytes; the per-page limit is 10 bytes/,
    ],
  ];
  for (const [page, pattern] of over) {
    assert.throws(
      () => assertPageOutputWithinLimits(page, limits, label),
      (error) =>
        error instanceof PlanImportError &&
        error.code === "OUTPUT_TOO_LARGE" &&
        error.message.includes(label) &&
        pattern.test(error.message),
    );
  }
});

test("aggregate output cap still applies after the per-page check", () => {
  const limits = {
    ...IMPORT_LIMITS,
    maxOutputChars: 5,
    maxPageDataUrlLength: 100,
  };
  const state = { totalOutputChars: 3 };
  accountOutput("ab", state, limits, "plan.pdf");
  assert.equal(state.totalOutputChars, 5);
  assertPageOutputWithinLimits({ src: "a" }, limits, "plan.pdf");
  assert.throws(
    () => accountOutput("a", state, limits, "plan.pdf"),
    (error) =>
      error instanceof PlanImportError &&
      error.code === "OUTPUT_TOO_LARGE" &&
      /aggregate limit of 5 characters/.test(error.message),
  );
});
