// Bounded native helpers for PDF text search, repeated-symbol matching and
// title-block suggestions. Runs in Bun with @napi-rs/canvas and the existing
// plan WebAssembly through the object-to-object render entry point.
//
// Contract:
//   search({ store, run }, req) -> Promise<result>
//   req.op: "find" | "symbols" | "suggest-sheet" | "trace-rooms" | "detail-links"
//   req.id: project id; req.rev: expected project revision (stale rejected)
//   req.sheet: numeric sheet id (0 = all sheets for "find")
//   req.argument: search text for "find"
//   req.action.points: [start, end] template corners in page coordinates
//
// "find" and "symbols" return { hits, status } where each hit is
// { sheet, name, points } in original page coordinates. Text hits use the four
// corners of the matched word bounding box (top-left, top-right, bottom-right,
// bottom-left); sheet name/text fallback hits have no points. A symbol hit has
// one centre point. Symbol matches are candidates only and never saved.
// "suggest-sheet" returns { suggestion: { name, scale, label, links }, status }.

import { createCanvas, loadImage } from "@napi-rs/canvas";

const MAX_QUERY_CHARS = 512;
const MAX_QUERY_BYTES = 4096;
const MAX_RESULTS = 500;
const MAX_SEARCH_SHEETS = 2000;
const MAX_WORDS_PER_SHEET = 100000;
const MAX_TOTAL_WORDS = 500000;
const MAX_SEARCH_TEXT_BYTES = 2000000;
const MAX_SYMBOL_SIDE = 1800;
const MAX_IMAGE_SIDE = 16384;
const MAX_IMAGE_PIXELS = 50000000;
const MAX_ASSET_DATA_URL_LENGTH = 32 * 1024 * 1024;
const MAX_ASSET_BYTES = 24 * 1024 * 1024;
const MAX_SUGGEST_TEXT_BYTES = 1024 * 1024;
const DATA_URL_PATTERN = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;

function errorMessage(error) {
  return error && typeof error.message === "string" && error.message
    ? error.message
    : String(error);
}

function round6(value) {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function finitePoint(point) {
  return (
    point &&
    typeof point === "object" &&
    typeof point.x === "number" &&
    typeof point.y === "number" &&
    Number.isFinite(point.x) &&
    Number.isFinite(point.y)
  );
}

function parseSheetId(value, required) {
  if (value === undefined || value === null) {
    if (required) throw new Error("Select a sheet first.");
    return 0;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid sheet id");
  }
  if (required && value === 0) throw new Error("Select a sheet first.");
  return value;
}

function findSheet(project, sheetId) {
  const sheets = Array.isArray(project.sheets) ? project.sheets : [];
  const sheet = sheets.find((page) => page && page.id === sheetId);
  if (!sheet) throw new Error("Sheet not found.");
  return sheet;
}

async function loadAsset(store, projectId, sheet) {
  const asset = await store.asset(projectId, sheet.asset);
  if (!asset || typeof asset !== "object") {
    throw new Error("Sheet artwork is unavailable.");
  }
  return asset;
}

function rectPoints(minX, minY, maxX, maxY) {
  return [
    { x: round6(minX), y: round6(minY) },
    { x: round6(maxX), y: round6(minY) },
    { x: round6(maxX), y: round6(maxY) },
    { x: round6(minX), y: round6(maxY) },
  ];
}

function parseImageSource(src) {
  if (typeof src !== "string" || src.length > MAX_ASSET_DATA_URL_LENGTH) {
    throw new Error("Sheet artwork must be a bounded base64 PNG or JPEG.");
  }
  const match = DATA_URL_PATTERN.exec(src);
  if (!match) {
    throw new Error("Sheet artwork must be a base64 PNG or JPEG.");
  }
  const kind = match[1];
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length === 0 || bytes.length > MAX_ASSET_BYTES) {
    throw new Error("Sheet artwork has an invalid size.");
  }
  if (kind === "png") {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < signature.length || signature.some((b, i) => bytes[i] !== b)) {
      throw new Error("Sheet artwork is not a valid PNG image.");
    }
  } else {
    if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
      throw new Error("Sheet artwork is not a valid JPEG image.");
    }
  }
  return bytes;
}

