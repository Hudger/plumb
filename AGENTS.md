# Plumb

Plumb is a local-first desktop app for construction takeoff and estimating.
In a Hudger checkout, also follow the [workspace guide](../AGENTS.md).
A standalone checkout must build using only public dependencies.

## Setup and checks

- Read [README.md](README.md) and [DESIGN.md](DESIGN.md). Use Blood 0.0.26,
  Clang, wasm-ld, the native UI dependencies and Bun 1.4.2. Run
  `blood pkg fetch` and `bun install --frozen-lockfile`.
- `blood check`, `blood lint` and `blood test --engine native` check the Blood
  workspace. Use `bun run build` before `bun test tests` so the real WebAssembly
  engine and sample assets are available to the integration tests.
- `bun run start` launches the native desktop. `bun run test:desktop` exercises
  the UI with disposable user data and writes `target/qa/*.png`. Linux uses
  headless GPU capture. Also run `bun scripts/launch.mjs --smoke` under Xvfb
  or a display to verify the real window.
- Run `gh workflow run native-desktop.yml --ref <branch>` for native Windows
  and macOS journeys. The manual run shares a pinned Blood WebAssembly build,
  not a user profile. Check the per-platform screenshots, journey logs and
  `packaged.txt` for the extracted portable archive smoke test.
- The desktop test runs the full takeoff with a loopback endpoint. With
  explicit permission for up to six live model calls on synthetic plans,
  run `bun scripts/check-takeoff.mjs --send-synthetic` after building.
  Never give the model the expected totals or control points.
- For bundles run `bun run build --release` and follow
  [packaging](docs/packaging.md). Never commit build outputs or local data.
- `bun site/build.mjs` renders the Blood Web showcase into `target/site/`.
  Check its tour and install links at desktop and phone widths. Only those
  public assets belong on the `plumb-site` Worker at `plumb.hudger.com`.
  Keep the downloadable trade projects, PDFs and workbooks generated from
  `site/detail.blood`. Restore each fictional project in a disposable profile
  and reconcile its report with the page before publishing new examples.
  Use `bunx wrangler@4.177.0 deploy --dry-run` to check the deployment.

## Code boundaries

- `plan/` owns documents, validation, geometry, units, pricing, actions and
  reports. Apply mutations through `plan.apply`. Preserve real scale when
  moving between sheets. Money uses integer cents. Test geometry against
  independently computed results and verify failed edits leave state intact.
  Keep workbook formula caches and printable estimates tied to the same
  report. Check rate changes in a real spreadsheet reader after formula edits.
- `native/` owns the Blood UI windows, forms, gestures and native Loom bindings.
  The editor owns mutations. Review windows use independent cameras and image
  handles. Render only the saved revision; release images on their owning window.
  Keep the `loom_draft/` profile and native tokens in sync. Treat the helper's
  validated SQLite revision as authoritative. Never apply a model draft without
  review or draw against a stale sheet image. Disclose the selected base sheets
  and request limit before sending. Require review of every selected drawing
  before one revision-checked save. Offline room tracing stays local.
- `desk/` owns the overlay, model context, proposal validation, `render` and
  `agent` WebAssembly exports and MCP policy. `desk/survey_flow.blood` owns
  full takeoff consent, sheet selection, model requests, checks, retries and
  review receipts. `desktop/survey.mjs` relays effects to the dialog, raster
  and transport bindings. Never send the local state to a provider or let a
  model choose the next effect. `platform/` contains decoding,
  projection and engine bindings. Never load remote UI code.
- `desktop/` owns the private Bun helper, SQLite transactions, grants, stdio and
  optional assistant process. Use `tests/` with disposable profiles. Preserve
  immutable history and asset isolation. Reject stale revisions and recheck
  grant scope inside writes. Never log credentials or grant tokens. Keep
  chat activity local: only role and text belong in provider history.
- Document new operations in [the MCP contract](docs/agents.md). Test UI and
  agent results against the same document. Keep imports, grants, destructive
  actions, approval and external model consent under human control.
- `assets/` holds the original fictional [sample drawings](docs/sample.md).
  Use only synthetic projects in tests and screenshots. Regenerate images
  through the desktop tests, not by editing pixels in the screenshots.
