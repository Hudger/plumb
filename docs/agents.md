# Plumb MCP Agent Server

Plumb exposes a scoped, stdio Model Context Protocol (MCP) server built on Blood's official `mcp` package (`desk/agent.blood`) and a thin Node.js adapter (`desktop/mcp.mjs`).

Blood handles project scope, action policy, validation, takeoff calculations and MCP messages. The SQLite host checks the grant and revision inside each write transaction. The MCP process does not forward grant secrets to WebAssembly.

## Startup and configuration

In Plumb, open **Project menu → Agent access**. Copy the database path, choose
read or edit access and put the one-time token in your MCP client’s secret store.
Grants expire after one hour. Revoke them in the same dialog. Project access
includes project notes, pricing and marks, but not the image data. This is
a local process: anyone with direct access to the database file already has
access to its contents. Protect the file with operating-system permissions.

Build the app, then configure a stdio client with Node.js 24 or newer,
`desktop/mcp.mjs` as its script and the two environment variables below.
Do not include the token in command-line arguments or commit client config.

```sh
# PLUMB_DB and PLUMB_TOKEN are supplied through your client environment.
node desktop/mcp.mjs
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
- Returns: `{ project_id, rev, name, client, number, due, estimator, notes, status, unit, locked, markup, tax, counts, sheets, conditions, bids, access }`
- Side effects: none.

### `inspect_marks` (read-only)

Returns paginated marks for the granted project.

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

Exports the filtered takeoff estimate via `plan.report` and `plan.export_csv`.

- Inputs: `{ project_id?: string, sheet?: u64, bid?: u64, area?: string }`
- Returns: `{ project_id, rev, sheet, bid, area, csv }`
- Side effects: none.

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
- `sheet` (metadata and alignment, including a one-based `fields.position` in the plan set; **not** `asset`)
- `scale` (calibrate unverified sheets; **not** `verified`, and cannot edit already verified sheets)
- `draw`, `move`, `vertices`, `duplicate`, `reassign`, `split`, `simplify`, `backout`, `assign` (bounded to `ids.len() <= 100` and `points.len() <= 4096`)
- `counts`: `sheet`, `condition`, optional `bid`, and 1–500 `points`. Adds one count per point in one revision. Preview before applying.
- `arc`: `sheet`, line `condition`, optional `bid` and three points along the arc in order. `circle`: same, with an area condition, center and radius endpoint. Both create editable vertices.
- `layer`: `fields.layer` names a group of conditions. `fields.hidden` is `"yes"` to hide them or `"no"` to show them. Visibility does not remove costs.
- `place-assembly`: `ids` of up to 100 measurements on one calibrated source sheet, destination `sheet`, and one point in `points` for the new top-left corner. Copies include attached openings and preserve physical dimensions.

Rejected via agents (operator-only in Plumb desktop):

| Category | Rejected operation / field | Operator-only alternative |
|---|---|---|
| Destructive | `delete`, `delete-project`, `archive`, `unarchive`, `restore`, `purge` | Open the project in Plumb desktop to delete marks or archive/restore projects. |
| Imports / asset writes | `add-sheet`, `sheet.fields.asset`, `import`, `upload`, `asset` | Import PDF, TIFF, PNG, or JPEG plans in Plumb desktop. |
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
node --test tests/mcp.test.mjs
```

Tests verify bridge contract behavior against real SQLite stores and, when `target/plumb.wasm` exports `agent`, full end-to-end stdio JSON-RPC workflows (handshake, discovery, project inspection, marks filtering, estimate reading, CSV export, dry-run validation, write apply, idempotent retry, fingerprint conflict, stale revision, read-only denial, revocation, cross-project isolation, and operator-only rejections).