async function loadSheetImage(src) {
  const bytes = parseImageSource(src);
  let image;
  try {
    image = await loadImage(bytes);
  } catch (error) {
    throw new Error("Could not decode sheet image: " + errorMessage(error));
  }
  if (
    !image ||
    !Number.isFinite(image.width) ||
    !Number.isFinite(image.height) ||
    image.width < 1 ||
    image.height < 1
  ) {
    throw new Error("Sheet image has invalid dimensions.");
  }
  if (
    image.width > MAX_IMAGE_SIDE ||
    image.height > MAX_IMAGE_SIDE ||
    image.width * image.height > MAX_IMAGE_PIXELS
  ) {
    throw new Error("Sheet image is too large.");
  }
  return image;
}

function searchWords(run, rows, query) {
  const result = run({ action: { op: "search", fields: { query } }, rows });
  if (!result || typeof result !== "object") {
    throw new Error("Search engine did not return a result.");
  }
  if (typeof result.error === "string" && result.error) {
    throw new Error(result.error);
  }
  return Array.isArray(result.hits) ? result.hits : [];
}

async function findText({ store, run }, project, projectId, req) {
  const argument = req.argument === undefined ? "" : req.argument;
  if (typeof argument !== "string") throw new Error("Invalid search query.");
  if (
    argument.length > MAX_QUERY_CHARS ||
    Buffer.byteLength(argument, "utf8") > MAX_QUERY_BYTES
  ) {
    throw new Error("Search text is too long.");
  }
  const query = argument.trim();
  if (!query) return { hits: [], status: "Enter text to find." };

  const requestedSheet = parseSheetId(req.sheet, false);
  const allSheets = Array.isArray(project.sheets) ? project.sheets : [];
  let sheets = allSheets;
  if (requestedSheet > 0) {
    sheets = [findSheet(project, requestedSheet)];
  }

  const hits = [];
  let scanned = 0;
  let reachedCap = false;
  let processedSheets = 0;
  let totalWords = 0;

  for (const sheet of sheets) {
    if (hits.length >= MAX_RESULTS || processedSheets >= MAX_SEARCH_SHEETS) {
      reachedCap = hits.length >= MAX_RESULTS;
      break;
    }
    processedSheets += 1;
    const asset = await loadAsset(store, projectId, sheet);

    const words = [];
    let wordBytes = 0;
    let wordsTooLarge = false;
    const rawWords = Array.isArray(asset.words) ? asset.words : [];
    if (rawWords.length > MAX_WORDS_PER_SHEET) {
      wordsTooLarge = true;
    } else {
      for (const word of rawWords) {
        if (
          !word ||
          typeof word.text !== "string" ||
          ![word.x, word.y, word.w, word.h].every(Number.isFinite) ||
          word.w < 0 ||
          word.h < 0
        ) {
          continue;
        }
        const bytes = Buffer.byteLength(word.text, "utf8");
        if (wordBytes + bytes > MAX_SEARCH_TEXT_BYTES) {
          wordsTooLarge = true;
          break;
        }
        wordBytes += bytes;
        words.push(word);
      }
    }

    const text = typeof asset.text === "string" ? asset.text : "";
    if (!words.length && !wordsTooLarge && !text.trim()) scanned += 1;

    let hadWordHit = false;
    if (words.length > 0 && !wordsTooLarge) {
      if (totalWords + words.length > MAX_TOTAL_WORDS) {
        reachedCap = true;
        break;
      }
      totalWords += words.length;
      const found = searchWords(
        run,
        words.map((word) => word.text),
        query,
      );
      hadWordHit = found.length > 0;
      for (const match of found) {
        if (
          !match ||
          !Number.isSafeInteger(match.first) ||
          !Number.isSafeInteger(match.last) ||
          match.first < 0 ||
          match.last < match.first ||
          match.last >= words.length
        ) {
          continue;
        }
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (let i = match.first; i <= match.last; i += 1) {
          const word = words[i];
          if (word.x < minX) minX = word.x;
          if (word.y < minY) minY = word.y;
          if (word.x + word.w > maxX) maxX = word.x + word.w;
          if (word.y + word.h > maxY) maxY = word.y + word.h;
        }
        if (![minX, minY, maxX, maxY].every(Number.isFinite)) continue;
        hits.push({
          sheet: sheet.id,
          name: typeof sheet.name === "string" ? sheet.name : "",
          points: rectPoints(minX, minY, maxX, maxY),
        });
        if (hits.length >= MAX_RESULTS) {
          reachedCap = true;
          break;
        }
      }
    }

    if (reachedCap) break;

    if (!hadWordHit && hits.length < MAX_RESULTS) {
      const name = typeof sheet.name === "string" ? sheet.name : "";
      let matched = name ? searchWords(run, [name], query).length > 0 : false;
      if (
        !matched &&
        text.trim() &&
        Buffer.byteLength(text, "utf8") <= MAX_SEARCH_TEXT_BYTES
      ) {
        matched = searchWords(run, [text], query).length > 0;
      }
      if (matched) {
        hits.push({
          sheet: sheet.id,
          name,
          points: [],
        });
        if (hits.length >= MAX_RESULTS) {
          reachedCap = true;
          break;
        }
      }
    }
  }

  const status = [
    reachedCap
      ? `First ${hits.length} results.`
      : `${hits.length} result${hits.length === 1 ? "" : "s"}.`,
    `${scanned} sheet${scanned === 1 ? "" : "s"} without searchable text.`,
    "Scanned images need a text layer.",
  ].join(" ");

  return { hits, status };
}

