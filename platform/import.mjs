// Local host decoder for construction plan files.
//
// This module is intentionally product-agnostic. It decodes local files into
// raster pages with searchable text and word boxes, without uploading anything.
// Dependencies (pdfjs-dist, utif) are loaded lazily so this module can also be
// imported in Node for helper tests.

export const IMPORT_LIMITS = Object.freeze({
  maxFiles: 64,
  maxFileBytes: 100 * 1024 * 1024,
  maxTotalInputBytes: 256 * 1024 * 1024,
  maxPagesPerFile: 200,
  maxTotalPages: 500,
  maxDimension: 16384,
  maxPagePixels: 50_000_000,
  maxTotalPixels: 250_000_000,
  maxOutputChars: 192 * 1024 * 1024,
  // Per-page encoded-output limits, matching the desktop asset store:
  // a data URL is capped by string length, text and word JSON by UTF-8 bytes.
  maxPageDataUrlLength: 32 * 1024 * 1024,
  maxPageTextBytes: 8 * 1024 * 1024,
  maxPageWordsJsonBytes: 8 * 1024 * 1024,
  pdfTargetPpi: 150,
});

export class PlanImportError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "PlanImportError";
    this.code = code;
    if (options.fileName !== undefined) this.fileName = options.fileName;
    if ("cause" in options && options.cause !== undefined) this.cause = options.cause;
  }
}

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

function round2(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function round3(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1000) / 1000;
}

function ensureBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new TypeError("Expected binary data");
}

function asDataView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function asciiAt(bytes, offset, text) {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function readU24LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

// ---------------------------------------------------------------------------
// TIFF / EXIF metadata

function tiffTagSize(type) {
  switch (type) {
    case 1:
    case 2:
    case 6:
    case 7:
      return 1;
    case 3:
    case 8:
      return 2;
    case 4:
    case 9:
    case 11:
      return 4;
    case 5:
    case 10:
    case 12:
      return 8;
    default:
      return 0;
  }
}

function readTiffHeader(view, base, length) {
  if (length < 8) throw new Error("Truncated TIFF header");
  const b0 = view.getUint8(base);
  const b1 = view.getUint8(base + 1);
  let littleEndian;
  if (b0 === 0x49 && b1 === 0x49) littleEndian = true;
  else if (b0 === 0x4d && b1 === 0x4d) littleEndian = false;
  else throw new Error("Invalid TIFF byte order");
  const magic = view.getUint16(base + 2, littleEndian);
  if (magic === 43) {
    throw new PlanImportError("UNSUPPORTED_TYPE", "BigTIFF is not supported");
  }
  if (magic !== 42) throw new Error("Invalid TIFF magic");
  const firstIfdOffset = view.getUint32(base + 4, littleEndian);
  return { littleEndian, firstIfdOffset };
}

function readTiffIfd(view, base, length, ifdOffset, littleEndian) {
  if (ifdOffset < 8 || ifdOffset + 2 > length) throw new Error("Invalid TIFF IFD offset");
  const ifdViewOffset = base + ifdOffset;
  const count = view.getUint16(ifdViewOffset, littleEndian);
  const entriesBytes = count * 12;
  if (ifdOffset + 2 + entriesBytes + 4 > length) throw new Error("Truncated TIFF IFD");
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    const entryOffset = ifdViewOffset + 2 + i * 12;
    const tag = view.getUint16(entryOffset, littleEndian);
    const type = view.getUint16(entryOffset + 2, littleEndian);
    const valueCount = view.getUint32(entryOffset + 4, littleEndian);
    entries.set(tag, { entryOffset, type, count: valueCount });
  }
  const nextIfdOffset = view.getUint32(
    ifdViewOffset + 2 + entriesBytes,
    littleEndian,
  );
  return { entries, nextIfdOffset };
}

function readTiffNumber(view, base, length, littleEndian, entry) {
  const size = tiffTagSize(entry.type);
  if (!size || entry.count < 1) return null;
  const total = size * entry.count;
  let valueOffset;
  if (total <= 4) {
    valueOffset = entry.entryOffset + 8;
  } else {
    const relativeOffset = view.getUint32(entry.entryOffset + 8, littleEndian);
    if (relativeOffset + size > length) throw new Error("Truncated TIFF tag value");
    valueOffset = base + relativeOffset;
  }
  switch (entry.type) {
    case 1:
      return view.getUint8(valueOffset);
    case 3:
      return view.getUint16(valueOffset, littleEndian);
    case 4:
      return view.getUint32(valueOffset, littleEndian);
    case 8:
      return view.getInt16(valueOffset, littleEndian);
    case 9:
      return view.getInt32(valueOffset, littleEndian);
    default:
      return null;
  }
}

