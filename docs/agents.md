# Plumb MCP Agent Server

Plumb exposes a scoped, stdio Model Context Protocol (MCP) server built on Blood's official `mcp` package (`desk/agent.blood`) and a thin Bun adapter (`desktop/mcp.mjs`).

Blood handles project scope, action policy, validation, takeoff calculations and MCP messages. The SQLite host checks the grant and revision inside each write transaction. The MCP process does not forward grant secrets to WebAssembly.

## Startup and configuration

In Plumb, open **File → Agent access**. Copy the database path, choose
read or edit access and put the one-time token in your MCP client’s secret store.
Grants expire after one hour. Revoke them in the same dialog. Project access
includes project notes, pricing and marks, but not the image data. This is
a local process: anyone with direct access to the database file already has
access to its contents. Protect the file with operating-system permissions.

Build the app, then configure a stdio client with Bun 1.4.2,
`desktop/mcp.mjs` as its script and the two environment variables below.
Do not include the token in command-line arguments or commit client config.

```sh
# PLUMB_DB and PLUMB_TOKEN are supplied through your client environment.
bun desktop/mcp.mjs
```

- `PLUMB_DB` must be an absolute path to an existing regular SQLite file (symlinks, directories, relative paths, and `:memory:` are rejected).
- `PLUMB_TOKEN` must be a valid, unexpired, unrevoked project grant issued from Plumb desktop.
- No CLI arguments are accepted.
- No debug logs, tokens, or database paths are written to stdout or stderr.
- stdout carries only newline-delimited JSON-RPC messages (maximum inbound frame size: 4 MiB).

The server validates the grant at startup and again on every inbound message, read, receipt check, and save. When a grant is revoked or expires mid-session, subsequent requests receive JSON-RPC error `-32001` (`Unauthorized: invalid, expired, or revoked grant`).

## Supported protocol versions

Powered by Blood `pkg/mcp` (`mcp.Session`):

- Modern stateless era: `2026-07-28` (`server/discover` and per-request `_meta`)
- Handshake era: `2025-11-25` and `2025-06-18` (`initialize` and `notifications/initialized`)

Because each WebAssembly call runs in a fresh isolated instance, the host forwards only non-secret session lifecycle metadata (`phase`, `version`, `client_name`, `client_version`, `saw_modern`) between calls, and Blood replays the session state into `mcp.Session`.

## Tools

All tools are scoped to the single project bound to `PLUMB_TOKEN`. Every tool accepts an optional `project_id` guard; if provided and it does not match the grant's project, the call is denied.

### `inspect_project` (read-only)

Inspects project metadata, counts, sheet summaries (without image data URLs), conditions, bids, and grant scope.

- Inputs: `{ project_id?: string }`
- Returns: `{ project_id, rev, name, client, number, due, estimator, notes, status, unit, locked, markup, tax, counts, sheets, conditions, bids, locations, placements, views, access }`. Locations include empty and inferred parent paths. Each linked placement has `id`, source `roots`, `sourceSheet`, `destSheet`, `originX`, `originY`, `anchorX`, `anchorY` and an optional destination `area` override. Each saved view contains `id`, `name`, `sheet`, `zoom`, `pan_x` and `pan_y`. Personal back/forward history and open review windows are not exposed.
- Side effects: none.

### `inspect_marks` (read-only)

Returns paginated marks for the granted project.

`link` and `source` are zero on ordinary marks. On a linked copy, `link`
is its placement ID and `source` is the corresponding original mark ID.
Inspect all placements before changing an original. Physical copies already
contribute to the estimate. Do not multiply the total by the placement count.

- Inputs: `{ project_id?: string, sheet?: u64, condition?: u64, bid?: u64, area?: string, kind?: string, offset?: u64, limit?: 1..500 }`
  - `sheet`: `0` (default) includes all sheets.
  - `condition`: `0` (default) includes all conditions.
  - `bid`: omit for all bids, `0` for base scope only, `999999999` for base plus accepted bids, or a specific bid ID.
  - `limit`: defaults to `100`, capped at `500`.
- Returns: `{ project_id, rev, total, offset, limit, marks }`
- Side effects: none.

### `read_estimate` (read-only)

Computes takeoff quantities and pricing with `plan.report(project, sheet, bid, area)`.

- Inputs: `{ project_id?: string, sheet?: u64, bid?: u64, area?: string }`
  - `sheet`: `0` for all sheets.
  - `bid`: `0` for base scope, `999999999` for base plus accepted bids.
- Returns: `{ project_id, rev, sheet, bid, area, unit, report }`
- Side effects: none.

### `export_csv` (read-only)