async function findSymbols({ store, run }, project, projectId, req) {
  const sheetId = parseSheetId(req.sheet, true);
  const sheet = findSheet(project, sheetId);
  const rawPoints = req.action && Array.isArray(req.action.points) ? req.action.points : null;
  if (
    !rawPoints ||
    rawPoints.length !== 2 ||
    !finitePoint(rawPoints[0]) ||
    !finitePoint(rawPoints[1])
  ) {
    throw new Error("Select two corners of a symbol region.");
  }

  const pageWidth = Number(sheet.width);
  const pageHeight = Number(sheet.height);
  if (
    !Number.isFinite(pageWidth) ||
    !Number.isFinite(pageHeight) ||
    pageWidth < 1 ||
    pageHeight < 1
  ) {
    throw new Error("Sheet has invalid dimensions.");
  }

  const [a, b] = rawPoints;
  const minPageX = Math.min(a.x, b.x);
  const maxPageX = Math.max(a.x, b.x);
  const minPageY = Math.min(a.y, b.y);
  const maxPageY = Math.max(a.y, b.y);
  const noMatchesStatus = "No clear matches. Select a small, distinctive symbol.";
  if (
    minPageX < 0 ||
    minPageY < 0 ||
    maxPageX > pageWidth ||
    maxPageY > pageHeight ||
    minPageX >= maxPageX ||
    minPageY >= maxPageY
  ) {
    return { hits: [], status: noMatchesStatus };
  }

  const asset = await loadAsset(store, projectId, sheet);
  const image = await loadSheetImage(asset.src);
  const scale = Math.min(1, MAX_SYMBOL_SIDE / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));

  const canvas = createCanvas(width, height);
  let pixels;
  try {
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("Could not create an image canvas.");
    context.fillStyle = "white";
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    pixels = context.getImageData(0, 0, width, height).data;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }

  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = new Array(width);
    let i = y * width * 4;
    for (let x = 0; x < width; x += 1, i += 4) {
      row[x] = pixels[i] + 2 * pixels[i + 1] + pixels[i + 2] < 4 * 180 ? "1" : "0";
    }
    rows.push(row.join(""));
  }

  const sx = width / pageWidth;
  const sy = height / pageHeight;
  const points = [
    {
      x: Math.floor(sx * minPageX),
      y: Math.floor(sy * minPageY),
    },
    {
      x: Math.ceil(sx * maxPageX),
      y: Math.ceil(sy * maxPageY),
    },
  ];
  if (
    !Number.isFinite(points[0].x) ||
    !Number.isFinite(points[0].y) ||
    !Number.isFinite(points[1].x) ||
    !Number.isFinite(points[1].y) ||
    points[0].x >= points[1].x ||
    points[0].y >= points[1].y
  ) {
    return { hits: [], status: noMatchesStatus };
  }

  const result = run({ action: { op: "find-symbols", points }, rows });
  if (!result || typeof result !== "object") {
    throw new Error("Search engine did not return a result.");
  }
  if (typeof result.error === "string" && result.error) {
    throw new Error(result.error);
  }
  const matches = Array.isArray(result.matches) ? result.matches : [];
  const hits = [];
  for (const match of matches) {
    if (!finitePoint(match)) continue;
    const x = match.x / sx;
    const y = match.y / sy;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    hits.push({
      sheet: sheet.id,
      name: typeof sheet.name === "string" ? sheet.name : "",
      points: [{ x: round6(x), y: round6(y) }],
    });
    if (hits.length >= MAX_RESULTS) break;
  }

  if (hits.length === 0) return { hits, status: noMatchesStatus };
  const count = hits.length;
  return {
    hits,
    status:
      count >= MAX_RESULTS
        ? `First ${count} matches. Review each match before adding counts.`
        : `${count} match${count === 1 ? "" : "es"}. Review each match before adding counts.`,
  };
}

