// desktop/raster.mjs
//
// Bun-native plan decoding and sheet rendering for the native desktop host.
// Replaces the browser/Electron decoders in platform/import.mjs and the DOM
// canvas/print pipeline while keeping the same import limits, PDF word boxes
// and display projection semantics.
//
// Exports:
//   decodeFiles(paths, options?) -> [{ name, width, height, ppi, src, text, words }]
//   renderSheet({ sheet, src, overlay?, revisionSrc?, mode?, format? }) -> Buffer
//
// All image work runs in-process through @napi-rs/canvas, pdfjs-dist/legacy,
// utif and @resvg/resvg-js. No browser DOM, canvas, worker fetch, external
// asset resolution or network access is used.

import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { deflateSync } from "node:zlib";
import { createCanvas, loadImage } from "@napi-rs/canvas";

import {
  IMPORT_LIMITS,
  PlanImportError,
  __internal as importInternal,
} from "../platform/import.mjs";
import {
  applyBitonal,
  applyMatrix,
  cssMatrix,
  multiplyMatrix,
  normalizeProjection,
  rotationAboutCentreMatrix,
  textCounterMatrix,
  viewMatrix,
} from "../platform/projection.mjs";

const {
  accountOutput,
  assertPageOutputWithinLimits,
  buildPageContent,
  detectFileKind,
  planPdfRender,
  readRasterInfo,
  readTiffInfo,
} = importInternal;

const MAX_RENDER_SIDE = 3000;
const MAX_SHEET_SIDE = 100000;
const MAX_SHEET_RASTER_SIDE = 4096;
const MAX_SHEET_RASTER_PIXELS = 12_000_000;
const RENDER_DATA_URL_PATTERN = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;

// ---------------------------------------------------------------------------
// Shared helpers

function createAbortError(message = "Plan import aborted") {
  if (typeof DOMException === "function") {
    return new DOMException(message, "AbortError");
  }
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function abortReason(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  return createAbortError();
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortReason(signal);
}

function isAbortError(error) {
  return !!error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function listenAbort(signal, handler) {
  if (!signal || typeof signal.addEventListener !== "function") return () => {};
  signal.addEventListener("abort", handler, { once: true });
  return () => {
    try {
      signal.removeEventListener("abort", handler);
    } catch {
      // ignore listener cleanup failures
    }
  };
}

function emitProgress(onProgress, text) {
  if (typeof onProgress !== "function") return;
  try {
    const result = onProgress(text);
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // Progress reporting is best-effort and must not break decoding.
  }
}

function errorMessage(error) {
  if (error && typeof error.message === "string" && error.message) return error.message;
  return String(error);
}

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function round6(value) {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 1e6) / 1e6;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function releaseCanvas(canvas) {
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    // Canvas will be garbage collected.
  }
}

function get2dContext(canvas) {
  const context = canvas.getContext("2d");
  if (!context) {
    throw new PlanImportError(
      "DECODE_FAILED",
      "Could not create a 2D canvas context",
    );
  }
  return context;
}

async function canvasToPngDataUrl(canvas) {
  const buffer = await canvas.encode("png");
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error("Canvas did not produce a PNG image");
  }
  return "data:image/png;base64," + buffer.toString("base64");
}

// ---------------------------------------------------------------------------
// Import budget helpers (same limits as platform/import.mjs)

function validatePageDimensions(width, height, limits, label) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    throw new PlanImportError(
      "CORRUPT_FILE",
      `${label} has invalid image dimensions`,
    );
  }
  if (width > limits.maxDimension || height > limits.maxDimension) {
    throw new PlanImportError(
      "DIMENSION_TOO_LARGE",
      `${label} is ${width}x${height}px; the limit is ${limits.maxDimension}px per side`,
    );
  }
  const pixels = width * height;
  if (pixels > limits.maxPagePixels) {
    throw new PlanImportError(
      "TOO_MANY_PIXELS",
      `${label} is ${width}x${height}px; the per-page limit is ${limits.maxPagePixels} pixels`,
    );
  }
}

function checkPageBudget(width, height, state, limits, label) {
  validatePageDimensions(width, height, limits, label);
  const pixels = width * height;
  if (state.totalPixels + pixels > limits.maxTotalPixels) {
    throw new PlanImportError(
      "TOO_MANY_PIXELS",
      `${label} would push the import over the aggregate limit of ${limits.maxTotalPixels} pixels`,
    );
  }
}

// ---------------------------------------------------------------------------
// Dependency loaders

let pdfjsPromise = null;
async function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist/legacy/build/pdf.mjs")
      .then((module) => {
        const library =
          module && typeof module.getDocument === "function"
            ? module
            : module && module.default;
        if (!library || typeof library.getDocument !== "function") {
          throw new PlanImportError(
            "DEPENDENCY_MISSING",
            "pdfjs-dist did not expose getDocument",
          );
        }
        return library;
      })
      .catch((error) => {
        pdfjsPromise = null;
        if (error instanceof PlanImportError) throw error;
        throw new PlanImportError(
          "DEPENDENCY_MISSING",
          "pdfjs-dist could not be loaded",
          { cause: error },
        );
      });
  }
  return pdfjsPromise;
}

let utifPromise = null;
async function loadUtif() {
  if (!utifPromise) {
    utifPromise = import("utif")
      .then((module) => {
        const library =
          module && typeof module.decode === "function"
            ? module
            : module && module.default;
        if (
          !library ||
          typeof library.decode !== "function" ||
          typeof library.decodeImage !== "function" ||
          typeof library.toRGBA8 !== "function"
        ) {
          throw new PlanImportError(
            "DEPENDENCY_MISSING",
            "utif did not expose decode, decodeImage and toRGBA8",
          );
        }
        return library;
      })
      .catch((error) => {
        utifPromise = null;
        if (error instanceof PlanImportError) throw error;
        throw new PlanImportError(
          "DEPENDENCY_MISSING",
          "utif could not be loaded",
          { cause: error },
        );
      });
  }
  return utifPromise;
}

// ---------------------------------------------------------------------------
// PDF decoding

async function decodePdfFile(name, bytes, state, signal, onProgress, limits) {
  const pdfjs = await loadPdfjs();
  throwIfAborted(signal);

  let task;
  try {
    task = pdfjs.getDocument({
      data: bytes,
      isEvalSupported: false,
      useWorkerFetch: false,
      useSystemFonts: true,
      disableAutoFetch: true,
      disableStream: true,
      verbosity: 0,
    });
  } catch (error) {
    throw new PlanImportError(
      "CORRUPT_FILE",
      `Could not open PDF "${name}": ${errorMessage(error)}`,
      { cause: error, fileName: name },
    );
  }

  try {
    return await runPdfTask(task, name, state, signal, onProgress, limits);
  } finally {
    try {
      if (typeof task.destroy === "function") await task.destroy();
    } catch {
      // Ignore destroy failure.
    }
  }
}