function readTiffRational(view, base, length, littleEndian, entry) {
  if (!entry || entry.type !== 5 || entry.count < 1) return null;
  const relativeOffset = view.getUint32(entry.entryOffset + 8, littleEndian);
  if (relativeOffset + 8 > length) throw new Error("Truncated TIFF rational");
  const offset = base + relativeOffset;
  const numerator = view.getUint32(offset, littleEndian);
  const denominator = view.getUint32(offset + 4, littleEndian);
  if (denominator === 0) return null;
  const value = numerator / denominator;
  return Number.isFinite(value) ? value : null;
}

function ppiFromTiffIfd(view, base, length, littleEndian, ifd) {
  const unitEntry = ifd.entries.get(296);
  let unit = 2;
  if (unitEntry) {
    const parsedUnit = readTiffNumber(view, base, length, littleEndian, unitEntry);
    if (parsedUnit === 1 || parsedUnit === 2 || parsedUnit === 3) unit = parsedUnit;
  }
  if (unit === 1) return 0;
  let resolution = 0;
  const xEntry = ifd.entries.get(282);
  const yEntry = ifd.entries.get(283);
  if (xEntry) resolution = readTiffRational(view, base, length, littleEndian, xEntry) || 0;
  if (!(resolution > 0) && yEntry) {
    resolution = readTiffRational(view, base, length, littleEndian, yEntry) || 0;
  }
  if (!(resolution > 0)) return 0;
  const ppi = unit === 3 ? resolution * 2.54 : resolution;
  if (!Number.isFinite(ppi) || ppi <= 0 || ppi > 1_000_000) return 0;
  return round2(ppi);
}

function readTiffInfo(bytes) {
  const data = ensureBytes(bytes);
  const view = asDataView(data);
  const length = data.length;
  const { littleEndian, firstIfdOffset } = readTiffHeader(view, 0, length);
  if (!firstIfdOffset) throw new Error("TIFF has no pages");
  const pages = [];
  const visited = new Set();
  let ifdOffset = firstIfdOffset;
  while (ifdOffset) {
    if (visited.has(ifdOffset)) throw new Error("TIFF IFD loop");
    visited.add(ifdOffset);
    if (pages.length >= IMPORT_LIMITS.maxPagesPerFile) {
      throw new PlanImportError(
        "TOO_MANY_PAGES",
        `TIFF has more than ${IMPORT_LIMITS.maxPagesPerFile} pages`,
      );
    }
    const ifd = readTiffIfd(view, 0, length, ifdOffset, littleEndian);
    const widthEntry = ifd.entries.get(256);
    const heightEntry = ifd.entries.get(257);
    const width = widthEntry
      ? readTiffNumber(view, 0, length, littleEndian, widthEntry)
      : null;
    const height = heightEntry
      ? readTiffNumber(view, 0, length, littleEndian, heightEntry)
      : null;
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0
    ) {
      throw new Error("TIFF page is missing dimensions");
    }
    pages.push({
      width,
      height,
      ppi: ppiFromTiffIfd(view, 0, length, littleEndian, ifd),
    });
    ifdOffset = ifd.nextIfdOffset;
  }
  return pages;
}

function readExifPpi(bytes, base, length) {
  const view = asDataView(bytes);
  const { littleEndian, firstIfdOffset } = readTiffHeader(view, base, length);
  if (!firstIfdOffset) return 0;
  const ifd = readTiffIfd(view, base, length, firstIfdOffset, littleEndian);
  return ppiFromTiffIfd(view, base, length, littleEndian, ifd);
}

// ---------------------------------------------------------------------------
// Raster header parsers

function parsePngInfo(bytes) {
  if (bytes.length < 8) throw new Error("Truncated PNG header");
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) throw new Error("Invalid PNG signature");
  }
  const view = asDataView(bytes);
  let offset = 8;
  let width = 0;
  let height = 0;
  let ppi = 0;
  let sawIhdr = false;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    if (length > bytes.length - (offset + 12)) throw new Error("Truncated PNG chunk");
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    const dataStart = offset + 8;
    if (type === "IHDR") {
      if (length < 13) throw new Error("Invalid PNG IHDR");
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      sawIhdr = true;
    } else if (type === "pHYs" && length >= 9 && !ppi) {
      const xPpm = view.getUint32(dataStart, false);
      const yPpm = view.getUint32(dataStart + 4, false);
      const unit = bytes[dataStart + 8];
      const ppm = xPpm || yPpm;
      if (unit === 1 && ppm > 0) ppi = round2(ppm * 0.0254);
    } else if (type === "IEND") {
      break;
    }
    offset = dataStart + length + 4;
  }
  if (!sawIhdr || !(width > 0) || !(height > 0)) {
    throw new Error("PNG is missing dimensions");
  }
  return { kind: "png", mime: "image/png", width, height, ppi: ppi || 0 };
}