async function detailLinks(store, run, project, req) {
  const sheet = findSheet(project, parseSheetId(req.sheet, true));
  const { words } = await loadAsset(store, req.id, sheet);
  if (!Array.isArray(words) || !words.length) throw Error("This sheet has no positioned PDF text.");
  if (words.length > MAX_WORDS_PER_SHEET) throw Error("Too many words to scan on this sheet.");
  const rows = [], points = [];
  for (const word of words) {
    if (typeof word?.text !== "string" || word.text.length > 20 ||
        ![word.x,word.y,word.w,word.h].every(Number.isFinite) || word.w <= 0 || word.h <= 0) continue;
    const point = {x:word.x + word.w/2,y:word.y + word.h/2};
    if (!finitePoint(point)) continue;
    rows.push(word.text);
    points.push(point);
  }
  const result = run({project, rows, action:{op:"detail-links",sheet:sheet.id,bid:req.bid??0,points}});
  if (result.error) throw Error(result.error);
  if ((await store.read(req.id)).rev !== req.rev) throw Error("The drawing changed. Scan again.");
  const hits = JSON.parse(result.body);
  return {hits,status:hits.length ? `Review ${hits.length} possible links.` : "No new sheet references found."};
}

async function suggestSheet({ store, run }, project, projectId, req) {
  const sheetId = parseSheetId(req.sheet, true);
  const sheet = findSheet(project, sheetId);
  const asset = await loadAsset(store, projectId, sheet);
  const text = typeof asset.text === "string" ? asset.text : "";
  if (!text.trim()) {
    throw new Error(
      "No searchable text on this sheet. Enter the name and calibrate manually.",
    );
  }
  if (Buffer.byteLength(text, "utf8") > MAX_SUGGEST_TEXT_BYTES) {
    throw new Error("Sheet text is too large to read.");
  }

  const result = run({
    project,
    action: { op: "suggest", sheet: sheet.id, fields: { text } },
  });
  if (!result || typeof result !== "object") {
    throw new Error("Search engine did not return a result.");
  }
  if (typeof result.error === "string" && result.error) {
    throw new Error(result.error);
  }
  const raw = result.suggestion && typeof result.suggestion === "object"
    ? result.suggestion
    : {};
  const suggestion = {
    name: typeof raw.name === "string" ? raw.name : "",
    scale: typeof raw.scale === "number" && Number.isFinite(raw.scale) ? raw.scale : 0,
    label: typeof raw.label === "string" ? raw.label : "",
    links: Array.isArray(raw.links)
      ? raw.links.filter((value) => typeof value === "string").slice(0, 64)
      : [],
  };

  const notes = [];
  if (!suggestion.name) notes.push("No clear title found.");
  if (!(suggestion.scale > 0)) notes.push("No unambiguous scale found.");
  notes.push("Review before saving. A suggested scale always needs verification.");
  return { suggestion, status: notes.join(" ") };
}