async function runPdfTask(task, name, state, signal, onProgress, limits) {
  let locked = false;
  let rejectLoading;
  const loadingGate = new Promise((_, reject) => {
    rejectLoading = reject;
  });
  loadingGate.catch(() => {});
  const failLoading = (error) => {
    rejectLoading(error);
    try {
      if (typeof task.destroy === "function") task.destroy();
    } catch {
      // Loading promise is already rejected by the gate.
    }
  };
  task.onPassword = () => {
    locked = true;
    failLoading(
      new PlanImportError(
        "LOCKED_FILE",
        `"${name}" is password-protected`,
        { fileName: name },
      ),
    );
  };
  const removeLoadingAbort = listenAbort(signal, () => failLoading(abortReason(signal)));

  let document;
  try {
    try {
      document = await Promise.race([task.promise, loadingGate]);
    } finally {
      removeLoadingAbort();
    }
  } catch (error) {
    if (signal && signal.aborted) throw abortReason(signal);
    if (error instanceof PlanImportError) throw error;
    if (
      locked ||
      (error &&
        (error.name === "PasswordException" ||
          /password/i.test(String(error.message || ""))))
    ) {
      throw new PlanImportError(
        "LOCKED_FILE",
        `"${name}" is password-protected`,
        { cause: error, fileName: name },
      );
    }
    throw new PlanImportError(
      "CORRUPT_FILE",
      `Could not read PDF "${name}": ${errorMessage(error)}`,
      { cause: error, fileName: name },
    );
  }

  throwIfAborted(signal);
  if (!document || !Number.isInteger(document.numPages) || document.numPages < 1) {
    throw new PlanImportError(
      "CORRUPT_FILE",
      `PDF "${name}" has no pages`,
      { fileName: name },
    );
  }
  const pageCount = document.numPages;
  if (pageCount > limits.maxPagesPerFile) {
    throw new PlanImportError(
      "TOO_MANY_PAGES",
      `PDF "${name}" has ${pageCount} pages; the per-file limit is ${limits.maxPagesPerFile}`,
      { fileName: name },
    );
  }
  if (state.totalPages + pageCount > limits.maxTotalPages) {
    throw new PlanImportError(
      "TOO_MANY_PAGES",
      `Import would exceed the aggregate limit of ${limits.maxTotalPages} pages`,
      { fileName: name },
    );
  }

  emitProgress(
    onProgress,
    `Decoding ${name} (${pageCount} page${pageCount === 1 ? "" : "s"})`,
  );
  const pages = [];
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    throwIfAborted(signal);
    emitProgress(onProgress, `Rendering ${name} page ${pageNumber}/${pageCount}`);
    let page;
    try {
      page = await document.getPage(pageNumber);
    } catch (error) {
      if (signal && signal.aborted) throw abortReason(signal);
      throw new PlanImportError(
        "CORRUPT_FILE",
        `Could not read "${name}" page ${pageNumber}: ${errorMessage(error)}`,
        { cause: error, fileName: name },
      );
    }
    let canvas = null;
    try {
      if (signal && signal.aborted) throw abortReason(signal);
      const baseViewport = page.getViewport({ scale: 1 });
      if (
        !Number.isFinite(baseViewport.width) ||
        !Number.isFinite(baseViewport.height) ||
        !(baseViewport.width > 0) ||
        !(baseViewport.height > 0)
      ) {
        throw new Error("Page has invalid dimensions");
      }
      const renderPlan = planPdfRender(baseViewport.width, baseViewport.height, limits);
      const label = `${name} page ${pageNumber}`;
      checkPageBudget(renderPlan.width, renderPlan.height, state, limits, label);
      const viewport = page.getViewport({ scale: renderPlan.scale });
      canvas = createCanvas(renderPlan.width, renderPlan.height);
      const context = get2dContext(canvas);
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, renderPlan.width, renderPlan.height);
      const renderTask = page.render({
        canvasContext: context,
        viewport,
        canvas,
      });
      const removeRenderAbort = listenAbort(signal, () => {
        try {
          renderTask.cancel();
        } catch {
          // ignore cancel errors
        }
      });
      try {
        await renderTask.promise;
      } catch (error) {
        if (signal && signal.aborted) throw abortReason(signal);
        if (error && error.name === "RenderingCancelledException") {
          throw createAbortError();
        }
        throw error;
      } finally {
        removeRenderAbort();
      }
      if (signal && signal.aborted) throw abortReason(signal);

      let textContent;
      try {
        textContent = await page.getTextContent();
      } catch (error) {
        if (signal && signal.aborted) throw abortReason(signal);
        throw new Error(`text extraction failed: ${errorMessage(error)}`);
      }
      if (signal && signal.aborted) throw abortReason(signal);
      const { text, words } = buildPageContent(
        textContent && Array.isArray(textContent.items) ? textContent.items : [],
        viewport.transform,
        renderPlan.width,
        renderPlan.height,
      );
      assertPageOutputWithinLimits({ text, words }, limits, label);
      const src = await canvasToPngDataUrl(canvas);
      releaseCanvas(canvas);
      canvas = null;
      assertPageOutputWithinLimits({ src }, limits, label);
      accountOutput(src, state, limits, name);
      state.totalPixels += renderPlan.width * renderPlan.height;
      state.totalPages += 1;
      pages.push({
        name: pageCount > 1 ? `${name}#${pageNumber}` : name,
        width: renderPlan.width,
        height: renderPlan.height,
        ppi: renderPlan.ppi,
        src,
        text,
        words,
      });
    } catch (error) {
      if (signal && signal.aborted) throw abortReason(signal);
      if (error instanceof PlanImportError || isAbortError(error)) throw error;
      throw new PlanImportError(
        "CORRUPT_FILE",
        `Could not decode "${name}" page ${pageNumber}: ${errorMessage(error)}`,
        { cause: error, fileName: name },
      );
    } finally {
      if (canvas) releaseCanvas(canvas);
      try {
        if (page && typeof page.cleanup === "function") page.cleanup();
      } catch {
        // ignore page cleanup failure
      }
    }
  }
  return pages;
}

// ---------------------------------------------------------------------------
// Raster and TIFF decoding

async function decodeRasterFile(name, bytes, info, state, signal, onProgress, limits) {
  emitProgress(onProgress, `Decoding ${name}`);
  if (state.totalPages + 1 > limits.maxTotalPages) {
    throw new PlanImportError(
      "TOO_MANY_PAGES",
      `Import would exceed the aggregate limit of ${limits.maxTotalPages} pages`,
      { fileName: name },
    );
  }
  checkPageBudget(info.width, info.height, state, limits, name);
  let source = null;
  let canvas = null;
  let context = null;
  try {
    if (signal && signal.aborted) throw abortReason(signal);
    source = await loadImage(bytes);
    if (signal && signal.aborted) throw abortReason(signal);
    if (!source || !(source.width > 0) || !(source.height > 0)) {
      throw new Error("Image has invalid dimensions");
    }
    // loadImage applies EXIF orientation (like createImageBitmap from-image),
    // so the decoded dimensions already reflect the display orientation.
    const width = source.width;
    const height = source.height;
    if (width !== info.width || height !== info.height) {
      checkPageBudget(width, height, state, limits, name);
    }
    canvas = createCanvas(width, height);
    context = get2dContext(canvas);
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in context) context.imageSmoothingQuality = "high";
    context.drawImage(source, 0, 0, width, height);
    const src = await canvasToPngDataUrl(canvas);
    releaseCanvas(canvas);
    canvas = null;
    context = null;
    assertPageOutputWithinLimits({ src }, limits, name);
    accountOutput(src, state, limits, name);
    state.totalPixels += width * height;
    state.totalPages += 1;
    return {
      name,
      width,
      height,
      ppi: info.ppi || 0,
      src,
      text: "",
      words: [],
    };
  } catch (error) {
    if (signal && signal.aborted) throw abortReason(signal);
    if (error instanceof PlanImportError || isAbortError(error)) throw error;
    throw new PlanImportError(
      "CORRUPT_FILE",
      `Could not decode image "${name}": ${errorMessage(error)}`,
      { cause: error, fileName: name },
    );
  } finally {
    if (canvas) releaseCanvas(canvas);
    try {
      if (source && typeof source.close === "function") source.close();
    } catch {
      // ignore image release failure
    }
  }
}

