import { test } from "bun:test";
import assert from "node:assert/strict";
import { estimatePdf } from "../desktop/estimate.mjs";

// Extract text with the same pdfjs legacy build the desktop host uses, so
// these tests pin what a reader (or text search) actually sees in the PDF.
async function extract(pdf) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(pdf),
    isEvalSupported: false,
    useWorkerFetch: false,
    verbosity: 0,
  });
  try {
    const document = await task.promise;
    const pages = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const annotations = await page.getAnnotations();
      pages.push({
        width: viewport.width,
        height: viewport.height,
        text: textContent.items.map((item) => item.str).join(" "),
        annotations: annotations.length,
      });
    }
    return { numPages: document.numPages, pages };
  } finally {
    await task.destroy();
  }
}

function squash(text) {
  return text.replace(/\s+/g, "");
}

function sample(overrides = {}) {
  return {
    project: "Juniper House",
    number: "EST-1042",
    client: "Alex Rivera",
    scope: "Kitchen flooring and trim",
    revision: "A102",
    subtotal: "$18,670.59",
    markup: "$1,867.06",
    tax: "$1,538.84",
    total: "$22,076.49",
    markupLabel: "Markup (10%)",
    taxLabel: "Tax (7.5%)",
    issues: [],
    rows: [
      {
        name: "White oak flooring",
        code: "FLR-OAK",
        qty: "480.8 ft\u00b2",
        order: "519.26 ft\u00b2",
        material: "$7,204.12",
        labor: "$3,850.00",
        sub: "$0.00",
        total: "$11,054.12",
      },
      {
        name: "Interior doors with button tufted shutters",
        code: "DR-INT",
        qty: "7 ea",
        order: "7 ea",
        material: "$2,065.00",
        labor: "$840.00",
        sub: "$0.00",
        total: "$2,905.00",
      },
      {
        name: "Caf\u00e9 tile \u2014 kitchen backsplash",
        code: "TL-CAFE",
        qty: "154 ea",
        order: "180 ea",
        material: "$1,234.00",
        labor: "$967.00",
        sub: "$0.00",
        total: "$2,201.00",
      },
    ],
    ...overrides,
  };
}

test("estimatePdf returns a text-based US Letter PDF showing every supplied field and total verbatim", async () => {
  const data = sample();
  const pdf = estimatePdf(data);
  assert.ok(Buffer.isBuffer(pdf));
  assert.equal(pdf.subarray(0, 8).toString("latin1"), "%PDF-1.4");

  const { numPages, pages } = await extract(pdf);
  assert.equal(numPages, 1);
  assert.ok(Math.abs(pages[0].width - 612) < 0.5, "US Letter width");
  assert.ok(Math.abs(pages[0].height - 792) < 0.5, "US Letter height");

  const text = squash(pages[0].text);
  for (const field of [
    data.project,
    data.number,
    data.client,
    data.scope,
    data.revision,
    data.subtotal,
    data.markup,
    data.tax,
    data.total,
    data.markupLabel,
    data.taxLabel,
  ]) {
    assert.ok(text.includes(squash(field)), "shows field verbatim: " + field);
  }
  for (const row of data.rows) {
    for (const value of Object.values(row)) {
      assert.ok(text.includes(squash(value)), "shows row value verbatim: " + value);
    }
  }
  assert.ok(text.includes("CUSTOMERESTIMATE"), "estimate eyebrow");
  assert.ok(text.includes("Subtotal"), "subtotal label");
  assert.ok(text.includes("Page1of1"), "page label");
  assert.ok(!text.includes("Reviewneeded"), "no review flag without issues");
  // Ligature-prone words must extract intact, with no NUL substitutions.
  assert.ok(!pages[0].text.includes("\u0000"), "no NULs in extracted text");
  assert.ok(text.includes("button"), "tt words extract intact");

  // Plain text only: no link annotations, actions or scripts, even though
  // amounts and labels contain characters like $, %, & and parentheses.
  assert.equal(pages[0].annotations, 0);
  const latin = pdf.toString("latin1");
  assert.doesNotMatch(latin, /\/(URI|JavaScript|OpenAction)\b/);
});

test("issues are prominently flagged as review needed before the line items", async () => {
  const issues = [
    "Two rooms have no rate assigned.",
    "Kitchen scale is unverified <east wing> & entry.",
  ];
  const pdf = estimatePdf(sample({ issues }));
  const { pages } = await extract(pdf);
  const text = squash(pages[0].text);
  assert.ok(text.includes("Reviewneeded"), "review heading shown");
  for (const issue of issues) {
    assert.ok(text.includes(squash(issue)), "issue shown: " + issue);
  }
  assert.ok(
    text.indexOf("Reviewneeded") < text.indexOf(squash("Whiteoakflooring")),
    "review flag precedes the priced lines",
  );
});