function isJpegSofMarker(marker) {
  return (
    marker === 0xc0 ||
    marker === 0xc1 ||
    marker === 0xc2 ||
    marker === 0xc3 ||
    marker === 0xc5 ||
    marker === 0xc6 ||
    marker === 0xc7 ||
    marker === 0xc9 ||
    marker === 0xca ||
    marker === 0xcb ||
    marker === 0xcd ||
    marker === 0xce ||
    marker === 0xcf
  );
}

function parseJpegInfo(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error("Invalid JPEG signature");
  }
  const view = asDataView(bytes);
  let offset = 2;
  let width = 0;
  let height = 0;
  let ppi = 0;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) throw new Error("Invalid JPEG marker");
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0xd9) break;
    if (marker === 0xd8) continue;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) throw new Error("Truncated JPEG segment");
    const length = view.getUint16(offset, false);
    if (length < 2 || offset + length > bytes.length) {
      throw new Error("Truncated JPEG segment");
    }
    const dataStart = offset + 2;
    if (
      marker === 0xe0 &&
      length >= 16 &&
      asciiAt(bytes, dataStart, "JFIF\0")
    ) {
      const units = bytes[dataStart + 7];
      const xDensity = view.getUint16(dataStart + 8, false);
      const yDensity = view.getUint16(dataStart + 10, false);
      const density = xDensity || yDensity;
      if (density > 0) {
        if (units === 1) ppi = round2(density);
        else if (units === 2) ppi = round2(density * 2.54);
      }
    } else if (
      marker === 0xe1 &&
      length >= 10 &&
      asciiAt(bytes, dataStart, "Exif\0\0") &&
      !ppi
    ) {
      try {
        const exifPpi = readExifPpi(bytes, dataStart + 6, length - 8);
        if (exifPpi > 0) ppi = exifPpi;
      } catch {
        // EXIF metadata is optional; ignore malformed EXIF blocks.
      }
    } else if (isJpegSofMarker(marker)) {
      if (length < 8) throw new Error("Invalid JPEG frame header");
      height = view.getUint16(dataStart + 1, false);
      width = view.getUint16(dataStart + 3, false);
      break;
    } else if (marker === 0xda) {
      break;
    }
    offset += length;
  }
  if (!(width > 0) || !(height > 0)) throw new Error("JPEG is missing dimensions");
  return { kind: "jpeg", mime: "image/jpeg", width, height, ppi: ppi || 0 };
}

function parseWebpInfo(bytes) {
  if (bytes.length < 20 || !asciiAt(bytes, 0, "RIFF") || !asciiAt(bytes, 8, "WEBP")) {
    throw new Error("Invalid WebP header");
  }
  const view = asDataView(bytes);
  let offset = 12;
  let width = 0;
  let height = 0;
  let ppi = 0;
  while (offset + 8 <= bytes.length) {
    const fourcc = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
    const size = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (size > bytes.length - dataStart) throw new Error("Truncated WebP chunk");
    if (fourcc === "VP8X" && size >= 10) {
      width = readU24LE(bytes, dataStart + 4) + 1;
      height = readU24LE(bytes, dataStart + 7) + 1;
    } else if (fourcc === "VP8 " && size >= 10 && !width) {
      if (
        bytes[dataStart + 3] !== 0x9d ||
        bytes[dataStart + 4] !== 0x01 ||
        bytes[dataStart + 5] !== 0x2a
      ) {
        throw new Error("Invalid WebP VP8 frame");
      }
      width = view.getUint16(dataStart + 6, true) & 0x3fff;
      height = view.getUint16(dataStart + 8, true) & 0x3fff;
    } else if (fourcc === "VP8L" && size >= 5 && !width) {
      if (bytes[dataStart] !== 0x2f) throw new Error("Invalid WebP VP8L frame");
      const bits = view.getUint32(dataStart + 1, true);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    } else if (fourcc === "EXIF" && size > 0 && !ppi) {
      try {
        const prefix = asciiAt(bytes, dataStart, "Exif\0\0") ? 6 : 0;
        if (size > prefix) {
          const exifPpi = readExifPpi(bytes, dataStart + prefix, size - prefix);
          if (exifPpi > 0) ppi = exifPpi;
        }
      } catch {
        // EXIF metadata is optional.
      }
    }
    offset = dataStart + size + (size & 1);
  }
  if (!(width > 0) || !(height > 0)) throw new Error("WebP is missing dimensions");
  return { kind: "webp", mime: "image/webp", width, height, ppi: ppi || 0 };
}