async function decodeTiffFile(name, bytes, pagesMeta, state, signal, onProgress, limits) {
  const UTIF = await loadUtif();
  throwIfAborted(signal);
  const pageCount = pagesMeta.length;
  if (pageCount > limits.maxPagesPerFile) {
    throw new PlanImportError(
      "TOO_MANY_PAGES",
      `TIFF "${name}" has ${pageCount} pages; the per-file limit is ${limits.maxPagesPerFile}`,
      { fileName: name },
    );
  }
  if (state.totalPages + pageCount > limits.maxTotalPages) {
    throw new PlanImportError(
      "TOO_MANY_PAGES",
      `Import would exceed the aggregate limit of ${limits.maxTotalPages} pages`,
      { fileName: name },
    );
  }
  emitProgress(
    onProgress,
    `Decoding ${name} (${pageCount} page${pageCount === 1 ? "" : "s"})`,
  );
  const buffer =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.slice().buffer;
  let ifds;
  try {
    ifds = UTIF.decode(buffer);
  } catch (error) {
    if (signal && signal.aborted) throw abortReason(signal);
    throw new PlanImportError(
      "CORRUPT_FILE",
      `Could not read TIFF "${name}": ${errorMessage(error)}`,
      { cause: error, fileName: name },
    );
  }
  if (!Array.isArray(ifds) || ifds.length !== pageCount) {
    throw new PlanImportError(
      "CORRUPT_FILE",
      `TIFF "${name}" page table could not be decoded`,
      { fileName: name },
    );
  }
  const pages = [];
  for (let index = 0; index < pageCount; index += 1) {
    throwIfAborted(signal);
    const meta = pagesMeta[index];
    const label = `${name} page ${index + 1}`;
    emitProgress(onProgress, `Rendering ${name} page ${index + 1}/${pageCount}`);
    checkPageBudget(meta.width, meta.height, state, limits, label);
    const ifd = ifds[index];
    let canvas = null;
    try {
      UTIF.decodeImage(buffer, ifd);
      if (signal && signal.aborted) throw abortReason(signal);
      const width = meta.width;
      const height = meta.height;
      if (
        (ifd.width !== undefined && Number(ifd.width) !== width) ||
        (ifd.height !== undefined && Number(ifd.height) !== height)
      ) {
        throw new Error("TIFF frame dimensions changed during decode");
      }
      const rgba = UTIF.toRGBA8(ifd);
      if (!ArrayBuffer.isView(rgba) || rgba.byteLength < width * height * 4) {
        throw new Error("TIFF frame data is incomplete");
      }
      canvas = createCanvas(width, height);
      const context = get2dContext(canvas);
      const imageData = context.createImageData(width, height);
      const sourcePixels = new Uint8ClampedArray(
        rgba.buffer,
        rgba.byteOffset,
        width * height * 4,
      );
      imageData.data.set(sourcePixels);
      context.putImageData(imageData, 0, 0);
      const src = await canvasToPngDataUrl(canvas);
      releaseCanvas(canvas);
      canvas = null;
      assertPageOutputWithinLimits({ src }, limits, label);
      accountOutput(src, state, limits, name);
      state.totalPixels += width * height;
      state.totalPages += 1;
      pages.push({
        name: pageCount > 1 ? `${name}#${index + 1}` : name,
        width,
        height,
        ppi: meta.ppi || 0,
        src,
        text: "",
        words: [],
      });
    } catch (error) {
      if (signal && signal.aborted) throw abortReason(signal);
      if (error instanceof PlanImportError || isAbortError(error)) throw error;
      throw new PlanImportError(
        "CORRUPT_FILE",
        `Could not decode TIFF "${name}" page ${index + 1}: ${errorMessage(error)}`,
        { cause: error, fileName: name },
      );
    } finally {
      if (canvas) releaseCanvas(canvas);
      try {
        if (ifd) ifd.data = null;
      } catch {
        // ignore release failure
      }
    }
  }
  return pages;
}

// ---------------------------------------------------------------------------
// decodeFiles(paths, options?)

function normalizePaths(paths) {
  if (paths === null || paths === undefined) return [];
  if (typeof paths === "string") {
    throw new PlanImportError("INVALID_INPUT", "paths must be an array of file paths");
  }
  let list;
  if (typeof paths[Symbol.iterator] === "function") list = Array.from(paths);
  else if (typeof paths.length === "number") list = Array.from(paths);
  else {
    throw new PlanImportError("INVALID_INPUT", "paths must be an array of file paths");
  }
  for (const entry of list) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new PlanImportError("INVALID_INPUT", "Each path must be a non-empty string");
    }
  }
  return list;
}

async function preflightPaths(list, limits) {
  if (list.length > limits.maxFiles) {
    throw new PlanImportError(
      "TOO_MANY_FILES",
      `Too many files: ${list.length}; the limit is ${limits.maxFiles}`,
    );
  }
  let declaredTotal = 0;
  const stats = [];
  for (const path of list) {
    const name = basename(path) || "untitled";
    let info;
    try {
      info = await stat(path);
    } catch (error) {
      throw new PlanImportError("DECODE_FAILED", `Could not read "${name}"`, {
        cause: error,
        fileName: name,
      });
    }
    if (!info.isFile()) {
      throw new PlanImportError("DECODE_FAILED", `Could not read "${name}"`, {
        fileName: name,
      });
    }
    if (!Number.isFinite(info.size) || info.size < 0) {
      throw new PlanImportError(
        "INVALID_INPUT",
        `"${name}" has an invalid size`,
      );
    }
    if (info.size > limits.maxFileBytes) {
      throw new PlanImportError(
        "FILE_TOO_LARGE",
        `"${name}" is larger than ${limits.maxFileBytes} bytes`,
        { fileName: name },
      );
    }
    declaredTotal += info.size;
    if (declaredTotal > limits.maxTotalInputBytes) {
      throw new PlanImportError(
        "TOTAL_INPUT_TOO_LARGE",
        `Input files exceed the aggregate limit of ${limits.maxTotalInputBytes} bytes`,
      );
    }
    stats.push(info);
  }
}

async function readPathBytes(path, name, state, limits, signal) {
  throwIfAborted(signal);
  let bytes;
  try {
    const buffer = await readFile(path);
    bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } catch (error) {
    if (signal && signal.aborted) throw abortReason(signal);
    throw new PlanImportError("DECODE_FAILED", `Could not read "${name}"`, {
      cause: error,
      fileName: name,
    });
  }
  if (signal && signal.aborted) throw abortReason(signal);
  if (bytes.byteLength > limits.maxFileBytes) {
    throw new PlanImportError(
      "FILE_TOO_LARGE",
      `"${name}" is larger than ${limits.maxFileBytes} bytes`,
      { fileName: name },
    );
  }
  state.inputBytes += bytes.byteLength;
  if (state.inputBytes > limits.maxTotalInputBytes) {
    throw new PlanImportError(
      "TOTAL_INPUT_TOO_LARGE",
      `Input files exceed the aggregate limit of ${limits.maxTotalInputBytes} bytes`,
      { fileName: name },
    );
  }
  return bytes;
}

