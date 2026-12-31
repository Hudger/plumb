# Plumb

Plumb is a local-first desktop app for construction takeoff and estimating.
In a Hudger checkout, also follow the [workspace guide](../AGENTS.md).
A standalone checkout must build using only public dependencies.

## Setup and checks

- Read [README.md](README.md) and [DESIGN.md](DESIGN.md). Use Blood 0.0.26,
  Clang, wasm-ld and Node.js 24 or newer. Run `blood pkg fetch` and `npm ci`.
- `blood check`, `blood lint` and `blood test --engine native` check the Blood
  workspace. Use `npm run build` before `npm test` so the real WebAssembly
  engine and sample assets are available to the integration tests.
- `npm start` launches the desktop. `npm run test:desktop` exercises the UI
  with disposable user data. Set `PLUMB_SCREENSHOTS` to a directory to capture
  the journey. On headless Linux use Xvfb with a 1680×1100 or larger display.
- Run `gh workflow run native-desktop.yml --ref <branch>` for native Windows
  and macOS journeys. The manual run shares a pinned Blood WebAssembly build,
  not a user profile. Check the per-platform screenshots and journey logs.
- For bundles run `npm run build -- --release` and follow
  [packaging](docs/packaging.md). Never commit build outputs or local data.
- `node site/build.mjs` renders the Blood Web showcase into `target/site/`.
  Check its tour and install links at desktop and phone widths. Only those
  public assets belong on the `plumb-site` Worker at `plumb.hudger.com`.
  Use `npx wrangler@4.177.0 deploy --dry-run` to check the deployment.

## Code boundaries

- `plan/` owns documents, validation, geometry, units, pricing, actions and
  reports. Apply mutations through `plan.apply`. Preserve real scale when
  moving between sheets. Money uses integer cents. Test geometry against
  independently computed results and verify failed edits leave state intact.
- `desk/` owns Blood Web views, the `render` and `agent` WebAssembly exports
  and MCP policy. `loom_draft/` contains desktop components and the pinned
  style profile. Keep drawing coordinates independent of viewport transforms.
- `platform/` binds the DOM, gestures, raster rendering, PDF decoding and
  WebAssembly. Never load remote UI code. Escape user data at render boundaries.
- `desktop/` owns the sandboxed host, SQLite transactions, grants, stdio and
  optional assistant process. Use `tests/` with disposable profiles. Preserve
  immutable history and asset isolation. Reject stale revisions and recheck
  grant scope inside writes. Never log credentials or grant tokens.
- Document new operations in [the MCP contract](docs/agents.md). Test UI and
  agent results against the same document. Keep imports, grants, destructive
  actions, approval and external model consent under human control.
- `assets/` holds the original fictional [sample drawings](docs/sample.md).
  Use only synthetic projects in tests and screenshots. Regenerate images
  through the desktop tests, not by editing pixels in the screenshots.
