---
name: plumb-audit
description: Audits Plumb takeoffs and estimates read-only through MCP (inspect_project, inspect_marks, read_estimate, export_csv, tile_layout, validate_action). Use when checking scale verification, quantities, holes and openings, counts, rates, waste, markup and tax, bid scope, or tracing estimate lines back to marks before issuing a bid. Not for applying changes; use plumb-takeoff for reviewed writes.
---

# Plumb audit

Audit ties every number in a Plumb estimate back to the marks that produced
it, recomputes quantities independently, and reports discrepancies as
findings. Audit tools never mutate the project: inspect_project,
inspect_marks, read_estimate, export_csv, and tile_layout are read-only,
and validate_action runs on a draft copy. Fixes go through the
plumb-takeoff loop (validate, user review, apply) and are then re-audited
at the new revision.

## Ground rules

- **Snapshot a revision and stick to it.** Every read returns the project
  rev it was computed at. Record rev with every figure you cite. If rev
  changes mid-audit (someone else saved), earlier figures are stale:
  re-snapshot and recompute rather than mixing revisions.
- **Scope is explicit.** All tools serve only the granted project; an
  optional project_id guard must match the grant. A scope denial or
  JSON-RPC -32001 (grant expired or revoked) ends the audit — ask for a
  fresh desktop-issued grant; never hunt for another credential, and never
  copy tokens or database paths into the report.
- **Never invent or silently correct.** Missing coordinates, rates, or
  dimensions are findings ("unpriced", "unverified", "no marks"), not gaps
  to fill with plausible values. Report engine numbers plus your delta;
  do not hand-adjust totals.
- **Compare with tolerance.** The engine rounds quantities (1e-9 cleanup)
  and money to the nearest cent. Treat sub-cent float noise (for example a
  reading qty of 1184.0000000000002) as agreement; anything larger is a
  finding.

## Audit workflow

### 1. Project snapshot — inspect_project {}

Capture: name/number, unit (ft or m), locked, markup and tax percents,
counts, sheets (id, name, width, height, ppi, scale, verified, repeat,
rotation, overlay), conditions (id, name, kind, layer, code, hidden,
locked, width/height/depth, slope, waste, basis, material/labor/sub in
cents — divide by 100 for dollars), bids (accepted flags), and grant
access (write or read-only). Red flags to carry forward: scale 0 or
verified false on any sheet that carries marks; unit that disagrees with
the contract documents; any accepted bid (project is frozen for agents;
note it, reads remain valid).

### 2. Mark reconciliation — inspect_marks, paginated to total

Filter by sheet (0 = all), condition (0 = all), bid (omit = all, 0 =
base, 999999999 = base + accepted, specific id = only that bid), area
(exact string), kind; page with offset/limit (limit 1–500, default 100)
until offset + returned = total. For each mark verify: points finite and
on-sheet (0 <= x <= width, 0 <= y <= height); kind matches its condition;
area polygon valid (3+ points, unclosed, no crossings/repeats — invalid
input cannot be saved, but warnings in readings still reveal trouble);
holes strictly inside with no touching or overlap; attachment parent
exists on the same sheet and bid scope; deduct flag and repeat sane;
duplicate coordinates among count marks (double-counted symbols);
overlapping areas (the engine does not prevent overlapping floor areas —
double-counted rooms are an audit catch, not a validation error).

### 3. Estimate matrix — read_estimate per scope

Run the combinations the bid actually needs and never mix them up:

- sheet 0 (all) vs a specific sheet id.
- bid 0 (base only) vs 999999999 (base + accepted) vs a specific bid id
  (only that bid's marks — base is **not** included). Unaccepted
  alternates appear in neither base nor base+accepted scopes.
- An empty `area` in the estimate means all locations. A named path includes
  all descendants. `East / 1` includes `East / 1 / Dining`, not `East / 10`.
  Omit `area` in `inspect_marks` to include everything, or use `area: ""`
  there to find unassigned marks. Check the unfiltered totals as well.
- Linked assemblies already contribute one set of measurements per physical
  placement. Check `link` and `source` against `inspect_project.placements`
  before treating repeated geometry as a duplicate. A repeat may be priced
  under a different area than the original.

For each scope record report.lines (condition, qty, unit, order,
material, labor, sub, total in cents, marks), report.readings (per-mark
qty/length/area/volume/count/segments/warning), subtotal, markup, tax,
total, and the full issues list.

### 4. Independent recomputation

Recompute each reading from inspect_marks geometry and condition/sheet
fields, then compare:

- Line: sum of segment distances × sheet scale × slope factor
  (sqrt(1 + slope²), slope 0 means ×1), × mark.repeat × sheet.repeat.
- Area: polygon area × scale² × slope factor, minus each hole's area ×
  scale² × slope factor. Reported length for areas is outer perimeter
  plus hole perimeters, × scale × slope factor — a length-basis area
  condition prices perimeters, which surprises; check basis intent.
- Count: 1 × mark.repeat × sheet.repeat per mark. Fixture dimensions
  (width × height) feed area/volume bases when basis is not primary.
- Attachment: with width (+height) dimensions it measures the opening
  once (line host: width; area host: width × height); without dimensions
  it mirrors host size only if host dimensions exist, else quantity 0
  with a warning. A deducting attachment subtracts from its host exactly
  once; the host clamps at 0 with a warning if deductions exceed it.
  basis count prices the opening as 1 ea regardless of its ft/ft² size.
- Basis: qty is length, area, volume, or count per condition basis
  (primary = line→ft, area→ft², count→ea; attachment primary follows its
  dimensions). A basis that does not match the commercial intent (for
  example pricing a line per ft² via height) is a finding even when the
  arithmetic is internally consistent.

Line totals must equal the sum of their readings' quantities (after the
engine's rounding). Any reading warning (missing scale, invalid polygon,
missing parent, holes exceed area, deductions exceed host) invalidates
that line until explained.

### 5. Pricing audit

Recompute money from quantities and conditions:

- order qty = qty × (1 + waste/100). Material cost = order qty × material
  rate; labor cost = qty × labor rate; sub cost = qty × sub rate. Waste
  never inflates labor or sub.
- Subtotal = sum of line totals. Markup = subtotal × markup%. Tax =
  (subtotal + markup) × tax%. All in integer cents, rounded per line.
- Issues to chase: every "unpriced" condition (all three rates zero with
  marks present — quantity may be real but the bid is missing money);
  every "empty" condition (exists, no marks in this scope — distinguish
  scope artifacts from genuinely unmeasured work); every "unverified
  calibration" sheet that carries quantity (blocker for issuing until a
  human verifies scale in Plumb desktop; agents cannot verify, and a
  scale-0 sheet silently contributed quantity 0).
- Hidden conditions still price. Visibility and layers change display
  only; a hidden condition with quantity is priced work, not excluded
  work. Locked conditions cannot be edited by agents — flag stale rates
  there for the desktop operator.

### 6. Holes, openings, and tiles

- Confirm each opening is subtracted exactly once: either a backout hole
  in the host area, or a deducting attachment with explicit condition
  dimensions — never both for the same opening, and never a deduct flag
  on a non-attachment mark (that negates its quantity).
- tile_layout (read-only) spot-checks area marks: arguments mark_id,
  width, height in project units, optional offset_x/offset_y from the
  mark bounding-box minimum. Returns whole/cut counts, net area, and
  cells in raw sheet coordinates. Failures (non-empty layout.error with
  cleared counts) include missing/non-area marks, non-positive tile
  size, unscaled sheets, pitched areas (slope other than 0), and polygons
  over 512 total vertices or 32 holes. Repetition, slope, and waste are
  not applied by tile_layout — apply them yourself when reconciling to
  order quantities.

### 7. CSV reconciliation — export_csv