test("long estimates paginate with repeated header, repeated table header and page labels", async () => {
  const rows = Array.from({ length: 30 }, (_, index) => ({
    name: "Line item " + (index + 1) + " flooring",
    code: "FLR-" + (index + 1),
    qty: "10.5 ft\u00b2",
    order: "11 ft\u00b2",
    material: "$100.00",
    labor: "$50.00",
    sub: "$0.00",
    total: "$" + (150 + index) + ".00",
  }));
  const data = sample({ rows, total: "$88,888.88" });
  const pdf = estimatePdf(data);
  const { numPages, pages } = await extract(pdf);
  assert.ok(numPages > 1, "expected multiple pages, saw " + numPages);

  pages.forEach((page, index) => {
    const text = squash(page.text);
    assert.ok(Math.abs(page.width - 612) < 0.5);
    assert.ok(Math.abs(page.height - 792) < 0.5);
    assert.ok(text.includes("CUSTOMERESTIMATE"), "repeated header on page " + (index + 1));
    assert.ok(
      text.includes("EstimateEST-1042"),
      "estimate number in header/footer on page " + (index + 1),
    );
    assert.ok(
      text.includes("Page" + (index + 1) + "of" + numPages),
      "page label on page " + (index + 1),
    );
    assert.equal(page.annotations, 0);
    if (index > 0) {
      assert.ok(text.includes("MATERIAL"), "repeated table header on page " + (index + 1));
      assert.ok(text.includes("TOTAL"), "repeated total column on page " + (index + 1));
    }
  });

  const all = squash(pages.map((page) => page.text).join(" "));
  assert.ok(!all.includes("\u0000"), "no NULs across pages");
  for (const row of rows) {
    assert.ok(all.includes(squash(row.name)), "row present: " + row.name);
    assert.ok(all.includes(squash(row.total)), "row total present: " + row.total);
  }
  const lastPage = squash(pages[pages.length - 1].text);
  for (const value of [data.subtotal, data.markup, data.tax, data.total]) {
    assert.ok(lastPage.includes(squash(value)), "totals on last page: " + value);
  }
});

test("long names, special characters and long totals wrap without truncation", async () => {
  const longName =
    "Extremely long premium white oak flooring for the renovated kitchen including button tufted shutters, coffee station millwork and caf\u00e9 trim <east wing> & entry hall";
  const data = sample({
    client: "O'Brien & Sons <Kitchen> \"Deluxe\" \u2014 Caf\u00e9",
    markupLabel: "Markup (10%) \u2014 goods & services",
    total: "$12,345,678.90",
    rows: [
      {
        name: longName,
        code: "PREM-OAK-LONG-CODE",
        qty: "1,234.5 ft\u00b2",
        order: "1,358.0 ft\u00b2",
        material: "$999,999.99",
        labor: "$88,776.65",
        sub: "$0.00",
        total: "$1,234,567.89",
      },
      {
        name: "See http://example.test/estimate for the marked drawings",
        code: "REF-1",
        qty: "1 ea",
        order: "1 ea",
        material: "$1.00",
        labor: "$1.00",
        sub: "$0.00",
        total: "$2.00",
      },
    ],
  });
  const pdf = estimatePdf(data);
  const { pages } = await extract(pdf);
  const text = squash(pages.map((page) => page.text).join(" "));
  assert.ok(!text.includes("\u0000"), "no NULs in extracted text");
  assert.ok(text.includes(squash(data.client)), "special-character client in full");
  assert.ok(text.includes(squash(longName)), "long item name in full");
  assert.ok(text.includes(squash(data.markupLabel)), "special-character markup label in full");
  assert.ok(text.includes("$1,234,567.89"), "long row total not truncated");
  assert.ok(text.includes("$999,999.99"), "long material amount not truncated");
  assert.ok(text.includes("$12,345,678.90"), "long grand total not truncated");
  assert.ok(
    text.includes(squash("http://example.test/estimate")),
    "URL-like text drawn as plain text",
  );
  for (const page of pages) assert.equal(page.annotations, 0);
  assert.doesNotMatch(pdf.toString("latin1"), /\/(URI|JavaScript|OpenAction)\b/);
});

test("empty rows and issues still produce a complete totals page", async () => {
  const pdf = estimatePdf(sample({ rows: [], issues: [] }));
  const { numPages, pages } = await extract(pdf);
  assert.equal(numPages, 1);
  const text = squash(pages[0].text);
  assert.ok(text.includes("Nolineitems."), "empty table notice");
  assert.ok(!text.includes("Reviewneeded"), "no review flag");
  assert.ok(text.includes(squash("$22,076.49")), "grand total shown");
  assert.ok(text.includes("Page1of1"), "page label shown");
});

test("estimatePdf rejects non-object input", () => {
  assert.throws(() => estimatePdf(null), TypeError);
  assert.throws(() => estimatePdf("EST-1042"), TypeError);
  assert.throws(() => estimatePdf([1, 2, 3]), TypeError);
});