Exports the filtered takeoff estimate via `plan.delivery_report` and `plan.export_csv`.
Both CSV and workbook exports omit unused conditions and their warnings.
In all four tools that filter by `area`, a named path includes all its
descendants. `East / 1` includes `East / 1 / Bath` but not `East / 10`.
Only space-slash-space separates levels. Use up to three levels and
240 UTF-8 bytes total. Omit the filter to include unassigned work.
An unknown sheet or bid, or a named location with no measured items in
that scope, returns a tool error rather than a blank quote.

- Inputs: `{ project_id?: string, sheet?: u64, bid?: u64, area?: string }`
- Returns: `{ project_id, rev, sheet, bid, area, csv }`
- Side effects: none.

### `export_workbook` (read-only)

Builds an editable SpreadsheetML 2003 workbook from the same filtered report
as the native estimate. The returned XML is a snapshot, not a live link.

- Inputs: `{ project_id?: string, sheet?: u64, bid?: u64, area?: string }`.
  Omitted sheet selects all sheets. Omitted bid selects base work. Use
  `999999999` for base plus accepted options.
- Returns: `{ project_id, rev, scope, xml }`. The client can save `xml` as a
  UTF-8 `.xml` spreadsheet. Keep `rev` with the handoff and check the active
  revision before using the totals.
- Errors: a missing sheet or bid, invalid arguments or a project guard that
  doesn't match the grant. No artwork, directory selection or path input.
- Side effects: none. Neither producing a workbook nor changing its cells
  updates Plumb. For printable totals use **Export → Itemized estimate**
  on the desktop; the server never controls a print or save dialog.

### `tile_layout` (read-only)

Lays out a rectangular tile grid over one area mark with `plan.tile_layout(project, action)` and returns the cells that cover the mark. The agent builds that action from the typed inputs below: the mark is `action.id`, and `width`, `height`, `offsetX`, and `offsetY` are passed as the action fields of the same names.

- Inputs: `{ project_id?: string, mark_id: u64, width: f64, height: f64, offset_x?: f64, offset_y?: f64 }`
  - `mark_id`: the area mark to tile.
  - `width` / `height`: tile size in project units; both must be positive.
  - `offset_x` / `offset_y`: grid offset in project units from the mark's bounding-box minimum. Both default to `0`.
- Returns: `{ project_id, rev, mark_id, width, height, offset_x, offset_y, layout }` where `layout` is `{ error, whole, cut, area, cells }`.
  - `whole` / `cut`: counts of tiles lying wholly inside the mark and tiles cut by its boundary or openings.
  - `area`: net tiled surface in square project units, with openings subtracted.
  - `cells`: `{ x, y, w, h, cut }` rectangles in raw sheet coordinates (not viewport coordinates), so they line up with mark points.
  - On failure `layout.error` is non-empty and `whole`, `cut`, `area`, and `cells` are cleared. Failures include a missing or non-area mark, a non-positive tile size, a sheet without a valid scale, a pitched area (condition `slope` other than `0`), and invalid or overly complex polygons.
  - Repetition duplicates, slope correction, and material waste are not applied; callers apply those factors themselves.
- Side effects: none. Available to read-only grants and after a bid is accepted, like the other read-only tools.

### `preview_takeoff` (read-only dry run)

Builds a draft multi-sheet takeoff with `desk.full_takeoff(project, bid, raw)`
without saving. The tool wraps the `sheets` array as `{"sheets":[...]}` and
passes it to the shared takeoff validator.

- Inputs: `{ project_id?: string, bid?: u64, sheets: Sheet[] }`
  - `bid`: optional bid option id; omitted defaults to `0` (base scope).
  - `sheets`: 1–12 entries for distinct verified sheets; up to 500 marks in the preview.
    - `sheet`: sheet id.
    - `items`: marks for that sheet.
      - `kind`: `"area"`, `"line"` or `"count"`.
      - `condition`: condition **name** (not a numeric id). Existing conditions are matched by trimmed name (case-insensitive) and must be visible, unlocked, unambiguous and the same kind; new names create unpriced conditions in the draft preview only.
      - `points`: `{ x, y }` points in raw sheet coordinates. Areas need 3–128 points, lines 2–128 points and counts 1–500 points.
      - `holes` (optional, area): up to 32 hole rings, each an array of 3–128 `{ x, y }` points.
      - `area` (optional): bid area location string.
    - `issues` (optional): up to 20 single-line strings per sheet (60 total), carried with the sheet in the draft preview.
  - Count items expand their points to one count per point. The engine also caps the preview at 20,000 geometry vertices.
  - Unknown fields are rejected at every level.