function parseBmpInfo(bytes) {
  if (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
    throw new Error("Invalid BMP header");
  }
  const view = asDataView(bytes);
  const dibSize = view.getUint32(14, true);
  let width;
  let height;
  let ppi = 0;
  if (dibSize === 12) {
    if (bytes.length < 26) throw new Error("Truncated BMP header");
    width = view.getUint16(18, true);
    height = view.getUint16(20, true);
  } else if (dibSize >= 40) {
    if (bytes.length < 46) throw new Error("Truncated BMP header");
    width = view.getInt32(18, true);
    height = Math.abs(view.getInt32(22, true));
    const xPpm = view.getInt32(38, true);
    const yPpm = view.getInt32(42, true);
    const ppm = xPpm > 0 ? xPpm : yPpm;
    if (ppm > 0) ppi = round2(ppm * 0.0254);
  } else {
    throw new Error("Unsupported BMP header");
  }
  if (!(width > 0) || !(height > 0)) throw new Error("BMP has invalid dimensions");
  return { kind: "bmp", mime: "image/bmp", width, height, ppi: ppi || 0 };
}

function detectFileKind(bytes, name = "") {
  const data = ensureBytes(bytes);
  if (asciiAt(data, 0, "%PDF-")) return "pdf";
  if (
    (data.length >= 4 &&
      data[0] === 0x49 &&
      data[1] === 0x49 &&
      (data[2] === 0x2a || data[2] === 0x2b) &&
      data[3] === 0x00) ||
    (data.length >= 4 &&
      data[0] === 0x4d &&
      data[1] === 0x4d &&
      data[2] === 0x00 &&
      (data[3] === 0x2a || data[3] === 0x2b))
  ) {
    return "tiff";
  }
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "jpeg";
  }
  if (data.length >= 12 && asciiAt(data, 0, "RIFF") && asciiAt(data, 8, "WEBP")) {
    return "webp";
  }
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) return "bmp";
  const lower = String(name).toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".tif") || lower.endsWith(".tiff")) return "tiff";
  if (lower.endsWith(".png")) return "png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".jpe")) {
    return "jpeg";
  }
  if (lower.endsWith(".webp")) return "webp";
  if (lower.endsWith(".bmp") || lower.endsWith(".dib")) return "bmp";
  return null;
}

function readRasterInfo(bytes, kind) {
  const data = ensureBytes(bytes);
  const resolved = kind || detectFileKind(data);
  switch (resolved) {
    case "png":
      return parsePngInfo(data);
    case "jpeg":
      return parseJpegInfo(data);
    case "webp":
      return parseWebpInfo(data);
    case "bmp":
      return parseBmpInfo(data);
    default:
      throw new Error("Unsupported raster type");
  }
}

// ---------------------------------------------------------------------------
// PDF text geometry and render sizing

