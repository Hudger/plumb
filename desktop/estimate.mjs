// desktop/estimate.mjs
//
// Customer estimate PDF drawn from caller-supplied strings. This module is
// deliberately thin: it formats and places the text it is given, with no
// pricing, tax or markup arithmetic of its own. All amounts arrive already
// formatted; the totals section simply shows them, in full, as supplied.
//
// Output is a text-based, multi-page US Letter PDF built with PDFDocument
// from @napi-rs/canvas. No links or actions are ever annotated, whatever
// the input text contains. Manrope is loaded from ../target (500/600) when
// present, falling back to the installed @fontsource copies, so drawing
// does not rely on fonts installed on the host.

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createCanvas, GlobalFonts, PDFDocument } from "@napi-rs/canvas";

const PAGE_WIDTH = 612; // US Letter, points.
const PAGE_HEIGHT = 792;
const MARGIN = 48;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const RIGHT = PAGE_WIDTH - MARGIN;
const CONTENT_TOP = 72;
const CONTENT_BOTTOM = 736;
const HEADER_BASELINE = 42;
const FOOTER_RULE_Y = 750;
const FOOTER_BASELINE = 766;

const INK = "#18161D";
const MUTED = "#62606A";
const VIOLET = "#7342F4";
const VIOLET_DARK = "#5B2ED6";
const VIOLET_TINT = "#F1EDFE";
const VIOLET_LINE = "#D9CFFB";
const HAIRLINE = "#E4E1EC";
const NEUTRAL = "#F6F6F5";
const ZEBRA = "#FAFAF9";
const ERROR = "#B82842";
const ERROR_TINT = "#FCF0F2";
const ERROR_LINE = "#E9B9C2";
const PLACEHOLDER = "\u2014";

const FONT_FAMILY = "Manrope";
const NAME_X = MARGIN + 6;
const NAME_WIDTH = 156;
const COLUMNS = [
  { key: "name", label: "ITEM", x: MARGIN, width: 168, align: "left" },
  { key: "qty", label: "QTY", x: MARGIN + 168, width: 48, align: "right" },
  { key: "order", label: "ORDER", x: MARGIN + 216, width: 48, align: "right" },
  { key: "material", label: "MATERIAL", x: MARGIN + 264, width: 60, align: "right" },
  { key: "labor", label: "LABOR", x: MARGIN + 324, width: 60, align: "right" },
  { key: "sub", label: "SUB", x: MARGIN + 384, width: 54, align: "right" },
  { key: "total", label: "TOTAL", x: MARGIN + 438, width: 78, align: "right" },
];

function font(weight, size) {
  return weight + " " + size + "px " + FONT_FAMILY;
}

// ---------------------------------------------------------------------------
// Fonts

let fontsAttempted = false;
let fontsReady = false;

function registerFont(candidates, weight) {
  for (const candidate of candidates) {
    try {
      const filePath = fileURLToPath(candidate);
      if (!existsSync(filePath)) continue;
      if (GlobalFonts.registerFromPath(filePath, FONT_FAMILY, { weight })) {
        return true;
      }
    } catch {
      // Try the next candidate.
    }
  }
  return false;
}

function ensureFonts() {
  if (fontsAttempted) return fontsReady;
  fontsAttempted = true;
  const regular = registerFont(
    [
      new URL("../target/manrope.woff2", import.meta.url),
      new URL(
        "../node_modules/@fontsource/manrope/files/manrope-latin-500-normal.woff2",
        import.meta.url,
      ),
    ],
    500,
  );
  const semibold = registerFont(
    [
      new URL("../target/manrope-semibold.woff2", import.meta.url),
      new URL(
        "../node_modules/@fontsource/manrope/files/manrope-latin-600-normal.woff2",
        import.meta.url,
      ),
    ],
    600,
  );
  fontsReady = regular || semibold;
  return fontsReady;
}

function configureTextContext(context) {
  context.lang = "en";
  try {
    // Skia writes ligature glyphs (tt, fi, fl, ff) into its PDFs without a
    // usable ToUnicode mapping, so words like "button" extract with NULs.
    // Font-variant numeric is deliberately left alone for the same reason:
    // "tabular-nums" alternate figures extract as NULs too.
    context.fontVariantLigatures = "none";
  } catch {
    // Older canvas builds without the property draw ligatures as-is.
  }
}

