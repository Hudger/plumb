---
name: plumb-takeoff
description: Measures construction drawings and builds priced takeoffs in Plumb through its MCP tools (inspect_project, validate_action, apply_action, inspect_marks, read_estimate, tile_layout, preview_takeoff). Use when calibrating sheet scale, creating conditions and rates, or adding and correcting line, area, count, arc, circle, hole, or opening marks for explicit user review. Not for importing sheets, verifying scale, accepting bids, locking, or deleting marks, which are operator-only in Plumb desktop.
---

# Plumb takeoff

Plumb measures raw sheet coordinates, converts them with each sheet's scale,
groups marks under priced conditions, and traces every quantity back to its
marks. This skill drives that work through the Plumb MCP server
(inspect_project, inspect_marks, read_estimate, export_csv, tile_layout,
preview_takeoff, validate_action, apply_action). Pair it with the plumb-audit skill to
re-check finished work read-only.

## Hard rules

- **Never invent measurements.** The MCP server returns no sheet artwork, so
  an agent cannot see the drawing. Every point, known distance, dimension,
  and rate must come from the estimator, from marks already in the project,
  or from dimensions the user states. If a coordinate is missing, stop and
  ask for it (or have the estimator pick it in Plumb desktop). Never guess a
  corner, scale, or price.
- **Never copy credentials.** PLUMB_DB (absolute path to the project
  database file) and PLUMB_TOKEN (one-hour grant issued from Plumb desktop
  Project menu, Agent access) go only in the MCP client's environment.
  Never put either in tool arguments, prompts, notes, files, commits, or
  logs. The server is started as bun desktop/mcp.mjs with no CLI
  arguments; stdout carries JSON-RPC only (frames up to 4 MiB).
- **Validate, then user review, then apply.** validate_action is a dry run
  on a draft copy; it is not approval. Show the user the exact action, the
  hand-computed expected quantity, the current revision, and the
  request_id, and wait for assent before every apply_action.
- **One project, one grant.** Every tool is scoped to the granted project.
  The optional project_id argument is a guard: if present it must match
  the grant or the call is denied. Cross-project access is never allowed.
- **Read-only freezes are absolute.** If any bid option is accepted, the
  whole project is read-only for agents (rates, geometry, tax, scale
  included), even on an edit grant. Locked projects and locked conditions
  likewise reject writes. Route those changes to Plumb desktop.

## Model in one page

- **Coordinates** are raw sheet units: finite numbers with
  0 <= x <= sheet.width and 0 <= y <= sheet.height. Viewport zoom is
  irrelevant; never send screen or viewport coordinates.
- **Scale** converts drawing units to project units (quantity =
  geometry × scale, area uses scale squared). Project unit is ft or m
  only, chosen before sheets/conditions/marks exist; it cannot be changed
  afterward. Lengths report in ft/m, areas in ft²/m², volumes in ft³/m³,
  counts in ea.
- **Conditions** (kind: line, area, count, attachment) price and group
  marks of the same kind. A mark whose kind differs from its condition is
  rejected, and a measured condition cannot change kind.
- **Bids**: mark bid 0 is base scope; a nonzero id is that alternate or
  change order. Read filters: bid omitted = all bids, 0 = base only,
  999999999 = base plus accepted bids, a specific id = only that bid.
- **Money** is integer cents in the engine. In condition actions, rate
  fields are dollar strings ("2.50"); in inspect_project and
  read_estimate results they are cents (250, 310800). Confusing the two
  is a 100× error.
- **Repeats multiply**: quantity is scaled by mark.repeat × sheet.repeat.
  Check both before concluding a quantity doubled by accident.

## Workflow

### 1. Inspect before touching anything

Call inspect_project with {}. Record rev, unit, locked, markup, tax, each
sheet's id, width, height, ppi, scale, verified, and repeat, each
condition's id, kind, rates, waste, basis, hidden, locked, and each bid's
accepted state. If locked is true or any bid is accepted, writes are
closed: report that and switch to read-only audit.