function multiplyTransform(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function buildPageContent(items, viewportTransform, pageWidth, pageHeight) {
  const words = [];
  let text = "";
  let previous = null;
  const vt =
    Array.isArray(viewportTransform) && viewportTransform.length === 6
      ? viewportTransform
      : [1, 0, 0, 1, 0, 0];
  const viewportScale = Math.hypot(vt[0], vt[1]) || 1;
  const list = Array.isArray(items) ? items : [];
  const limitX = Number.isFinite(pageWidth) && pageWidth > 0 ? pageWidth : Infinity;
  const limitY = Number.isFinite(pageHeight) && pageHeight > 0 ? pageHeight : Infinity;

  for (const item of list) {
    if (!item || typeof item.str !== "string") continue;
    const raw = item.str;
    const transform =
      Array.isArray(item.transform) &&
      item.transform.length === 6 &&
      item.transform.every((value) => Number.isFinite(value))
        ? item.transform
        : null;
    if (!transform) {
      if (raw) text += raw;
      if (item.hasEOL) text += "\n";
      previous = null;
      continue;
    }

    const tx = multiplyTransform(vt, transform);
    const p0x = tx[4];
    const p0y = tx[5];
    const ux = tx[2];
    const uy = tx[3];
    let upLength = Math.hypot(ux, uy);
    const baselineLength = Math.hypot(tx[0], tx[1]);
    const dirX = baselineLength > 0 ? tx[0] / baselineLength : 1;
    const dirY = baselineLength > 0 ? tx[1] / baselineLength : 0;
    const itemWidth =
      Number.isFinite(item.width) && item.width > 0 ? item.width : 0;
    let advance = itemWidth * viewportScale;
    if (!(advance > 0) && raw.trim().length > 0) {
      advance = Math.max(upLength, 1) * 0.5 * raw.length;
    }
    let upX = ux;
    let upY = uy;
    if (!(upLength > 0)) {
      const fallbackHeight =
        (Number.isFinite(item.height) && item.height > 0 ? item.height : 10) *
        viewportScale;
      upX = dirY * fallbackHeight;
      upY = -dirX * fallbackHeight;
      upLength = fallbackHeight;
    }

    if (raw.length > 0 && advance > 0) {
      const tokenPattern = /\S+/gu;
      let match;
      while ((match = tokenPattern.exec(raw)) !== null) {
        const f0 = match.index / raw.length;
        const f1 = (match.index + match[0].length) / raw.length;
        const sx = p0x + dirX * advance * f0;
        const sy = p0y + dirY * advance * f0;
        const ex = p0x + dirX * advance * f1;
        const ey = p0y + dirY * advance * f1;
        const xs = [sx, ex, ex + upX, sx + upX];
        const ys = [sy, ey, ey + upY, sy + upY];
        let minX = Math.min(...xs);
        let maxX = Math.max(...xs);
        let minY = Math.min(...ys);
        let maxY = Math.max(...ys);
        minX = Math.max(0, Math.min(limitX, minX));
        maxX = Math.max(0, Math.min(limitX, maxX));
        minY = Math.max(0, Math.min(limitY, minY));
        maxY = Math.max(0, Math.min(limitY, maxY));
        const width = maxX - minX;
        const height = maxY - minY;
        if (width > 0.01 && height > 0.01) {
          words.push({
            text: match[0],
            x: round3(minX),
            y: round3(minY),
            w: round3(width),
            h: round3(height),
          });
        }
      }
    }

    const itemEndX = p0x + dirX * advance;
    const itemEndY = p0y + dirY * advance;
    if (raw.length > 0) {
      if (previous && !previous.hasEOL) {
        const dx = p0x - previous.endX;
        const dy = p0y - previous.endY;
        const along = dx * previous.dirX + dy * previous.dirY;
        const across = Math.abs(dx * previous.dirY - dy * previous.dirX);
        const unit = Math.max(previous.height, upLength, 1);
        const lastChar = text[text.length - 1];
        const firstChar = raw[0];
        const endsOpen = lastChar !== undefined && !/\s/.test(lastChar);
        const startsOpen = firstChar !== undefined && !/\s/.test(firstChar);
        if (across > unit * 0.5) {
          if (text.length && !text.endsWith("\n")) text += "\n";
        } else if (along > unit * 0.15 && endsOpen && startsOpen) {
          text += " ";
        }
      }
      text += raw;
    }
    if (item.hasEOL) text += "\n";
    previous = {
      endX: itemEndX,
      endY: itemEndY,
      dirX,
      dirY,
      height: upLength,
      hasEOL: !!item.hasEOL,
    };
  }

  return {
    text: text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(),
    words,
  };
}

function planPdfRender(baseWidth, baseHeight, limits = IMPORT_LIMITS) {
  if (
    !Number.isFinite(baseWidth) ||
    !Number.isFinite(baseHeight) ||
    !(baseWidth > 0) ||
    !(baseHeight > 0)
  ) {
    throw new Error("Page has invalid dimensions");
  }
  const targetScale = limits.pdfTargetPpi / 72;
  const maxDimensionScale = Math.min(
    limits.maxDimension / baseWidth,
    limits.maxDimension / baseHeight,
  );
  const maxPixelsScale = Math.sqrt(
    limits.maxPagePixels / (baseWidth * baseHeight),
  );
  let scale = Math.min(targetScale, maxDimensionScale, maxPixelsScale);
  if (!(scale > 0) || !Number.isFinite(scale)) {
    throw new Error("Page cannot be scaled to an image");
  }
  const ceilPixels = (value) => Math.max(1, Math.ceil(value - 1e-6));
  let width = ceilPixels(baseWidth * scale);
  let height = ceilPixels(baseHeight * scale);
  let guard = 0;
  while (
    (width > limits.maxDimension ||
      height > limits.maxDimension ||
      width * height > limits.maxPagePixels) &&
    guard < 64
  ) {
    const dimensionFactor = Math.min(
      limits.maxDimension / width,
      limits.maxDimension / height,
      1,
    );
    const pixelFactor = Math.sqrt(
      limits.maxPagePixels / (width * height),
    );
    const factor = Math.min(dimensionFactor, pixelFactor, 0.999);
    scale *= factor;
    width = ceilPixels(baseWidth * scale);
    height = ceilPixels(baseHeight * scale);
    guard += 1;
  }
  if (
    width > limits.maxDimension ||
    height > limits.maxDimension ||
    width * height > limits.maxPagePixels
  ) {
    throw new Error("Page exceeds raster limits");
  }
  const ppi = round2(
    ((width / baseWidth) * 72 + (height / baseHeight) * 72) / 2,
  );
  return { scale, width, height, ppi };
}

// ---------------------------------------------------------------------------
// Browser/host decoding helpers

function createCanvas(width, height) {
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  if (typeof OffscreenCanvas === "function") {
    return new OffscreenCanvas(width, height);
  }
  throw new PlanImportError(
    "DECODE_FAILED",
    "No canvas implementation is available in this host",
  );
}

function get2dContext(canvas) {
  const context =
    canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
  if (!context) {
    throw new PlanImportError(
      "DECODE_FAILED",
      "Could not create a 2D canvas context",
    );
  }
  return context;
}

function releaseCanvas(canvas) {
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    // ignore release failure; the canvas will be garbage collected
  }
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function blobToDataUrl(blob) {
  if (typeof FileReader === "function") {
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () =>
        reject(reader.error || new Error("Could not read encoded image"));
      reader.readAsDataURL(blob);
    });
  }
  if (typeof blob.arrayBuffer === "function") {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    return `data:${blob.type || "application/octet-stream"};base64,${bytesToBase64(bytes)}`;
  }
  throw new Error("No blob reader is available in this host");
}