// Only render the authoritative, unmarked base sheet. Do not preserve image
// metadata, source text, linked sheets, overlays or caller-supplied URLs.
async function baseRaster(store, id, sheet, limit) {
  const asset = await loadAsset(store, id, sheet);
  const image = await loadSheetImage(asset.src);
  const scale = Math.min(1, limit / Math.max(image.width, image.height));
  const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

export async function drawingImage(store, id, sheet, signal, readLines) {
  let canvas = await baseRaster(store, id, sheet, 1536);
  for (;;) {
    signal.throwIfAborted();
    const bytes = await canvas.encode("png");
    signal.throwIfAborted();
    // Leave room for base64 and text on the local subscription protocol.
    if (bytes.length <= 600 * 1024) {
      if (readLines) {
        const {width, height} = canvas;
        const {data} = canvas.getContext("2d").getImageData(0, 0, width, height);
        const rows = [];
        for (let y = 0; y < height; y++) {
          const row = Buffer.alloc(width);
          for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            row[x] = data[i] + 2 * data[i+1] + data[i+2] < 4 * 165 ? 35 : 46;
          }
          rows.push(row.toString('ascii'));
        }
        readLines(rows);
      }
      return `data:image/png;base64,${bytes.toString("base64")}`;
    }
    if (Math.max(canvas.width, canvas.height) < 640) throw Error("This drawing is too dense. Use a smaller source sheet.");
    const next = createCanvas(Math.max(1, Math.floor(canvas.width * .75)), Math.max(1, Math.floor(canvas.height * .75)));
    next.getContext("2d").drawImage(canvas, 0, 0, next.width, next.height);
    canvas = next;
  }
}

async function traceRooms(store, run, project, req) {
  const sheet = findSheet(project, req.sheet);
  if (!sheet.verified || !(sheet.scale > 0)) throw Error("Verify the sheet scale before tracing rooms.");
  const canvas = await baseRaster(store, req.id, sheet, 960);
  if (store.read(req.id).rev !== req.rev) throw Error("The sheet changed. Trace it again.");
  const {width,height} = canvas;
  const rgba = canvas.getContext("2d").getImageData(0,0,width,height).data;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(width);
    for (let x = 0; x < width; x++) {
      const i = 4*(y*width+x);
      row[x] = rgba[i]+2*rgba[i+1]+rgba[i+2] < 4*180 ? 49 : 48;
    }
    rows.push(row.toString("ascii"));
  }
  const result = run({project,rows,action:{op:"trace-rooms",sheet:req.sheet,bid:req.bid??0,condition:req.index}});
  if (result.error || !result.body) throw Error(result.error || "No closed rooms found.");
  if (store.read(req.id).rev !== req.rev) throw Error("The sheet changed. Trace it again.");
  return {project:result.project,summary:result.body};
}

export async function search({ store, run }, req) {
  if (
    !store ||
    typeof store.read !== "function" ||
    typeof store.asset !== "function"
  ) {
    throw new Error("Project store is unavailable.");
  }
  if (typeof run !== "function") throw new Error("Search engine is unavailable.");
  if (!req || typeof req !== "object" || Array.isArray(req)) {
    throw new Error("Invalid search request.");
  }
  if (!["find","symbols","suggest-sheet","trace-rooms","detail-links"].includes(req.op)) {
    throw new Error("Unsupported search operation.");
  }

  const record = await store.read(req.id);
  if (!record || !record.project || typeof record.project !== "object") {
    throw new Error("Project not found.");
  }
  if (req.rev !== record.rev) throw new Error("Stale revision");

  const project = record.project;
  const projectId = req.id;
  if (req.op === "detail-links") return detailLinks(store, run, project, req);
  if (req.op === "trace-rooms") return traceRooms(store, run, project, req);
  if (req.op === "find") return findText({ store, run }, project, projectId, req);
  if (req.op === "symbols") return findSymbols({ store, run }, project, projectId, req);
  return suggestSheet({ store, run }, project, projectId, req);
}