- Returns: `{ project_id, rev, bid, applied, error, summary, counts, report }`
  - `rev` is the unchanged saved revision and `applied` is always `false`.
  - `summary` is the engine summary of the proposed marks and before/after price.
  - On success, `counts` and `report` describe the draft preview for `bid` across all sheets (`plan.report(..., sheet=0, bid, "")`); on a proposal validation error they describe the unchanged project and `error` is non-empty.
- Errors: unknown arguments, invalid top-level types, project guard mismatches and grant failures are JSON-RPC tool errors. Proposal validation failures (locked project or accepted bid, unknown or unverified sheets, duplicate sheets, invalid geometry, conflicting condition names and kinds, and preview limits) return a structured result with a non-empty `error` and `applied: false`.
- Side effects: none. `preview_takeoff` never saves a revision, never returns sheet artwork, leaves grants unchanged, makes no external calls, and requires no write grant.

### `validate_action` (read-only dry run)

Checks an action against the Blood agent policy and runs `plan.apply` on a draft copy without persisting.

- Inputs: `{ project_id?: string, action: Action }`
- Returns: `{ project_id, rev, op, valid, policy_denied, error, counts }`
- Side effects: none.

### `apply_action` (write, optimistic concurrency + idempotent)

Applies an allowed non-destructive takeoff action to the granted project and commits atomically via `store.agentSave`.

- Inputs: `{ project_id?: string, expected_rev: u64 (>= 1), request_id: string (1..256 bytes, no control chars), action: Action }`
- Returns: `{ project_id, rev, op, request_id, replayed, counts }`
- Side effects:
  - Appends an immutable revision attributed to `agent:<grantId>`.
  - Stores an immutable idempotency receipt keyed by `(project_id, grant_id, request_id)`.
- Retry safety and concurrency:
  - Blood builds a canonical representation of `(tool, project_id, expected_rev, action)` with sorted `fields` keys and normalized `-0.0`. The host computes its SHA-256 hex digest.
  - Repeating the exact call with the same `request_id` returns the saved `{ project_id, rev, op, request_id, replayed: true, counts }` without reapplying the action.
  - Reusing `request_id` with different arguments or a different `expected_rev` fails with `Idempotency key reused with different fingerprint`.
  - If `expected_rev` does not match the current database revision (and no matching receipt exists), the write fails with `Stale revision`.
  - Writes require a grant issued with `write: true`.

## Allowed vs. operator-only actions

Once any bid option is accepted, the entire project is **read-only for agents**,
including base work, geometry, rates, tax and calibration. Even an existing
editing grant cannot change the approved price. The desktop operator can
still make changes. A receipt replay confirms a prior write without saving
again.

Permitted agent action `op` values before acceptance (subject to `plan.apply` validation and project locks):

- `project` (metadata, unit before content, markup, tax; **not** `status` or `locked`)
- `bid` (create/edit unaccepted options; **not** `accepted`, and cannot edit already accepted options)
- `condition` (create/edit unlocked conditions; **not** `locked`)
- `visibility` (toggle condition visibility)
- `sheet` (metadata, alignment, and image adjustment; **not** `asset`). Supported fields: `name`, `folder`, `repeat`, `rotation`, `overlay`, `dx`, `dy`, `angle`, `zoom`, a one-based `position` in the plan set, and the image fields `deskew` (degrees, within 15), `brightness` (25-200), `contrast` (25-300), `mirrorX`, `mirrorY`, `invert`, and `bitonal` (`"yes"` enables the flag; any other value, such as `"no"`, disables it). Sheet summaries in `inspect_project` do not include these image-adjustment fields.
- `scale` (calibrate unverified sheets; **not** `verified`, and cannot edit already verified sheets)
- `draw`, `move`, `vertices`, `duplicate`, `reassign`, `split`, `simplify`, `backout`, `assign` (bounded to `ids.len() <= 100` and `points.len() <= 4096`)
- `counts`: `sheet`, `condition`, optional `bid`, and 1–500 `points`. Adds one count per point in one revision. Preview before applying.
- `arc`: `sheet`, line `condition`, optional `bid` and three points along the arc in order. `circle`: same, with an area condition, center and radius endpoint. Both create editable vertices.
- `layer`: `fields.layer` names a group of conditions. Blank layers belong to `General`. Use `fields.hidden` `"yes"` to hide a layer or `"no"` to show it. Alternatively set `fields.mode` to `"only"` to isolate one existing layer, or `"all"` to show every layer. Visibility does not remove costs.
- `location`: `fields.path` creates a named bid area even without marks. Use `fields.area` on `draw`, `counts` or `assign` to put marks in a branch.
- `add-view`: supply `sheet` and a new `fields.name` (1–80 UTF-8 bytes, single line). Optional strings `fields.zoom` (0.1–64, default 1), `fields.pan_x` and `fields.pan_y` (sheet units relative to center, default 0, absolute limit 50000) set the camera. A project can hold up to 200 views. Creating a view does not navigate the desktop.
- `place-assembly`: `ids` of up to 100 measurements on one calibrated source sheet, destination `sheet`, and one point in `points` for the new top-left corner. Copies include attached openings and preserve physical dimensions. Supply `fields.area` to override source locations.
- `link-assembly`: same arguments, but changes to the source measurements or sheet scales propagate to all linked repeats. A destination area override stays local to the repeat. Recursive links, direct edits to derived marks and changes that would put any copy outside its drawing are rejected atomically. The first link upgrades the project document to version 2. A single-sheet exchange without its source keeps detached geometry.
- `transform`: `ids` of up to 100 marks on one sheet and bid scope, with `fields.angle` (degrees), `fields.scale` (a positive factor), and/or `fields.flip` (`"horizontal"` or `"vertical"`); at least one non-empty field is required. The mark or marks rotate, then scale, then flip about the centre of their common bounding box, including holes and attached openings. Locked, hidden, out-of-sheet, and unsupported results are rejected without changes.