async function canvasToPngDataUrl(canvas) {
  if (typeof canvas.toDataURL === "function") {
    const url = canvas.toDataURL("image/png");
    if (typeof url !== "string" || !url.startsWith("data:image/png")) {
      throw new Error("Canvas did not produce a PNG data URL");
    }
    return url;
  }
  if (typeof canvas.convertToBlob === "function") {
    const blob = await canvas.convertToBlob({ type: "image/png" });
    const url = await blobToDataUrl(blob);
    if (!url.startsWith("data:image/png")) {
      throw new Error("Canvas did not produce a PNG blob");
    }
    return url;
  }
  throw new Error("Canvas cannot be encoded in this host");
}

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

function utf8ByteLength(value) {
  return new TextEncoder().encode(value).byteLength;
}

function assertPageOutputWithinLimits(page, limits, label) {
  const { src, text, words } = page || {};
  if (src !== undefined) {
    const size = typeof src === "string" ? src.length : "unknown";
    if (typeof src !== "string" || src.length > limits.maxPageDataUrlLength) {
      throw new PlanImportError(
        "OUTPUT_TOO_LARGE",
        `${label} encoded image is ${size} characters; the per-page limit is ${limits.maxPageDataUrlLength} characters. Reduce the page size or split the file and try again.`,
      );
    }
  }
  if (text !== undefined) {
    const bytes = typeof text === "string" ? utf8ByteLength(text) : "unknown";
    if (typeof text !== "string" || bytes > limits.maxPageTextBytes) {
      throw new PlanImportError(
        "OUTPUT_TOO_LARGE",
        `${label} searchable text is ${bytes} UTF-8 bytes; the per-page limit is ${limits.maxPageTextBytes} bytes. Split the file into smaller imports and try again.`,
      );
    }
  }
  if (words !== undefined) {
    const wordsJson = JSON.stringify(words);
    const bytes =
      typeof wordsJson === "string" ? utf8ByteLength(wordsJson) : "unknown";
    if (typeof wordsJson !== "string" || bytes > limits.maxPageWordsJsonBytes) {
      throw new PlanImportError(
        "OUTPUT_TOO_LARGE",
        `${label} searchable word JSON is ${bytes} UTF-8 bytes; the per-page limit is ${limits.maxPageWordsJsonBytes} bytes. Split the file into smaller imports and try again.`,
      );
    }
  }
}

function accountOutput(src, state, limits, name) {
  state.totalOutputChars += src.length;
  if (state.totalOutputChars > limits.maxOutputChars) {
    throw new PlanImportError(
      "OUTPUT_TOO_LARGE",
      `Encoded pages exceeded the aggregate limit of ${limits.maxOutputChars} characters while decoding "${name}"`,
      { fileName: name },
    );
  }
}

let pdfjsPromise = null;

async function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist")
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
        throw new PlanImportError("DEPENDENCY_MISSING", "utif could not be loaded", {
          cause: error,
        });
      });
  }
  return utifPromise;
}

function resolvePdfWorkerSrc() {
  let base = "";
  try {
    base = import.meta.url;
  } catch {
    base = "";
  }
  if (
    !base &&
    typeof document !== "undefined" &&
    document.currentScript &&
    document.currentScript.src
  ) {
    base = document.currentScript.src;
  }
  if (!base && typeof document !== "undefined" && document.baseURI) {
    base = document.baseURI;
  }
  if (!base && typeof location !== "undefined" && location.href) {
    base = location.href;
  }
  if (!base) base = "http://localhost/";
  return new URL("./pdf.worker.min.mjs", base).href;
}

function configurePdfWorker(pdfjs) {
  const options = pdfjs.GlobalWorkerOptions;
  if (options && !options.workerPort) {
    options.workerSrc = resolvePdfWorkerSrc();
  }
}