export async function decodeFiles(paths, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const onProgress = opts.onProgress;
  const signal = opts.signal && typeof opts.signal === "object" ? opts.signal : null;
  const limits = IMPORT_LIMITS;
  throwIfAborted(signal);
  const list = normalizePaths(paths);
  await preflightPaths(list, limits);
  throwIfAborted(signal);

  const state = {
    inputBytes: 0,
    totalPages: 0,
    totalPixels: 0,
    totalOutputChars: 0,
  };
  const results = [];

  for (const path of list) {
    throwIfAborted(signal);
    const name = basename(path) || "untitled";
    emitProgress(onProgress, `Reading ${name}`);
    try {
      const bytes = await readPathBytes(path, name, state, limits, signal);
      if (signal && signal.aborted) throw abortReason(signal);
      if (bytes.byteLength === 0) {
        throw new PlanImportError(
          "CORRUPT_FILE",
          `"${name}" is empty`,
          { fileName: name },
        );
      }
      const kind = detectFileKind(bytes, name);
      if (!kind) {
        throw new PlanImportError(
          "UNSUPPORTED_TYPE",
          `Unsupported plan file type: "${name}"`,
          { fileName: name },
        );
      }
      let pages;
      if (kind === "pdf") {
        pages = await decodePdfFile(name, bytes, state, signal, onProgress, limits);
      } else if (kind === "tiff") {
        let pagesMeta;
        try {
          pagesMeta = readTiffInfo(bytes);
        } catch (error) {
          if (error instanceof PlanImportError) throw error;
          throw new PlanImportError(
            "CORRUPT_FILE",
            `Could not read TIFF "${name}": ${errorMessage(error)}`,
            { cause: error, fileName: name },
          );
        }
        pages = await decodeTiffFile(
          name,
          bytes,
          pagesMeta,
          state,
          signal,
          onProgress,
          limits,
        );
      } else {
        let info;
        try {
          info = readRasterInfo(bytes, kind);
        } catch (error) {
          if (error instanceof PlanImportError) throw error;
          throw new PlanImportError(
            "CORRUPT_FILE",
            `Could not read "${name}": ${errorMessage(error)}`,
            { cause: error, fileName: name },
          );
        }
        const page = await decodeRasterFile(
          name,
          bytes,
          info,
          state,
          signal,
          onProgress,
          limits,
        );
        pages = [page];
      }
      for (const page of pages) results.push(page);
    } catch (error) {
      if (signal && signal.aborted) throw abortReason(signal);
      if (isAbortError(error)) throw error;
      if (error instanceof PlanImportError) {
        if (!error.fileName) error.fileName = name;
        throw error;
      }
      throw new PlanImportError(
        "CORRUPT_FILE",
        `Could not decode "${name}": ${errorMessage(error)}`,
        { cause: error, fileName: name },
      );
    }
  }
  throwIfAborted(signal);
  return results;
}

// ---------------------------------------------------------------------------
// Sheet rendering

function sheetDimensions(sheet) {
  if (!sheet || typeof sheet !== "object") {
    throw new Error("Sheet is required");
  }
  const width = Number(sheet.width);
  const height = Number(sheet.height);
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_SHEET_SIDE ||
    height > MAX_SHEET_SIDE
  ) {
    throw new Error("Sheet has invalid dimensions");
  }
  return { W: width, H: height };
}