Rejected via agents (operator-only in Plumb desktop):

| Category | Rejected operation / field | Operator-only alternative |
|---|---|---|
| Destructive | `join-paths`, `delete`, `delete-project`, `archive`, `unarchive`, `restore`, `purge` | Open the project in Plumb desktop to join paths, delete marks or archive/restore projects. |
| Group changes | `detach-assembly`, `move-location` | Select a linked copy and detach the group, or move an area and its descendants from Bid areas. Both require confirmation. |
| Saved views | `remove-view`, `add-view` with an existing name | Use More → Saved views and history to confirm replacement or removal. |
| Imports / asset writes | `add-sheet`, `sheet.fields.asset`, `import`, `upload`, `asset` | Import PDF, TIFF, PNG, or JPEG plans in Plumb desktop. |
| Sheet preparation | `replace-sheet`, `share-scale` | Replace a sheet's artwork (keeping or remapping its marks and requiring fresh scale verification) and copy a calibrated scale to other sheets in Plumb desktop. `tile_layout` and `inspect_project` never return sheet artwork. |
| Sharing / joins | `share`, `join`, `fork`, `sync`, `exchange` | Share a project, join or fork a shared copy, sync a shared project, and prepare sheet packages in Plumb desktop. |
| Locking | `lock`, `unlock`, `freeze`, `project.fields.locked`, `condition.fields.locked` | Lock or unlock projects and conditions from Plumb desktop. |
| Approvals / sign-off | `bid.fields.accepted`, editing an accepted bid, `scale.fields.verified`, editing a verified sheet scale, `project.fields.status`, `approve`, `accept`, `reject`, `verify` | Review and approve bids, scale verification, and project status in Plumb desktop. |
| Grant management | `grant`, `issue`, `revoke`, `token` | Issue and revoke scoped agent tokens in Plumb desktop. |
| Costly processing | `ocr`, `render`, `rasterize`, `export` | Run imports/processing in Plumb desktop; use `export_csv` to read the takeoff CSV. |

## Host-WASM bridge contract

`desk/entry.blood` exports `@export("agent")` calling `desk.agent(input: [u8]) -> str` via `engine(bytes)(data, 'agent')`.

Request `kind`:

1. `"message"`: `{ kind: "message", message, session, access }`
   - Returns `{ kind: "done", outputs, session }` or `{ kind: "need_project", session, check_receipt, request_id, expected_rev, fingerprint_input }`.
2. `"execute"`: `{ kind: "execute", message, session, access, project_id, rev, project?, replay, host_error }`
   - Returns `{ kind: "done", outputs, session }` or `{ kind: "commit", session, expected_rev, request_id, fingerprint_input, project }`.
3. `"finalize"`: `{ kind: "finalize", message, session, access, project_id, rev, project?, replay, host_error }`
   - Returns `{ kind: "done", outputs, session }`.

## Testing

Run the MCP test suite with:

```sh
bun test tests/mcp.test.mjs tests/mcp-layout.test.mjs
```

Tests verify bridge contract behavior against real SQLite stores and, when `target/plumb.wasm` exports `agent`, full end-to-end stdio JSON-RPC workflows (handshake, discovery, project inspection, marks filtering, estimate reading, CSV export, tile layout, multi-sheet `preview_takeoff` dry runs with unchanged revisions and grant isolation, dry-run validation, write apply, idempotent retry, fingerprint conflict, stale revision, read-only denial, revocation, cross-project isolation, and operator-only rejections).