### 2. Verify scale before measuring

A sheet with scale 0 measures nothing (missing scale, quantity 0). A
verified sheet can never be recalibrated by an agent. For an unverified
sheet, calibrate from a known distance between two raw points the user
confirms on the drawing. Two-point form, sent as the action inside
validate_action or apply_action arguments:

    {"op": "scale", "sheet": 1,
     "points": [{"x": 200, "y": 200}, {"x": 700, "y": 200}],
     "fields": {"distance": "25"}}

Here ratio = distance / span = 25 / 500 = 0.05 project units per drawing
unit. The span needs two distinct points at least 0.01 units apart, and
the ratio must be in (0, 100]. Alternatives: fields {"scale": "0.05"}
sets the ratio directly; fields {"preset": "48"} derives it from the
sheet's ppi and a printed scale (rejected when ppi is 0). Agents may
never send fields.verified — that is policy-denied. After an agent
calibration the sheet stays unverified; a human must check it against a
known dimension and verify it in Plumb desktop. Until then every estimate
carries an "unverified calibration" issue. Never report unverified
numbers as verified dimensions.

### 3. Reuse or create conditions deliberately

Prefer existing conditions from inspect_project. To create one, send a
condition action with id omitted (or 0) and all of name, kind, and a
#RRGGBB color; unnamed or miscolored conditions fail validation:

    {"op": "condition", "fields": {
      "name": "Sealed concrete", "kind": "area", "color": "#168e77",
      "layer": "Finishes", "code": "03 30", "waste": "5",
      "material": "2.50", "labor": "1.50", "basis": "primary"}}

Field semantics (all numbers travel as strings): material, labor, sub
are dollars per quantity unit (0 to 1000000; negatives fail). waste is a
percent applied only to the material order quantity. height, width,
depth are extra dimensions in project units: a line's area is
length × height; an area's volume is area × depth; a count's area is
width × height. slope is a dimensionless rise-over-run; length and area
are multiplied by sqrt(1 + slope²). basis selects which dimension is
priced: primary (line→length, area→area, count→count), length, area,
volume, or count. To edit rates later, send op condition with the id and
only the changed fields, for example fields {"labor": "1.75"} — omitted
fields keep their values. Never invent a rate: leave it 0 and flag the
condition as unpriced for the estimator.

### 4. Draft marks with validate_action

Send every candidate action to validate_action first. A valid result has
valid true, policy_denied false, error "", and counts showing the draft
state (counts are unchanged on failure, because failed edits never
replace the saved project). Geometry rules enforced by the real engine:

- **Line** (draw, line condition): at least 2 points, ordered along the
  path; consecutive points must differ (under 1e-6 units apart fails).
  Length is the sum of segment lengths × scale × slope factor.
- **Area** (draw, area condition): a simple polygon of 3+ points,
  **unclosed** (do not repeat the first point), no repeated vertices, no
  crossing or backtracking edges. A bowtie fails. Area is polygon area ×
  scale² × slope factor, minus holes; its reported length is the
  perimeter plus hole perimeters.
- **Count** (counts): 1–500 single points in one atomic batch — one bad
  point rejects the whole batch. The condition must be a visible, unlocked
  count condition. MCP counts only the points you supply; symbol
  self-matching is a desktop tool, so dedupe coordinates yourself. For
  swing doors, verify each swing and place one point midway between the
  jambs on the hinge wall face. Do not count tags or the two wall faces
  as separate openings. Flag conflicts between printed and drawn sizes.
- **Arc** (arc, line condition): exactly 3 points along the curve, in
  order (start, on-arc, end), distinct and non-collinear. **Circle**
  (circle, area condition): exactly 2 points, [center, pointOnEdge].
  Both store editable vertices.
- **Hole** (backout): appends one hole polygon to an area mark by id. The
  hole must lie strictly inside, touching nothing: no boundary contact,
  no crossing, no overlap with sibling holes.