function parseImageDataUrl(value, label) {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a base64 PNG or JPEG data URL`);
  }
  const match = RENDER_DATA_URL_PATTERN.exec(value);
  if (!match) {
    throw new Error(`${label} must be a base64 PNG or JPEG data URL`);
  }
  const mime = match[1];
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length === 0) {
    throw new Error(`${label} is empty`);
  }
  if (
    mime === "png" &&
    !(
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    )
  ) {
    throw new Error(`${label} is not a valid PNG image`);
  }
  if (
    mime === "jpeg" &&
    !(bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
  ) {
    throw new Error(`${label} is not a valid JPEG image`);
  }
  return { bytes, mime };
}

async function loadSheetImage(value, label) {
  const { bytes } = parseImageDataUrl(value, label);
  let image;
  try {
    image = await loadImage(bytes);
  } catch (error) {
    throw new Error(`Could not decode ${label}: ${errorMessage(error)}`);
  }
  if (
    !image ||
    !Number.isFinite(image.width) ||
    !Number.isFinite(image.height) ||
    image.width < 1 ||
    image.height < 1
  ) {
    throw new Error(`${label} has invalid dimensions`);
  }
  return image;
}

function imageDensity(image, W, H) {
  const density = Math.max(image.width / W, image.height / H);
  return Number.isFinite(density) && density > 0 ? density : 1;
}

function ceilPixels(value) {
  return Math.max(1, Math.ceil(value - 1e-5));
}

function sheetRasterSize(W, H, scale) {
  const width = Math.max(1, Math.ceil(W * scale - 1e-5));
  const height = Math.max(1, Math.ceil(H * scale - 1e-5));
  if (
    width > MAX_SHEET_RASTER_SIDE ||
    height > MAX_SHEET_RASTER_SIDE ||
    width * height > MAX_SHEET_RASTER_PIXELS
  ) {
    throw new Error("Sheet raster exceeds the render limit");
  }
  return { width, height };
}

function rasterizeSheetImage(image, W, H, scale) {
  const size = sheetRasterSize(W, H, scale);
  const canvas = createCanvas(size.width, size.height);
  const context = get2dContext(canvas);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, size.width, size.height);
  context.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in context) context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, size.width, size.height);
  return canvas;
}

function revisionAlignmentMatrix(sheet, W, H) {
  const cx = W / 2;
  const cy = H / 2;
  const zRaw = Number(sheet.zoom);
  const zoom = Number.isFinite(zRaw) && zRaw > 0 ? zRaw : 1;
  const angleRaw = Number(sheet.angle);
  const angle = Number.isFinite(angleRaw) ? angleRaw : 0;
  const dx = finiteNumber(sheet.dx, 0);
  const dy = finiteNumber(sheet.dy, 0);
  const rotation = rotationAboutCentreMatrix(W, H, angle);
  const scaling = [zoom, 0, 0, zoom, cx * (1 - zoom), cy * (1 - zoom)];
  const translation = [1, 0, 0, 1, dx, dy];
  return multiplyMatrix(translation, multiplyMatrix(scaling, rotation));
}

function rasterizeAlignedRevision(image, W, H, scale, sheet) {
  const size = sheetRasterSize(W, H, scale);
  const canvas = createCanvas(size.width, size.height);
  const context = get2dContext(canvas);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, size.width, size.height);
  const alignment = revisionAlignmentMatrix(sheet, W, H);
  const toRaster = [size.width / W, 0, 0, size.height / H, 0, 0];
  const matrix = multiplyMatrix(toRaster, alignment);
  context.save();
  context.setTransform(
    matrix[0],
    matrix[1],
    matrix[2],
    matrix[3],
    matrix[4],
    matrix[5],
  );
  context.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in context) context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, W, H);
  context.restore();
  return canvas;
}

function needsSheetFilter(projection) {
  return (
    projection.bitonal ||
    projection.brightness !== 100 ||
    projection.contrast !== 100 ||
    projection.invert
  );
}

function applySheetFilter(pixels, projection) {
  if (projection.bitonal) {
    applyBitonal(pixels, projection);
    return;
  }
  if (
    projection.brightness === 100 &&
    projection.contrast === 100 &&
    !projection.invert
  ) {
    return;
  }
  const brightness = projection.brightness / 100;
  const contrast = projection.contrast / 100;
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      let value = (pixels[i + channel] / 255) * brightness;
      value = (value - 0.5) * contrast + 0.5;
      if (projection.invert) value = 1 - value;
      value = Math.min(1, Math.max(0, value));
      pixels[i + channel] = Math.round(value * 255);
    }
  }
}

function rasterizeRevisionDiff(baseCanvas, revisionCanvas) {
  const width = baseCanvas.width;
  const height = baseCanvas.height;
  if (revisionCanvas.width !== width || revisionCanvas.height !== height) {
    throw new Error("Revision raster does not match the sheet raster");
  }
  const baseContext = get2dContext(baseCanvas);
  const revisionContext = get2dContext(revisionCanvas);
  const baseData = baseContext.getImageData(0, 0, width, height);
  const revisionData = revisionContext.getImageData(0, 0, width, height);
  const diffCanvas = createCanvas(width, height);
  const diffContext = get2dContext(diffCanvas);
  const output = diffContext.createImageData(width, height);
  const bd = baseData.data;
  const rd = revisionData.data;
  const od = output.data;
  for (let i = 0; i + 3 < bd.length; i += 4) {
    const bl = 0.299 * bd[i] + 0.587 * bd[i + 1] + 0.114 * bd[i + 2];
    const rl = 0.299 * rd[i] + 0.587 * rd[i + 1] + 0.114 * rd[i + 2];
    const baseInk = bl < 205;
    const revisionInk = rl < 205;
    if (baseInk && !revisionInk) {
      od[i] = 200;
      od[i + 1] = 30;
      od[i + 2] = 30;
      od[i + 3] = 255;
    } else if (revisionInk && !baseInk) {
      od[i] = 30;
      od[i + 1] = 80;
      od[i + 2] = 220;
      od[i + 3] = 255;
    } else {
      od[i] = 0;
      od[i + 1] = 0;
      od[i + 2] = 0;
      od[i + 3] = 0;
    }
  }
  diffContext.putImageData(output, 0, 0);
  return diffCanvas;
}

function drawProjectedLayer(context, layerCanvas, matrix, W, H) {
  context.save();
  context.setTransform(
    matrix[0],
    matrix[1],
    matrix[2],
    matrix[3],
    matrix[4],
    matrix[5],
  );
  context.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in context) context.imageSmoothingQuality = "high";
  context.drawImage(layerCanvas, 0, 0, W, H);
  context.restore();
}

// ---------------------------------------------------------------------------
// Overlay SVG sanitizing and rendering

// Copy of platform/overlay.css rules resolved against the sheet's --po-u
// (kept inline so the native helper does not depend on web CSS at runtime).
const OVERLAY_CSS_SOURCE = `
.plumb-overlay {
  --po-paper: #ffffff;
  --po-ink: #18161d;
  --po-muted: #62606a;
  --po-line: #cfcbd8;
  --po-accent: #7342f4;
  --po-danger: #b82842;
  --po-u: 1;
  font-family: Manrope, system-ui, -apple-system, "Segoe UI", sans-serif;
}
.plumb-overlay .po-mark { cursor: pointer; }
.plumb-overlay .po-mark.is-selected { cursor: move; }
.plumb-overlay .picked .po-shape {
  stroke: var(--po-accent);
  stroke-dasharray: 6 3;
  filter: drop-shadow(0 0 2px #743ef58c);
  cursor: move;
}
.plumb-overlay .po-shape { stroke-linejoin: round; stroke-linecap: round; }
.plumb-overlay .po-area-fill {
  fill-opacity: 0.18;
  stroke-width: calc(var(--po-u) * 2.6 * 1px);
}
.plumb-overlay .po-area-line { stroke-width: calc(var(--po-u) * 2.6 * 1px); }
.plumb-overlay .po-zone-line {
  fill-opacity: 0.07;
  stroke-width: calc(var(--po-u) * 2.6 * 1px);
  stroke-dasharray: calc(var(--po-u) * 9 * 1px) calc(var(--po-u) * 6 * 1px);
}
.plumb-overlay .po-line { stroke-width: calc(var(--po-u) * 5 * 1px); }
.plumb-overlay .po-tick { stroke-width: calc(var(--po-u) * 3.4 * 1px); stroke-linecap: round; }
.plumb-overlay .po-dim-line { stroke-width: calc(var(--po-u) * 2 * 1px); }
.plumb-overlay .po-dim-ext {
  stroke-width: calc(var(--po-u) * 1.4 * 1px);
  stroke-opacity: 0.72;
}
.plumb-overlay .po-arrow-line,
.plumb-overlay .po-ink-line { stroke-width: calc(var(--po-u) * 3.4 * 1px); }
.plumb-overlay .po-leader {
  stroke-width: calc(var(--po-u) * 1.8 * 1px);
  stroke-linejoin: round;
  stroke-linecap: round;
}
.plumb-overlay .po-rect,
.plumb-overlay .po-oval,
.plumb-overlay .po-cloud { stroke-width: calc(var(--po-u) * 2.8 * 1px); }
.plumb-overlay .po-rect,
.plumb-overlay .po-oval { fill-opacity: 0.08; }
.plumb-overlay .po-cloud { fill-opacity: 0.05; }
.plumb-overlay .po-highlight-fill {
  fill-opacity: 0.30;
  stroke-opacity: 0.45;
  stroke-width: calc(var(--po-u) * 1.5 * 1px);
}
.plumb-overlay .po-highlight-line { stroke-width: calc(var(--po-u) * 10 * 1px); opacity: 0.38; }
.plumb-overlay .po-highlight-dot { opacity: 0.55; }
.plumb-overlay .po-count-ring {
  stroke: var(--po-paper);
  stroke-width: calc(var(--po-u) * 3 * 1px);
}
.plumb-overlay .po-count-dot { fill: var(--po-paper); stroke: none; }
.plumb-overlay .po-attach-diamond {
  fill: var(--po-paper);
  stroke-width: calc(var(--po-u) * 3.2 * 1px);
  stroke-linejoin: round;
}
.plumb-overlay .po-attach-dot { stroke: none; }
.plumb-overlay .po-anchor-dot {
  fill: var(--po-paper);
  stroke-width: calc(var(--po-u) * 2.2 * 1px);
}
.plumb-overlay .po-link-ring {
  fill: var(--po-paper);
  stroke-width: calc(var(--po-u) * 3 * 1px);
}
.plumb-overlay .po-link-arrow { stroke-width: calc(var(--po-u) * 2.6 * 1px); }
.plumb-overlay .po-dot { stroke: none; }
.plumb-overlay .po-mark.is-selected .po-area-fill,
.plumb-overlay .po-mark.is-selected .po-area-line,
.plumb-overlay .po-mark.is-selected .po-zone-line,
.plumb-overlay .po-mark.is-selected .po-line,
.plumb-overlay .po-mark.is-selected .po-dim-line,
.plumb-overlay .po-mark.is-selected .po-arrow-line,
.plumb-overlay .po-mark.is-selected .po-rect,
.plumb-overlay .po-mark.is-selected .po-oval,
.plumb-overlay .po-mark.is-selected .po-cloud {
  stroke-width: calc(var(--po-u) * 4.5 * 1px);
}
.plumb-overlay .po-mark.is-selected .po-area-fill { fill-opacity: 0.26; }
.plumb-overlay .po-handle {
  fill: var(--po-paper);
  stroke: var(--po-accent);
  stroke-width: calc(var(--po-u) * 2.6 * 1px);
  pointer-events: none;
}
.plumb-overlay .po-hit {
  fill: var(--po-paper);
  fill-opacity: 0;
  stroke: none;
  pointer-events: all;
  cursor: move;
}
.plumb-overlay .po-label {
  font-family: Manrope, system-ui, -apple-system, "Segoe UI", sans-serif;
  font-size: calc(var(--po-u) * 13 * 1px);
  font-weight: 650;
  fill: var(--po-ink);
  stroke: var(--po-paper);
  stroke-opacity: 0.92;
  stroke-width: calc(var(--po-u) * 4.5 * 1px);
  stroke-linejoin: round;
  paint-order: stroke;
  dominant-baseline: central;
  user-select: none;
  -webkit-user-select: none;
}
.plumb-overlay .po-label-more {
  font-size: calc(var(--po-u) * 10.5 * 1px);
  font-weight: 600;
  fill: var(--po-muted);
}
.plumb-overlay .po-mark.is-warning .po-label {
  text-decoration-line: underline;
  text-decoration-color: var(--po-danger);
  text-decoration-thickness: calc(var(--po-u) * 1.6 * 1px);
}
.plumb-overlay .po-mark.is-warning .po-label-more { fill: var(--po-danger); }
.plumb-overlay .po-legend-box {
  fill: var(--po-paper);
  fill-opacity: 0.94;
  stroke: var(--po-line);
  stroke-width: calc(var(--po-u) * 1.4 * 1px);
}
.plumb-overlay .po-legend-title {
  font-family: Manrope, system-ui, -apple-system, "Segoe UI", sans-serif;
  font-size: calc(var(--po-u) * 13.5 * 1px);
  font-weight: 700;
  fill: var(--po-ink);
  dominant-baseline: central;
  user-select: none;
  -webkit-user-select: none;
}
.plumb-overlay .po-legend-text {
  font-family: Manrope, system-ui, -apple-system, "Segoe UI", sans-serif;
  font-size: calc(var(--po-u) * 12 * 1px);
  font-weight: 550;
  fill: var(--po-ink);
  dominant-baseline: central;
  user-select: none;
  -webkit-user-select: none;
}
.plumb-overlay .po-legend-line { stroke-width: calc(var(--po-u) * 4 * 1px); }
.plumb-overlay .po-legend-swatch { stroke-width: calc(var(--po-u) * 1.8 * 1px); }
.plumb-overlay .po-legend-dot {
  stroke: var(--po-paper);
  stroke-width: calc(var(--po-u) * 2.5 * 1px);
}
.plumb-overlay .po-legend-diamond {
  fill: var(--po-paper);
  stroke-width: calc(var(--po-u) * 3 * 1px);
  stroke-linejoin: round;
}
`;

const OVERLAY_PRINT_CSS =
  ".plumb-overlay .po-hit, .plumb-overlay .po-handle { display: none; }";

const OVERLAY_VARS = Object.freeze({
  "--po-paper": "#ffffff",
  "--po-ink": "#18161d",
  "--po-muted": "#62606a",
  "--po-line": "#cfcbd8",
  "--po-accent": "#7342f4",
  "--po-danger": "#b82842",
});

const OVERLAY_TAGS = new Set([
  "g",
  "title",
  "path",
  "line",
  "polyline",
  "polygon",
  "circle",
  "ellipse",
  "rect",
  "text",
  "tspan",
]);

const OVERLAY_DANGEROUS_TAGS = new Set([
  "script",
  "style",
  "image",
  "use",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "link",
  "a",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "video",
  "audio",
  "canvas",
  "filter",
  "pattern",
  "mask",
  "symbol",
  "clippath",
  "defs",
  "metadata",
  "handler",
  "listener",
]);

const OVERLAY_ATTRS = new Set([
  "class",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-opacity",
  "stroke-width",
  "stroke-linejoin",
  "stroke-linecap",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "opacity",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "width",
  "height",
  "points",
  "d",
  "transform",
  "font-size",
  "font-weight",
  "font-family",
  "text-anchor",
  "dominant-baseline",
  "alignment-baseline",
  "dy",
  "dx",
  "paint-order",
  "vector-effect",
  "aria-label",
  "data-mark",
  "data-kind",
  "data-selected",
  "data-vertex",
]);

const OVERLAY_DANGEROUS_ATTRS = new Set([
  "href",
  "xlink:href",
  "src",
  "xmlns",
  "xmlns:xlink",
  "action",
  "formaction",
  "poster",
  "data",
  "codebase",
]);

function hasUnsafeAttributeValue(attr, value) {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) return true;
  if (attr === "transform") {
    const allowed = /^(?:matrix|translate|scale|rotate|skewX|skewY)\([0-9eE+\-.,\s]+\)(?:\s+(?:matrix|translate|scale|rotate|skewX|skewY)\([0-9eE+\-.,\s]+\))*$/;
    return !allowed.test(value.trim());
  }
  if (attr === "class") {
    return !/^[A-Za-z0-9 _-]*$/.test(value);
  }
  if (attr === "aria-label" || attr.startsWith("data-")) return false;
  return (
    /<|>/.test(value) ||
    /url\s*\(/i.test(value) ||
    /javascript:/i.test(value) ||
    /data:/i.test(value) ||
    /file:/i.test(value) ||
    /https?:/i.test(value) ||
    /@import/i.test(value) ||
    /expression\s*\(/i.test(value)
  );
}

function decodeXmlEntities(value) {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (match, body) => {
      if (body === "amp") return "&";
      if (body === "lt") return "<";
      if (body === "gt") return ">";
      if (body === "quot") return '"';
      if (body === "apos") return "'";
      if (body.startsWith("#x") || body.startsWith("#X")) {
        const code = Number.parseInt(body.slice(2), 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (body.startsWith("#")) {
        const code = Number.parseInt(body.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return match;
    },
  );
}

function escapeXmlText(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeXmlAttr(value) {
  return escapeXmlText(value).replace(/"/g, "&quot;");
}

function sanitizeOverlayFragment(overlay, W, H, projection) {
  let index = 0;
  let scaleUnit = 1;
  const root = { tag: "#root", attrs: {}, children: [] };
  const stack = [root];
  let sawElement = false;
  const appendText = (raw) => {
    if (raw.length === 0) return;
    const decoded = decodeXmlEntities(raw);
    stack[stack.length - 1].children.push({ text: decoded });
  };

  while (index < overlay.length) {
    const lt = overlay.indexOf("<", index);
    if (lt < 0) {
      appendText(overlay.slice(index));
      break;
    }
    if (lt > index) appendText(overlay.slice(index, lt));
    index = lt;
    if (overlay.startsWith("<!--", index)) {
      const end = overlay.indexOf("-->", index + 4);
      if (end < 0) throw new Error("Invalid overlay SVG: unterminated comment");
      index = end + 3;
      continue;
    }
    if (overlay.startsWith("<!", index) || overlay.startsWith("<?", index)) {
      index += 2;
      throw new Error("Invalid overlay SVG: declarations are not allowed");
    }
    index += 1;
    if (overlay[index] === "/") {
      index += 1;
      const match = /^([A-Za-z][\w:-]*)\s*>/.exec(overlay.slice(index));
      if (!match) throw new Error("Invalid overlay SVG: malformed closing tag");
      index += match[0].length;
      const tag = match[1];
      const top = stack[stack.length - 1];
      if (top.tag !== tag) throw new Error("Invalid overlay SVG: mismatched closing tag");
      stack.pop();
      continue;
    }
    const nameMatch = /^([A-Za-z][\w:-]*)/.exec(overlay.slice(index));
    if (!nameMatch) throw new Error("Invalid overlay SVG: malformed tag");
    const tag = nameMatch[1];
    const lowerTag = tag.toLowerCase();
    index += tag.length;
    if (OVERLAY_DANGEROUS_TAGS.has(lowerTag) || !OVERLAY_TAGS.has(tag)) {
      throw new Error(`Unsupported overlay element <${tag}>`);
    }
    sawElement = true;
    const attrs = {};
    let selfClosing = false;
    while (true) {
      while (index < overlay.length && /\s/.test(overlay[index])) index += 1;
      if (index >= overlay.length) {
        throw new Error("Invalid overlay SVG: unterminated tag");
      }
      const ch = overlay[index];
      if (ch === ">") {
        index += 1;
        break;
      }
      if (ch === "/" && overlay[index + 1] === ">") {
        selfClosing = true;
        index += 2;
        break;
      }
      const attrMatch = /^([A-Za-z_:][\w:.-]*)/.exec(overlay.slice(index));
      if (!attrMatch) throw new Error("Invalid overlay SVG: malformed attribute");
      const attrName = attrMatch[1];
      const lowerAttr = attrName.toLowerCase();
      index += attrName.length;
      while (index < overlay.length && /\s/.test(overlay[index])) index += 1;
      if (overlay[index] !== "=") {
        throw new Error("Invalid overlay SVG: malformed attribute");
      }
      index += 1;
      while (index < overlay.length && /\s/.test(overlay[index])) index += 1;
      const quote = overlay[index];
      if (quote !== "'" && quote !== '"') {
        throw new Error("Invalid overlay SVG: attribute value must be quoted");
      }
      const end = overlay.indexOf(quote, index + 1);
      if (end < 0) throw new Error("Invalid overlay SVG: unterminated attribute");
      const rawValue = overlay.slice(index + 1, end);
      index = end + 1;
      const value = decodeXmlEntities(rawValue);
      if (lowerAttr === "style") {
        const unitMatch =
          /^\s*--po-u\s*:\s*([+-]?(?:\d+\.?\d*|\.\d+))\s*;?\s*$/.exec(value);
        if (!unitMatch) {
          throw new Error("Unsupported overlay style attribute");
        }
        const parsed = Number(unitMatch[1]);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error("Invalid overlay scale");
        }
        scaleUnit = Math.min(parsed, 1000);
        continue;
      }
      if (
        lowerAttr.startsWith("on") ||
        OVERLAY_DANGEROUS_ATTRS.has(lowerAttr) ||
        lowerAttr.includes(":")
      ) {
        throw new Error(`Unsafe overlay attribute ${attrName}`);
      }
      if (!OVERLAY_ATTRS.has(attrName)) {
        continue;
      }
      if (hasUnsafeAttributeValue(attrName, value)) {
        throw new Error(`Unsafe overlay attribute ${attrName}`);
      }
      attrs[attrName] = value;
    }
    const node = { tag, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (stack.length !== 1) {
    throw new Error("Invalid overlay SVG: unclosed element");
  }
  if (!sawElement) {
    return null;
  }

  const needsCounter =
    projection.deskew !== 0 || projection.mirrorX || projection.mirrorY;
  const walk = (node) => {
    for (const child of node.children) {
      if (child.text !== undefined) continue;
      if (child.tag === "text" && needsCounter) {
        const x = Number(child.attrs.x);
        const y = Number(child.attrs.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          const counter = textCounterMatrix(W, H, projection, { x, y });
          const existing = child.attrs.transform;
          child.attrs.transform = cssMatrix(counter) + (existing ? " " + existing : "");
        }
      }
      walk(child);
    }
  };
  walk(root);

  const serialize = (node) => {
    if (node.text !== undefined) return escapeXmlText(node.text);
    if (node.tag === "#root") {
      return node.children.map(serialize).join("");
    }
    let out = "<" + node.tag;
    for (const [name, value] of Object.entries(node.attrs)) {
      out += ` ${name}="${escapeXmlAttr(value)}"`;
    }
    if (node.children.length === 0) return out + "/>";
    out += ">";
    for (const child of node.children) out += serialize(child);
    return out + `</${node.tag}>`;
  };
  const markup = serialize(root);
  return { markup, scaleUnit };
}

function resolveOverlayCss(unit) {
  let css = OVERLAY_CSS_SOURCE;
  css = css.replace(
    /calc\(\s*var\(--po-u\)\s*\*\s*([0-9]+(?:\.[0-9]+)?)\s*\*\s*1px\s*\)/g,
    (_match, factor) => `${round6(Number(factor) * unit)}px`,
  );
  css = css.replace(/var\(--po-u\)/g, round6(unit));
  for (const [name, value] of Object.entries(OVERLAY_VARS)) {
    css = css.split(`var(${name})`).join(value);
  }
  css = css.replace(/--po-[A-Za-z0-9-]+\s*:\s*[^;{}]+;/g, "");
  if (/var\(|calc\(/.test(css)) {
    throw new Error("Overlay CSS could not be resolved");
  }
  return css + "\n" + OVERLAY_PRINT_CSS;
}

async function loadOverlayLayer(overlay, context) {
  if (overlay === undefined || overlay === null) return null;
  if (typeof overlay !== "string") {
    throw new Error("overlay must be an SVG fragment string");
  }
  if (overlay.trim().length === 0) return null;
  const { W, H, projection, matrix, outW, outH } = context;
  const sanitized = sanitizeOverlayFragment(overlay, W, H, projection);
  if (!sanitized) return null;
  const css = resolveOverlayCss(sanitized.scaleUnit);
  const transform = `matrix(${matrix.map(round6).join(" ")})`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="0 0 ${outW} ${outH}"><style>${css}</style><g transform="${transform}">${sanitized.markup}</g></svg>`;
  let rendered;
  try {
    const { Resvg } = await import("@resvg/resvg-js");
    const resvg = new Resvg(svg, {
      font: {
        loadSystemFonts: true,
        defaultFontFamily: "sans-serif",
      },
      background: "rgba(0,0,0,0)",
      logLevel: "off",
    });
    const external = resvg.imagesToResolve();
    if (Array.isArray(external) && external.length > 0) {
      throw new Error("Overlay references external images");
    }
    rendered = resvg.render();
  } catch (error) {
    throw new Error(`Could not render overlay SVG: ${errorMessage(error)}`);
  }
  if (rendered.width !== outW || rendered.height !== outH) {
    throw new Error("Overlay render produced unexpected dimensions");
  }
  const png = rendered.asPng();
  let image;
  try {
    image = await loadImage(png);
  } catch (error) {
    throw new Error(`Could not decode rendered overlay: ${errorMessage(error)}`);
  }
  return image;
}

// ---------------------------------------------------------------------------
// PDF page output

function buildPdfPage(canvas, sheet) {
  const width = canvas.width;
  const height = canvas.height;
  const context = get2dContext(canvas);
  const rgba = context.getImageData(0, 0, width, height).data;
  const rgb = new Uint8Array(width * height * 3);
  for (let source = 0, target = 0; source < rgba.length; source += 4) {
    rgb[target] = rgba[source];
    rgb[target + 1] = rgba[source + 1];
    rgb[target + 2] = rgba[source + 2];
    target += 3;
  }
  const compressed = deflateSync(Buffer.from(rgb.buffer, rgb.byteOffset, rgb.byteLength));
  const ppiRaw = Number(sheet.ppi);
  const ppi = Number.isFinite(ppiRaw) && ppiRaw > 0 ? Math.min(ppiRaw, 100000) : 150;
  const pageWidth = (width * 72) / ppi;
  const pageHeight = (height * 72) / ppi;
  const content = `q\n${round6(pageWidth)} 0 0 ${round6(pageHeight)} 0 0 cm\n/Im0 Do\nQ\n`;
  const contentBytes = Buffer.from(content, "latin1");

  const chunks = [];
  let length = 0;
  const push = (value) => {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, "latin1");
    chunks.push(buffer);
    length += buffer.length;
  };
  const offsets = [];
  push("%PDF-1.4\n");
  push(Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const addObject = (number, parts) => {
    offsets[number] = length;
    push(`${number} 0 obj\n`);
    for (const part of parts) push(part);
    push("\nendobj\n");
  };

  addObject(1, ["<< /Type /Catalog /Pages 2 0 R >>"]);
  addObject(2, ["<< /Type /Pages /Kids [3 0 R] /Count 1 >>"]);
  addObject(3, [
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${round6(pageWidth)} ${round6(pageHeight)}] /Resources << /ProcSet [/PDF /ImageC] /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`,
  ]);
  addObject(4, [
    `<< /Length ${contentBytes.length} >>\nstream\n`,
    contentBytes,
    "endstream",
  ]);
  addObject(5, [
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
    compressed,
    "\nendstream",
  ]);

  const xrefOffset = length;
  push(`xref\n0 6\n`);
  push("0000000000 65535 f \n");
  for (let number = 1; number <= 5; number += 1) {
    push(String(offsets[number]).padStart(10, "0") + " 00000 n \n");
  }
  push(
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// renderSheet({ sheet, src, overlay, revisionSrc, mode, format })

export async function renderSheet(options) {
  if (!options || typeof options !== "object") {
    throw new Error("renderSheet options are required");
  }
  const { sheet, src, overlay, revisionSrc } = options;
  const { W, H } = sheetDimensions(sheet);
  const mode = options.mode === undefined ? "base" : String(options.mode);
  if (mode !== "base" && mode !== "both" && mode !== "revision") {
    throw new Error(`Unsupported sheet render mode: ${mode}`);
  }
  const formatRaw = options.format === undefined ? "png" : String(options.format);
  const format = formatRaw.toLowerCase();
  if (format !== "png" && format !== "pdf") {
    throw new Error(`Unsupported sheet render format: ${formatRaw}`);
  }

  if (mode !== "base" && (typeof revisionSrc !== "string" || revisionSrc.length === 0)) {
    throw new Error(`Revision artwork is required for mode "${mode}"`);
  }

  const projection = normalizeProjection(sheet);
  const rotationRaw = Number(sheet.rotation);
  const rotation = Number.isFinite(rotationRaw) ? rotationRaw : 0;
  const viewM = viewMatrix(W, H, projection, rotation);
  const corners = [
    { x: 0, y: 0 },
    { x: W, y: 0 },
    { x: W, y: H },
    { x: 0, y: H },
  ].map((corner) => applyMatrix(viewM, corner));
  const minX = Math.min(...corners.map((corner) => corner.x));
  const minY = Math.min(...corners.map((corner) => corner.y));
  const maxX = Math.max(...corners.map((corner) => corner.x));
  const maxY = Math.max(...corners.map((corner) => corner.y));
  const boundsWidth = maxX - minX;
  const boundsHeight = maxY - minY;
  if (
    !Number.isFinite(boundsWidth) ||
    !Number.isFinite(boundsHeight) ||
    !(boundsWidth > 0) ||
    !(boundsHeight > 0)
  ) {
    throw new Error("Sheet projection has invalid bounds");
  }

  const baseImage =
    mode === "revision" ? null : await loadSheetImage(src, "Sheet artwork");
  const revisionImage =
    mode === "base" ? null : await loadSheetImage(revisionSrc, "Revision artwork");

  let natural = 0;
  if (baseImage) natural = Math.max(natural, imageDensity(baseImage, W, H));
  if (revisionImage) natural = Math.max(natural, imageDensity(revisionImage, W, H));
  if (!(natural > 0)) natural = 1;

  const longSide = Math.max(boundsWidth, boundsHeight);
  let scale = natural;
  if (scale * longSide > MAX_RENDER_SIDE) {
    scale = (MAX_RENDER_SIDE - 1e-5) / longSide;
  }
  let outW = ceilPixels(boundsWidth * scale);
  let outH = ceilPixels(boundsHeight * scale);
  let guard = 0;
  while (Math.max(outW, outH) > MAX_RENDER_SIDE && guard < 64) {
    scale *= (MAX_RENDER_SIDE - 1e-4) / Math.max(outW, outH);
    outW = ceilPixels(boundsWidth * scale);
    outH = ceilPixels(boundsHeight * scale);
    guard += 1;
  }
  if (Math.max(outW, outH) > MAX_RENDER_SIDE) {
    throw new Error("Sheet render exceeds the 3000px limit");
  }

  const toOutput = [scale, 0, 0, scale, -scale * minX, -scale * minY];
  const matrix = multiplyMatrix(toOutput, viewM);

  const output = createCanvas(outW, outH);
  const context = get2dContext(output);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, outW, outH);
  context.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in context) context.imageSmoothingQuality = "high";

  if (mode === "base") {
    const baseCanvas = rasterizeSheetImage(baseImage, W, H, scale);
    if (needsSheetFilter(projection)) {
      const baseContext = get2dContext(baseCanvas);
      const pixels = baseContext.getImageData(0, 0, baseCanvas.width, baseCanvas.height);
      applySheetFilter(pixels.data, projection);
      baseContext.putImageData(pixels, 0, 0);
    }
    drawProjectedLayer(context, baseCanvas, matrix, W, H);
    releaseCanvas(baseCanvas);
  } else if (mode === "revision") {
    const revisionCanvas = rasterizeAlignedRevision(revisionImage, W, H, scale, sheet);
    drawProjectedLayer(context, revisionCanvas, matrix, W, H);
    releaseCanvas(revisionCanvas);
  } else {
    const baseCanvas = rasterizeSheetImage(baseImage, W, H, scale);
    const revisionCanvas = rasterizeAlignedRevision(revisionImage, W, H, scale, sheet);
    const diffCanvas = rasterizeRevisionDiff(baseCanvas, revisionCanvas);
    if (needsSheetFilter(projection)) {
      const baseContext = get2dContext(baseCanvas);
      const pixels = baseContext.getImageData(0, 0, baseCanvas.width, baseCanvas.height);
      applySheetFilter(pixels.data, projection);
      baseContext.putImageData(pixels, 0, 0);
    }
    drawProjectedLayer(context, baseCanvas, matrix, W, H);
    drawProjectedLayer(context, diffCanvas, matrix, W, H);
    releaseCanvas(baseCanvas);
    releaseCanvas(revisionCanvas);
    releaseCanvas(diffCanvas);
  }

  const overlayImage = await loadOverlayLayer(overlay, {
    W,
    H,
    projection,
    matrix,
    outW,
    outH,
  });
  if (overlayImage) {
    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.drawImage(overlayImage, 0, 0, outW, outH);
    context.restore();
  }

  if (format === "pdf") {
    const pdf = buildPdfPage(output, sheet);
    releaseCanvas(output);
    return pdf;
  }
  const encoded = await output.encode("png");
  releaseCanvas(output);
  const buffer = Buffer.isBuffer(encoded)
    ? encoded
    : encoded instanceof Uint8Array
      ? Buffer.from(encoded)
      : null;
  if (!buffer || buffer.length === 0) {
    throw new Error("Sheet render did not produce a PNG image");
  }
  return buffer;
}

// Exposed for tests and diagnostics without changing the public contract.
export const __raster = Object.freeze({
  MAX_RENDER_SIDE,
  buildPdfPage,
  parseImageDataUrl,
  resolveOverlayCss,
  revisionAlignmentMatrix,
  sanitizeOverlayFragment,
});