async function readFileBytes(file, name, state, limits, signal) {
  throwIfAborted(signal);
  let buffer;
  if (typeof file.arrayBuffer === "function") {
    try {
      buffer = await file.arrayBuffer();
    } catch (error) {
      if (signal && signal.aborted) throw abortReason(signal);
      throw new PlanImportError(
        "DECODE_FAILED",
        `Could not read "${name}"`,
        { cause: error, fileName: name },
      );
    }
  } else if (typeof FileReader !== "undefined") {
    buffer = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () =>
        reject(reader.error || new Error("FileReader failed"));
      reader.readAsArrayBuffer(file);
    }).catch((error) => {
      if (signal && signal.aborted) throw abortReason(signal);
      throw new PlanImportError(
        "DECODE_FAILED",
        `Could not read "${name}"`,
        { cause: error, fileName: name },
      );
    });
  } else {
    throw new PlanImportError(
      "INVALID_INPUT",
      `"${name}" is not a readable file`,
      { fileName: name },
    );
  }
  if (signal && signal.aborted) throw abortReason(signal);
  const bytes = ensureBytes(buffer);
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

async function decodePdfFile(name, bytes, state, signal, onProgress, limits) {
  const pdfjs = await loadPdfjs();
  configurePdfWorker(pdfjs);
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
      await task.destroy();
    } catch {
      // ignore destroy failure
    }
  }
}