- **Opening** (draw, attachment condition): one point, parent set to the
  host mark id, fields {"deduct": "yes", ...}. The host is measured once
  with the opening subtracted; the attachment's own condition prices the
  separate work. Dimensions live on the condition, not the mark: line
  hosts need width > 0; area hosts need width > 0 and height > 0 —
  without them the deduction is silently 0 with a warning. Choose exactly
  one mechanism per opening: a backout hole **or** a deducting attachment,
  never both, or the area is subtracted twice.

Useful edits (all take id for one mark or ids for up to 100):

| Op | Payload essentials | Caution |
| --- | --- | --- |
| move | points [{"x": dx, "y": dy}] is a delta | Attachments and holes move with the host |
| vertices | points are new absolute vertices | The same geometry is written to **every** target — single-target unless identical copies are intended |
| duplicate | optional delta point (default 12, 12), optional dest sheet | Raw offset; distance is **not** preserved across different scales |
| reassign | condition of the same kind | Kind mismatch or locked target fails |
| split | line: one pick point; area: two cut-line points | Pick must not land on an endpoint; cut must not cross a hole |
| simplify | ids only | Removes collinear/consecutive-duplicate points only |
| assign | fields subset of area, text, repeat, deduct ("yes"/"no") | repeat is a positive integer string |
| transform | fields with angle (degrees), scale (positive), and/or flip ("horizontal"/"vertical") | Rotate, then scale, then flip about the common bounding-box centre, holes and attachments included; one sheet and bid scope only |
| place-assembly | ids from one scaled source sheet, sheet = destination, points[0] = new top-left of the selection bounding box | Preserves physical size across scales (sourceScale / destScale) and copies attached openings independently |
| link-assembly | same inputs, optionally fields.area for the destination | Source edits propagate. Before editing originals, inspect placements and show the user all affected sheets and bid areas. Never edit a linked copy directly. |
| location | fields.path, e.g. "East / Level 2 / Kitchen" | Creates an empty bid area. Moving whole branches and detaching linked groups require a desktop operator. |
| add-view | sheet and fields.name, optional fields.zoom, fields.pan_x and fields.pan_y as strings | Save a new detail view for the estimator. Inspect existing views first. Do not replace or delete them. |
| layer / visibility | fields {"layer": ..., "hidden": "yes"/"no"} / op visibility with id | Hiding never removes cost; hidden conditions reject new draws/counts |
| sheet | metadata fields (name, repeat, rotation, alignment, image adjustment) | asset is operator-only; repeat multiplies every quantity on the sheet |
| bid | create with id omitted; fields {"name": ..., "kind": "alternate"/"change"} | accepted is operator-only; creating a bid never accepts it |
| project | fields subset of name, client, number, estimator, due, notes, markup, tax | status, locked, and unit (once content exists) are rejected for agents |

Common mark fields on draw: fields.area (also supported by counts; filter
by a parent to include its subareas, or by a complete leaf path for just
that room), fields.text, fields.repeat, fields.deduct,
fields.target, plus top-level bid and parent.

### 4b. Preview a multi-sheet takeoff without saving

preview_takeoff dry-runs a structured takeoff over 1–12 distinct verified
sheets (up to 500 marks) with desk.full_takeoff and returns a draft report
for a bid (default 0) without changing the saved revision:

    {"bid": 0, "sheets": [{"sheet": 1,
      "items": [
        {"kind": "area", "condition": "Paving",
         "points": [{"x": 1, "y": 2}, {"x": 40, "y": 2}, {"x": 40, "y": 30}],
         "holes": [[{"x": 10, "y": 10}, {"x": 15, "y": 10}, {"x": 15, "y": 15}]],
         "area": "North"},
        {"kind": "count", "condition": "Bollard",
         "points": [{"x": 5, "y": 5}, {"x": 25, "y": 5}]}],
      "issues": ["Verify drain"]}]}

Rules:

- **condition is a name, not an id.** Existing conditions are matched by
  trimmed, case-insensitive name and must be visible, unlocked, unambiguous
  and the same kind; a new name creates an unpriced condition in the draft
  preview only. Report new unpriced conditions to the estimator and set
  rates later through review and apply_action.