Export with the same sheet/bid/area filters as the estimate under audit
and tie every row out: condition, code, name, kind, unit, qty, order,
material, labor, sub, total, marks; then Subtotal/Markup/Tax/Total rows.
CSV money is formatted dollars and must match report cents exactly.
Quoting is formula-safe; a leading apostrophe in a cell is escaping, not
data loss.

### 8. Dry-run probes for proposed fixes

Use validate_action to test candidate corrections without saving. valid
true with policy_denied false means the engine accepts the action;
policy_denied true (delete, imports, verified scale, bid acceptance,
locking, join-paths, costly ops) means the fix belongs in Plumb desktop.
validate counts preview post-action counts only — quantities still come
from your recomputation in step 4. Hand approved fixes to plumb-takeoff:
validate, explicit user review, apply_action with expected_rev and a fresh
request_id, then re-audit at the new rev.

## Worked audit (same fictional F101 sheet, revision 12)

Read-only calls: inspect_project {}, inspect_marks {sheet: 1, limit: 500},
read_estimate {sheet: 0, bid: 0, area: ""}, read_estimate with area
"Workshop", export_csv {sheet: 0, bid: 0, area: ""}, tile_layout
{mark_id: 6, width: 1, height: 1}. Expected results a correct audit
reproduces:

- Snapshot: unit ft, markup 10, tax 8, one sheet scale 0.05 verified false
  repeat 1; conditions 2–5 as created in the takeoff example (rates in
  cents: 250/150, 1800/1200, 0/9000, 8500/4000); counts 1 sheet, 4
  conditions, 7 marks.
- Marks: floor area 6 with one hole; handrail line 7; attachment 8 parent
  7 deduct true; counts 9–12 at distinct points. Recomputed: floor
  (800 × 600 − 80 × 80) × 0.05² = 1184 ft²; handrail 440 × 0.05 − 3 = 19
  ft; gap basis count = 1 ea (its reading length 3 ft is the deducted
  width, not the priced qty); lamps 4 × 1 ea. Readings agree (floor
  reading qty prints as 1184.0000000000002 — float noise, line qty 1184).
- Money: concrete order 1184 × 1.05 = 1243.2, material $3,108.00, labor
  $1,776.00; handrail $342.00 + $228.00; gap labor $90.00; lamps $340.00 +
  $160.00. Subtotal 604400, markup 60440, tax 53187, total 718027 cents
  ($7,180.27), matched by export_csv row for row.
- Tiles: whole 1184, cut 0, area 1184 — consistent with a grid-aligned
  hole; a cut count above 0 here would have contradicted the hole
  geometry.
- Findings: (1) Blocker: sheet unverified — human must verify the 25 ft
  calibration in Plumb desktop before issuing; numbers are otherwise
  sound. (2) Filter artifact explained: area "Workshop" totals only
  647935 cents because counts/attachment marks carry empty area and
  report as empty conditions; unfiltered scope is authoritative.
  (3) Confirm intent: gap condition is labor-only per ea while the
  handrail deducts 3 ft — priced once each, as designed.

## Report format

Lead with scope: project, sheet/bid/area filters, rev, unit, grant type.
Then a findings table (severity blocker/major/minor, evidence — rev plus
mark/condition/sheet ids, expected vs actual), checks that passed, and
unresolved items needing the estimator or desktop operator (scale
verification, missing rates, operator-only edits). Attach no tokens,
database paths, or sheet artwork (MCP never returns artwork). Close by
stating the audit changed nothing and naming the next step: fix via
plumb-takeoff with user review, or desktop-only action.

## Stop conditions

Stop and escalate instead of concluding when: rev moves during the audit
(re-snapshot first); grant scope denial or -32001; bid scope or area
filter intent is ambiguous (ask which scope the bid covers — base,
accepted-inclusive, or a single alternate); recomputed quantity differs
beyond rounding tolerance; a sheet is unscaled/unverified while carrying
quantity slated for issue; or a proposed fix is policy-denied. An audit
that cannot tie a line to its marks is unfinished, not passed.