async function runPdfTask(task, name, state, signal, onProgress, limits) {
  let locked = false;
  let loadingSettled = false;
  let rejectLoading;
  const loadingGate = new Promise((resolve, reject) => {
    rejectLoading = reject;
  });
  const failLoading = (error) => {
    if (!loadingSettled) {
      loadingSettled = true;
      rejectLoading(error);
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
    try {
      task.destroy();
    } catch {
      // ignore; loading promise is already rejected by failLoading
    }
  };
  const removeLoadingAbort = listenAbort(signal, () => {
    failLoading(abortReason(signal));
    try {
      task.destroy();
    } catch {
      // ignore
    }
  });

  let document;
  try {
    try {
      document = await Promise.race([task.promise, loadingGate]);
      loadingSettled = true;
    } catch (error) {
      loadingSettled = true;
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
  } finally {
    removeLoadingAbort();
  }

  if (signal && signal.aborted) throw abortReason(signal);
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
      emitProgress(
        onProgress,
        `Rendering ${name} page ${pageNumber}/${pageCount}`,
      );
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
        const renderPlan = planPdfRender(
          baseViewport.width,
          baseViewport.height,
          limits,
        );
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
          textContent && Array.isArray(textContent.items)
            ? textContent.items
            : [],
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
          src,
          text,
          words,
          ppi: renderPlan.ppi,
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

async function loadHtmlImage(objectUrl, signal) {
  return await new Promise((resolve, reject) => {
    const image = new Image();
    let settled = false;
    const cleanup = () => {
      removeAbort();
      image.onload = null;
      image.onerror = null;
      image.onabort = null;
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const removeAbort = listenAbort(signal, () => {
      finish(reject, abortReason(signal));
      try {
        image.src = "";
      } catch {
        // ignore
      }
    });
    image.onload = () => finish(resolve, image);
    image.onerror = () => finish(reject, new Error("Image decode failed"));
    image.onabort = () => finish(reject, new Error("Image decode aborted"));
    if (signal && signal.aborted) {
      finish(reject, abortReason(signal));
      return;
    }
    image.src = objectUrl;
  });
}

async function decodeRasterFile(
  name,
  bytes,
  info,
  state,
  signal,
  onProgress,
  limits,
) {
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
  let objectUrl = null;
  let canvas = null;
  try {
    const blob = new Blob([bytes], { type: info.mime });
    const canUseImageElement =
      typeof Image === "function" &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function";
    if (typeof createImageBitmap === "function") {
      let bitmapError = null;
      try {
        source = await createImageBitmap(blob, { imageOrientation: "from-image" });
      } catch (error) {
        if (signal && signal.aborted) throw abortReason(signal);
        bitmapError = error;
        if (error && error.name === "TypeError") {
          try {
            source = await createImageBitmap(blob);
            bitmapError = null;
          } catch (retryError) {
            if (signal && signal.aborted) throw abortReason(signal);
            bitmapError = retryError;
          }
        }
      }
      if (!source && canUseImageElement) {
        objectUrl = URL.createObjectURL(blob);
        source = await loadHtmlImage(objectUrl, signal);
      } else if (!source) {
        throw bitmapError || new Error("Image decode failed");
      }
    } else if (canUseImageElement) {
      objectUrl = URL.createObjectURL(blob);
      source = await loadHtmlImage(objectUrl, signal);
    } else {
      throw new PlanImportError(
        "DECODE_FAILED",
        "No image decoder is available in this host",
      );
    }
    if (signal && signal.aborted) throw abortReason(signal);
    if (!source || !(source.width > 0) || !(source.height > 0)) {
      throw new Error("Image has invalid dimensions");
    }
    const width = source.width;
    const height = source.height;
    if (width !== info.width || height !== info.height) {
      checkPageBudget(width, height, state, limits, name);
    }
    canvas = createCanvas(width, height);
    const context = get2dContext(canvas);
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.drawImage(source, 0, 0, width, height);
    if (typeof source.close === "function") source.close();
    source = null;
    const src = await canvasToPngDataUrl(canvas);
    releaseCanvas(canvas);
    canvas = null;
    assertPageOutputWithinLimits({ src }, limits, name);
    accountOutput(src, state, limits, name);
    state.totalPixels += width * height;
    state.totalPages += 1;
    return {
      name,
      width,
      height,
      src,
      text: "",
      words: [],
      ppi: info.ppi || 0,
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
    if (source && typeof source.close === "function") {
      try {
        source.close();
      } catch {
        // ignore
      }
    }
    if (
      objectUrl &&
      typeof URL !== "undefined" &&
      typeof URL.revokeObjectURL === "function"
    ) {
      URL.revokeObjectURL(objectUrl);
    }
    if (canvas) releaseCanvas(canvas);
  }
}

async function decodeTiffFile(
  name,
  bytes,
  pagesMeta,
  state,
  signal,
  onProgress,
  limits,
) {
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
    emitProgress(
      onProgress,
      `Rendering ${name} page ${index + 1}/${pageCount}`,
    );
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
      const pixels = new Uint8ClampedArray(
        rgba.buffer,
        rgba.byteOffset,
        width * height * 4,
      );
      canvas = createCanvas(width, height);
      const context = get2dContext(canvas);
      context.putImageData(new ImageData(pixels, width, height), 0, 0);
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
        src,
        text: "",
        words: [],
        ppi: meta.ppi || 0,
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

function normalizeFiles(files) {
  if (files === null || files === undefined) return [];
  if (typeof files[Symbol.iterator] === "function") return Array.from(files);
  if (typeof files.length === "number") return Array.from(files);
  throw new PlanImportError("INVALID_INPUT", "files must be an iterable of files");
}

function preflightFiles(list, limits) {
  if (list.length > limits.maxFiles) {
    throw new PlanImportError(
      "TOO_MANY_FILES",
      `Too many files: ${list.length}; the limit is ${limits.maxFiles}`,
    );
  }
  let declaredTotal = 0;
  for (const file of list) {
    if (!file || typeof file !== "object") {
      throw new PlanImportError("INVALID_INPUT", "Each entry must be a File or Blob");
    }
    if (typeof file.size === "number") {
      if (!Number.isFinite(file.size) || file.size < 0) {
        throw new PlanImportError(
          "INVALID_INPUT",
          `"${file.name || "file"}" has an invalid size`,
        );
      }
      if (file.size > limits.maxFileBytes) {
        throw new PlanImportError(
          "FILE_TOO_LARGE",
          `"${file.name || "file"}" is larger than ${limits.maxFileBytes} bytes`,
          { fileName: typeof file.name === "string" ? file.name : undefined },
        );
      }
      declaredTotal += file.size;
      if (declaredTotal > limits.maxTotalInputBytes) {
        throw new PlanImportError(
          "TOTAL_INPUT_TOO_LARGE",
          `Input files exceed the aggregate limit of ${limits.maxTotalInputBytes} bytes`,
        );
      }
    }
    if (
      typeof file.arrayBuffer !== "function" &&
      typeof FileReader === "undefined"
    ) {
      throw new PlanImportError(
        "INVALID_INPUT",
        `"${file.name || "file"}" is not a readable file`,
      );
    }
  }
}

export async function decodePlans(files, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const onProgress = opts.onProgress;
  const signal = opts.signal && typeof opts.signal === "object" ? opts.signal : null;
  const limits = IMPORT_LIMITS;
  throwIfAborted(signal);
  const list = normalizeFiles(files);
  preflightFiles(list, limits);

  const state = {
    inputBytes: 0,
    totalPages: 0,
    totalPixels: 0,
    totalOutputChars: 0,
  };
  const results = [];

  for (let index = 0; index < list.length; index += 1) {
    throwIfAborted(signal);
    const file = list[index];
    const name =
      typeof file.name === "string" && file.name.length > 0
        ? file.name
        : "untitled";
    emitProgress(onProgress, `Reading ${name}`);
    try {
      const bytes = await readFileBytes(file, name, state, limits, signal);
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
        pages = await decodePdfFile(
          name,
          bytes,
          state,
          signal,
          onProgress,
          limits,
        );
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

export const __internal = Object.freeze({
  multiplyTransform,
  buildPageContent,
  utf8ByteLength,
  assertPageOutputWithinLimits,
  accountOutput,
  planPdfRender,
  readRasterInfo,
  readTiffInfo,
  detectFileKind,
  round2,
  round3,
});