- kinds are area, line and count. Area accepts optional holes (rings of
  points) and area (the bid location string). Use 3–128 points for an area,
  2–128 for a line and 1–500 for a count, up to 32 holes per area and 20,000 vertices
  per preview. Count items expand their points to one count per point.
  Unknown fields are rejected at every level, including sheet issues
  (up to 20 per sheet, 60 total, single-line).
- Every sheet must exist and be verified; pass distinct sheet ids. The
  result's rev is the unchanged saved revision, applied is always false,
  and summary, counts and report describe the draft preview; error is
  non-empty when validation rejects the draft, including locked projects
  and projects with an accepted bid.
- preview_takeoff never saves anything, returns no artwork, leaves grants
  unchanged, and makes no external calls. Use validate_action and
  apply_action, after user review, to persist the real marks.

### 5. Get explicit user review

Present: the action JSON exactly as validated, the expected quantity with
its arithmetic (for example 800 × 600 units × 0.05² = 1200 ft²), the
current rev, and the proposed request_id. Wait for the user to assent to
that action on that revision. validate_action returning valid true only
proves the engine accepts the shape; it says nothing about whether the
points are the right corners of the right room.

### 6. Apply once, idempotently

Apply with optimistic concurrency and an idempotency key. Arguments:

    {"expected_rev": 9, "request_id": "ex01-10-rail",
     "action": {"op": "draw", "sheet": 1, "condition": 3,
       "points": [{"x": 240, "y": 760}, {"x": 240, "y": 320}],
       "fields": {"area": "Workshop"}}}

Rules that keep retries safe:

- expected_rev must equal the current revision (minimum 1); request_id
  is 1–256 bytes with no control characters, unique per logical operation.
- Send the **identical** action object that passed validation and review.
  Any change — even a moved point — is a new action: re-validate,
  re-review, new request_id.
- Success returns the new rev (old + 1), replayed false, and counts. It
  does **not** return new mark ids; read them back with inspect_marks.
- If a reply is lost or ambiguous, resend the exact same call with the
  same request_id **and the same original expected_rev**. The server
  returns replayed true at the original revision without applying twice.
- Reusing a request_id with a different payload or revision fails with an
  idempotency fingerprint error. Never reuse an id for different work.
- A stale expected_rev fails with "Stale revision: expected N, current M".
  Re-inspect, re-validate, and re-review against the new revision; do not
  blindly bump the number.

### 7. Confirm against the estimate

After each apply (or each small group), call inspect_marks with filters
(sheet, condition, bid, area, kind; offset/limit paginate, limit max
500) and read_estimate (sheet 0 = all sheets, bid 0 = base). Compare each
reading's qty/unit with your hand calculation, then check report.issues:
unpriced conditions, empty conditions, unverified sheets, and per-mark
warnings such as missing scale or invalid polygon. A mismatch is a
finding to resolve with the user, not a number to overwrite by hand.

Pricing the engine applies (verify, do not recompute differently): order
quantity = qty × (1 + waste/100); material cost uses the order quantity,
labor and sub use the measured quantity; markup is a percent of subtotal;
tax is a percent of subtotal + markup. Totals are integer cents.

## Worked example (fictional, verified end to end)

Fictional sheet F101 - Workshop, 2000 × 1400 drawing units, unit ft,
seeded at revision 1 with no conditions. Known dimension supplied by the
estimator: raw (200, 200) to (700, 200) is 25 ft. The operator set markup
10% and tax 8% (op project, fields {"markup": "10", "tax": "8"}, revision
2). Four conditions were created exactly as in step 3's pattern
(revisions 3–6): 2 Sealed concrete (area, waste 5%, material "2.50",
labor "1.50"), 3 Steel handrail (line, material "18", labor "12"), 4
Handrail gap (attachment, width "3", basis count, labor "90"), 5 LED
high-bay (count, material "85", labor "40"). Scale calibration as in
step 2 set scale 0.05 (revision 7); the sheet correctly remained
unverified.