// ---------------------------------------------------------------------------
// Text measurement and wrapping (measured on a scratch canvas with the same
// registered fonts and text settings used for the PDF pages).

let measureContext = null;

function textWidth(text, fontValue) {
  if (!measureContext) {
    ensureFonts();
    measureContext = createCanvas(PAGE_WIDTH, PAGE_HEIGHT).getContext("2d");
    configureTextContext(measureContext);
  }
  measureContext.font = fontValue;
  return measureContext.measureText(text).width;
}

function asText(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Greedy word wrap. A single word wider than the column is hard-broken by
// characters (no hyphen inserted), so no input text is ever dropped.
function wrapText(value, fontValue, maxWidth) {
  const text = asText(value);
  if (!text) return [];
  const lines = [];
  let current = "";
  const pushCurrent = () => {
    if (current) {
      lines.push(current);
      current = "";
    }
  };
  for (const word of text.split(" ")) {
    if (textWidth(word, fontValue) > maxWidth) {
      pushCurrent();
      let rest = word;
      while (rest && textWidth(rest, fontValue) > maxWidth) {
        let count = 1;
        while (
          count < rest.length &&
          textWidth(rest.slice(0, count + 1), fontValue) <= maxWidth
        ) {
          count += 1;
        }
        lines.push(rest.slice(0, count));
        rest = rest.slice(count);
      }
      current = rest;
      continue;
    }
    const trial = current ? current + " " + word : word;
    if (textWidth(trial, fontValue) <= maxWidth) {
      current = trial;
    } else {
      pushCurrent();
      current = word;
    }
  }
  pushCurrent();
  return lines;
}

// Largest size (down to a floor) whose text still fits maxWidth, so amounts
// are drawn in full rather than truncated.
function fitFont(value, weight, size, maxWidth, minimum = 6.5) {
  const text = asText(value);
  let fitted = size;
  while (
    fitted > minimum &&
    textWidth(text, font(weight, fitted)) > maxWidth
  ) {
    fitted = Math.max(minimum, Math.round((fitted - 0.5) * 10) / 10);
  }
  return font(weight, fitted);
}

// ---------------------------------------------------------------------------
// Layout ops. Pages are planned as plain operation lists first, so the
// "Page X of Y" footer can be written with the final page count before any
// page is rendered.

function textOp(text, x, y, fontValue, color, align = "left") {
  return { type: "text", text, x, y, font: fontValue, color, align };
}

function rectOp(x, y, width, height, fill) {
  return { type: "rect", x, y, width, height, fill };
}

function roundRectOp(x, y, width, height, radius, fill, stroke) {
  return { type: "roundRect", x, y, width, height, radius, fill, stroke };
}

class Layout {
  constructor(headerText) {
    this.headerText = headerText;
    this.pages = [];
    this.ops = null;
    this.y = CONTENT_TOP;
    this.newPage();
  }

  newPage() {
    this.ops = [];
    this.pages.push(this.ops);
    this.y = CONTENT_TOP;
    this.ops.push(
      textOp("CUSTOMER ESTIMATE", MARGIN, HEADER_BASELINE, font(600, 7.5), VIOLET),
    );
    if (this.headerText) {
      this.ops.push(
        textOp(
          this.headerText,
          RIGHT,
          HEADER_BASELINE,
          fitFont(this.headerText, 500, 8.5, 240),
          MUTED,
          "right",
        ),
      );
    }
    this.ops.push(rectOp(MARGIN, 54, CONTENT_WIDTH, 1, HAIRLINE));
    this.ops.push(rectOp(MARGIN, 53.5, 36, 2, VIOLET));
  }

  ensure(height) {
    if (this.y + height > CONTENT_BOTTOM) this.newPage();
  }

  add(op) {
    this.ops.push(op);
  }
}

function drawOps(context, ops) {
  for (const op of ops) {
    context.save();
    if (op.type === "text") {
      context.font = op.font;
      context.fillStyle = op.color;
      context.textAlign = op.align;
      context.textBaseline = "alphabetic";
      context.fillText(op.text, op.x, op.y);
    } else if (op.type === "rect") {
      context.fillStyle = op.fill;
      context.fillRect(op.x, op.y, op.width, op.height);
    } else if (op.type === "roundRect") {
      context.beginPath();
      if (typeof context.roundRect === "function") {
        context.roundRect(op.x, op.y, op.width, op.height, op.radius);
      } else {
        context.rect(op.x, op.y, op.width, op.height);
      }
      if (op.fill) {
        context.fillStyle = op.fill;
        context.fill();
      }
      if (op.stroke) {
        context.strokeStyle = op.stroke;
        context.lineWidth = 1;
        context.stroke();
      }
    }
    context.restore();
  }
}

// ---------------------------------------------------------------------------
// estimatePdf(data) -> Buffer (PDF bytes)

export function estimatePdf(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new TypeError("estimatePdf data must be an object");
  }

  const project = asText(data.project);
  const number = asText(data.number);
  const client = asText(data.client);
  const scope = asText(data.scope);
  const revision = asText(data.revision);
  const subtotal = asText(data.subtotal);
  const markup = asText(data.markup);
  const tax = asText(data.tax);
  const total = asText(data.total);
  const markupLabel = asText(data.markupLabel);
  const taxLabel = asText(data.taxLabel);
  const issues = (Array.isArray(data.issues) ? data.issues : [])
    .map((issue) => asText(issue))
    .filter(Boolean);
  const rows = (Array.isArray(data.rows) ? data.rows : []).map((row) => {
    const source = row && typeof row === "object" ? row : {};
    return {
      name: asText(source.name),
      code: asText(source.code),
      qty: asText(source.qty),
      order: asText(source.order),
      material: asText(source.material),
      labor: asText(source.labor),
      sub: asText(source.sub),
      total: asText(source.total),
    };
  });

  ensureFonts();
  const layout = new Layout(number ? "Estimate " + number : "");

  // Title: the project name.
  const titleLines = wrapText(project || "Estimate", font(600, 25), CONTENT_WIDTH);
  for (const line of titleLines) {
    layout.ensure(30);
    layout.add(textOp(line, MARGIN, layout.y + 20, font(600, 25), INK));
    layout.y += 30;
  }
  layout.y += 8;

  // Meta grid: number/revision, then client/scope.
  const metaRows = [
    [
      { label: "ESTIMATE NUMBER", value: number },
      { label: "REVISION", value: revision },
    ],
    [
      { label: "PREPARED FOR", value: client },
      { label: "SCOPE", value: scope },
    ],
  ];
  const metaColX = [MARGIN, MARGIN + 262];
  const metaColWidth = 254;
  const metaValueFont = font(500, 10.5);
  metaRows.forEach((row, rowIndex) => {
    const cells = row.map((cell) => ({
      ...cell,
      lines: wrapText(cell.value || PLACEHOLDER, metaValueFont, metaColWidth),
    }));
    const rowHeight = Math.max(
      ...cells.map((cell) => 12 + cell.lines.length * 14.5),
    );
    layout.ensure(rowHeight + 12);
    cells.forEach((cell, cellIndex) => {
      const x = metaColX[cellIndex];
      layout.add(textOp(cell.label, x, layout.y + 7, font(600, 7.5), MUTED));
      const color = cell.value ? INK : MUTED;
      cell.lines.forEach((line, lineIndex) => {
        layout.add(
          textOp(
            line,
            x,
            layout.y + 12 + 8.5 + lineIndex * 14.5,
            metaValueFont,
            color,
          ),
        );
      });
    });
    layout.y += rowHeight;
    if (rowIndex === 0) {
      layout.add(rectOp(MARGIN, layout.y + 3, CONTENT_WIDTH, 1, HAIRLINE));
      layout.y += 10;
    }
  });
  layout.y += 4;
  layout.add(rectOp(MARGIN, layout.y, CONTENT_WIDTH, 1, HAIRLINE));
  layout.y += 12;

  // Issues: a flagged box that may flow across pages in chunks.
  if (issues.length) {
    const textX = MARGIN + 30;
    const textWidthLimit = CONTENT_WIDTH - 44;
    const items = [
      {
        text: "Review needed",
        heading: true,
        bullet: false,
        fontValue: font(600, 10.5),
        size: 10.5,
        lh: 15,
        gapBefore: 4,
        color: ERROR,
      },
    ];
    for (const issue of issues) {
      wrapText(issue, font(500, 9.5), textWidthLimit).forEach((line, lineIndex) => {
        items.push({
          text: line,
          heading: false,
          bullet: lineIndex === 0,
          fontValue: font(500, 9.5),
          size: 9.5,
          lh: 13.5,
          gapBefore: lineIndex === 0 ? 5 : 0,
          color: INK,
        });
      });
    }
    while (items.length) {
      if (layout.y + 30 > CONTENT_BOTTOM) layout.newPage();
      const boxTop = layout.y;
      const padTop = 10;
      const padBottom = 10;
      let cursor = boxTop + padTop;
      const chunk = [];
      while (items.length) {
        const item = items[0];
        const gap = chunk.length ? item.gapBefore : 0;
        if (chunk.length && cursor + gap + item.lh > CONTENT_BOTTOM - padBottom) {
          break;
        }
        chunk.push(item);
        items.shift();
        item.top = cursor + gap;
        cursor = item.top + item.lh;
      }
      const boxHeight = cursor + padBottom - boxTop;
      layout.add(
        roundRectOp(MARGIN, boxTop, CONTENT_WIDTH, boxHeight, 7, ERROR_TINT, ERROR_LINE),
      );
      for (const item of chunk) {
        const baseline = item.top + item.size * 0.82;
        if (item.bullet) {
          layout.add(
            textOp("\u2022", MARGIN + 14, baseline, font(600, 9.5), ERROR),
          );
        }
        layout.add(
          textOp(
            item.text,
            item.heading ? MARGIN + 14 : textX,
            baseline,
            item.fontValue,
            item.color,
          ),
        );
      }
      layout.y = boxTop + boxHeight;
      if (items.length) layout.newPage();
    }
    layout.y += 12;
  }

  // Line-item table. The header row repeats after every page break; a row
  // whose wrapped name is taller than a page flows across pages with its
  // numbers on the first fragment.
  let tableHeaderDrawn = false;
  const drawTableHeader = () => {
    const top = layout.y;
    layout.add(rectOp(MARGIN, top, CONTENT_WIDTH, 22, NEUTRAL));
    layout.add(rectOp(MARGIN, top, CONTENT_WIDTH, 2, VIOLET));
    for (const column of COLUMNS) {
      const x =
        column.align === "left"
          ? column.x + 6
          : column.x + column.width - 6;
      layout.add(
        textOp(column.label, x, top + 15, font(600, 7.5), MUTED, column.align),
      );
    }
    layout.add(rectOp(MARGIN, top + 22, CONTENT_WIDTH, 1, HAIRLINE));
    layout.y = top + 23;
    tableHeaderDrawn = true;
  };
  const ensureTableHeader = () => {
    if (tableHeaderDrawn) return;
    if (layout.y + 23 + 28 > CONTENT_BOTTOM) layout.newPage();
    drawTableHeader();
  };

  if (!rows.length) {
    ensureTableHeader();
    if (layout.y + 28 > CONTENT_BOTTOM) {
      layout.newPage();
      tableHeaderDrawn = false;
      ensureTableHeader();
    }
    layout.add(
      textOp("No line items.", NAME_X, layout.y + 18, font(500, 9.5), MUTED),
    );
    layout.y += 28;
    layout.add(rectOp(MARGIN, layout.y - 1, CONTENT_WIDTH, 1, HAIRLINE));
  } else {
    rows.forEach((row, rowIndex) => {
      const lines = [];
      for (const text of wrapText(row.name || PLACEHOLDER, font(500, 9.5), NAME_WIDTH)) {
        lines.push({ text, fontValue: font(500, 9.5), size: 9.5, lh: 12.5, gapBefore: 0, color: INK });
      }
      if (row.code) {
        wrapText(row.code, font(500, 8), NAME_WIDTH).forEach((text, index) => {
          lines.push({
            text,
            fontValue: font(500, 8),
            size: 8,
            lh: 10.5,
            gapBefore: index === 0 ? 3 : 0,
            color: MUTED,
          });
        });
      }
      const numericCells = COLUMNS.slice(1).map((column) => {
        const raw = row[column.key];
        const text = raw || PLACEHOLDER;
        const weight = column.key === "total" ? 600 : 500;
        return {
          text,
          fontValue: fitFont(text, weight, 9.5, column.width - 12),
          x: column.x + column.width - 6,
          color: raw ? INK : MUTED,
        };
      });

      let firstFragment = true;
      while (lines.length) {
        ensureTableHeader();
        if (layout.y + 28 > CONTENT_BOTTOM) {
          layout.newPage();
          tableHeaderDrawn = false;
          continue;
        }
        const fragmentTop = layout.y;
        const padTop = firstFragment ? 7 : 4;
        const padBottom = 7;
        let cursor = fragmentTop + padTop;
        const chunk = [];
        while (lines.length) {
          const line = lines[0];
          const gap = chunk.length ? line.gapBefore : 0;
          if (
            chunk.length &&
            cursor + gap + line.lh > CONTENT_BOTTOM - padBottom
          ) {
            break;
          }
          chunk.push(line);
          lines.shift();
          line.top = cursor + gap;
          cursor = line.top + line.lh;
        }
        const fragmentHeight = cursor + padBottom - fragmentTop;
        const isLast = lines.length === 0;
        if (rowIndex % 2 === 1) {
          layout.add(
            rectOp(MARGIN, fragmentTop, CONTENT_WIDTH, fragmentHeight, ZEBRA),
          );
        }
        for (const line of chunk) {
          layout.add(
            textOp(line.text, NAME_X, line.top + line.size * 0.82, line.fontValue, line.color),
          );
        }
        if (firstFragment) {
          const baseline = fragmentTop + padTop + 9.5 * 0.82;
          for (const cell of numericCells) {
            layout.add(
              textOp(cell.text, cell.x, baseline, cell.fontValue, cell.color, "right"),
            );
          }
        }
        if (isLast) {
          layout.y = fragmentTop + fragmentHeight;
          layout.add(rectOp(MARGIN, layout.y, CONTENT_WIDTH, 1, HAIRLINE));
          layout.y += 1;
        } else {
          layout.newPage();
          tableHeaderDrawn = false;
        }
        firstFragment = false;
      }
    });
  }

  // Totals: supplied amounts only, shown in full. Kept together on one page.
  const totalRows = [
    { label: "Subtotal", value: subtotal },
    { label: markupLabel || "Markup", value: markup },
    { label: taxLabel || "Tax", value: tax },
  ];
  const totalsHeight = 10 + totalRows.length * 20 + 6 + 32;
  layout.ensure(totalsHeight);
  const totalsTop = layout.y;
  layout.add(rectOp(MARGIN, totalsTop, CONTENT_WIDTH, 1, HAIRLINE));
  let rowTop = totalsTop + 10;
  for (const row of totalRows) {
    const value = row.value || PLACEHOLDER;
    layout.add(
      textOp(
        row.label,
        MARGIN,
        rowTop + 14,
        fitFont(row.label, 500, 9.5, 360),
        INK,
      ),
    );
    layout.add(
      textOp(
        value,
        RIGHT,
        rowTop + 14,
        fitFont(value, 600, 9.5, 220),
        row.value ? INK : MUTED,
        "right",
      ),
    );
    rowTop += 20;
  }
  const bandY = rowTop + 6;
  layout.add(
    roundRectOp(MARGIN, bandY, CONTENT_WIDTH, 32, 7, VIOLET_TINT, VIOLET_LINE),
  );
  const totalValue = total || PLACEHOLDER;
  layout.add(
    textOp("Total", MARGIN + 12, bandY + 20, font(600, 11), VIOLET_DARK),
  );
  layout.add(
    textOp(
      totalValue,
      RIGHT - 12,
      bandY + 21,
      fitFont(totalValue, 600, 13, 300, 7),
      total ? INK : MUTED,
      "right",
    ),
  );
  layout.y = bandY + 32;

  // Footers now that the final page count is known.
  const footerLabel = number ? "Estimate " + number : "Customer estimate";
  const footerFont = fitFont(footerLabel, 500, 7.5, 300);
  layout.pages.forEach((ops, index) => {
    ops.push(rectOp(MARGIN, FOOTER_RULE_Y, CONTENT_WIDTH, 1, HAIRLINE));
    ops.push(textOp(footerLabel, MARGIN, FOOTER_BASELINE, footerFont, MUTED));
    ops.push(
      textOp(
        "Page " + (index + 1) + " of " + layout.pages.length,
        RIGHT,
        FOOTER_BASELINE,
        font(500, 7.5),
        MUTED,
        "right",
      ),
    );
  });

  const title =
    asText(
      (project || "Customer estimate") +
        (number ? " \u2014 Estimate " + number : ""),
    ).slice(0, 180) || "Customer estimate";
  const document = new PDFDocument({
    title,
    creator: "Plumb",
    producer: "Plumb",
  });
  for (const ops of layout.pages) {
    const context = document.beginPage(PAGE_WIDTH, PAGE_HEIGHT);
    configureTextContext(context);
    drawOps(context, ops);
    document.endPage();
  }
  const pdf = document.close();
  return Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf);
}