Each mark then went validate, review, apply (revisions in brackets):

- Floor area [8]: {"op": "draw", "sheet": 1, "condition": 2, "points":
  [{"x":200,"y":200},{"x":1000,"y":200},{"x":1000,"y":800},{"x":200,"y":800}],
  "fields": {"area": "Workshop"}} gives mark 6. Hand check: 800 × 600
  units = 40 × 30 ft = 1200 ft².
- Column hole [9]: {"op": "backout", "id": 6, "points":
  [{"x":520,"y":440},{"x":600,"y":440},{"x":600,"y":520},{"x":520,"y":520}]}.
  Hole: 80 × 80 units = 4 × 4 ft = 16 ft². Net floor: 1184 ft².
- Handrail [10]: the line in step 6 gives mark 7. Hand check: 440 units ×
  0.05 = 22 ft gross.
- Gate opening [11]: {"op": "draw", "sheet": 1, "condition": 4, "parent": 7,
  "points": [{"x": 240, "y": 540}], "fields": {"deduct": "yes", "text":
  "Gate opening"}} gives mark 8. The 3 ft opening (condition width) is
  deducted once from the handrail: 22 − 3 = 19 ft priced, plus 1 ea of
  gap labor.
- Fixtures [12]: {"op": "counts", "sheet": 1, "condition": 5, "points":
  [{"x":350,"y":300},{"x":650,"y":300},{"x":350,"y":650},{"x":650,"y":650}]}
  gives marks 9–12, quantity 4 ea. An exact retry of this apply returned
  replayed true at revision 12 with no duplicate marks.

Ids above are what that seeded project returned; in real work always read
ids and revisions from inspect_project/inspect_marks, never assume them.
Final read_estimate (base scope): Sealed concrete qty 1184 ft², order
1243.2, material $3,108.00, labor $1,776.00; Steel handrail qty 19 ft,
material $342.00, labor $228.00; Handrail gap qty 1 ea, labor $90.00; LED
high-bay qty 4 ea, material $340.00, labor $160.00. Subtotal $6,044.00
(604400 cents), markup $604.40, tax $531.87 on subtotal + markup, total
$7,180.27 (718027 cents). The only issue was the expected "unverified
calibration" — a desktop verification step, not an agent setting. A
tile_layout check of the floor at 1 × 1 ft tiles returned whole 1184,
cut 0, area 1184 (the grid-aligned hole needs no cuts), confirming the
hole is inside the area and not double-counted.

## Operator-only work (send the user to Plumb desktop)

Imports and asset writes (add-sheet, sheet asset, replace-sheet,
share-scale), scale verification (verified) and editing verified scales,
bid acceptance and project status, locking/unlocking projects and
conditions, destructive and lifecycle ops (delete, archive, restore,
purge), sharing/joining/syncing, grant management, costly processing
(ocr, render, rasterize, export — use the export_csv tool instead), and
join-paths (policy-denied for agents; join lines in the desktop). An
agent apply_action for any of these is rejected before it touches the
project.

## Stop conditions

Stop and report — revision, tool, and the engine's error text verbatim
(no tokens or database paths) — when any of these occur:

- Stale revision, idempotency fingerprint conflict, cross-project or
  scope denial, or JSON-RPC -32001 (grant expired/revoked; ask the user
  to issue a fresh grant in Plumb desktop; never retry with another
  credential).
- policy_denied true or valid false from validate_action, a locked
  project/condition, or an accepted bid freezing writes.
- Missing or uncertain coordinates, known distances, dimensions, or
  rates; a quantity that disagrees with the hand calculation beyond
  rounding; warnings such as missing scale, invalid polygon, or
  deductions exceeding the host.
- Any request to verify scale, accept a bid, delete work, or import a
  sheet through MCP.

State what was applied (revision, request ids), what remains undone, and
what the user must confirm in Plumb desktop. Unapplied drafts change
nothing: failed validation and failed applies leave the saved project
unchanged.
