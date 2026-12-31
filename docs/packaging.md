# Packaging Plumb

`npm run package` turns the already-built app assets into unsigned
Electron bundles in `dist/` using `@electron/packager` (pinned in
`package.json` devDependencies, with Electron 45.8.3). The script is
`scripts/package.mjs`; this file describes how to run it and what it
does and does not do.

## Prerequisites

1. Install the [build prerequisites](../README.md#get-started), including
   Node.js 24 or newer. Run `blood pkg fetch` and `npm ci`.
2. Run `npm run build -- --release`, `npm test` and `npm run test:desktop`.
   Packaging uses the existing build. Rebuild after editing any sources.

### Required built files (allowlist)

Staging copies exactly these files, nothing else:

- `desktop/main.cjs`
- `desktop/preload.cjs`
- `desktop/store.cjs`
- `desktop/share.cjs`
- `desktop/mcp.mjs`
- `platform/engine.mjs`
- `platform/projection.mjs`
- `target/index.html`
- `target/app.mjs`
- `target/app.css`
- `target/plumb.wasm`
- `target/manrope.woff2`
- `target/pdf.worker.min.mjs`
- `target/sample-ground.png`
- `target/sample-revision.png`
- `target/sample-detail.png`
- `target/notices.txt`

No sources, build scripts, adapters, tests, credentials, or other
`target/` output are copied. The staged `package.json` is generated
from the root one (name, productName, version, description, license)
with `"main": "desktop/main.cjs"` and no scripts or dependencies; the
root `package.json` must already set that `main`, and packaging checks
it before doing anything.

## Commands

    # Host platform and architecture (defaults inferred from the host)
    npm run package

    # One explicit target
    npm run package -- --platform linux --arch x64
    npm run package -- --platform darwin --arch arm64
    npm run package -- --platform win32 --arch x64

    # All three platforms, one architecture
    npm run package -- --platform all --arch x64

    # All three platforms, both architectures (6 bundles)
    npm run package -- --platform all

    # Validate and print the plan without creating or changing anything
    npm run package -- --platform linux --arch x64 --dry-run

    # Help
    npm run package -- --help

`--platform` accepts `linux`, `darwin`, `win32`, or `all`.
`--arch` accepts `x64` or `arm64` (Electron 45.8.3 publishes both for
all three platforms). `--platform=linux` and `--platform linux` are
both accepted; unknown, duplicated, or valueless flags are an error.
With no `--platform` the host platform is used, and with no `--arch`
the host architecture (or, for `--platform all`, both architectures).

## What a run does

1. Reads the root `package.json` (app name from `productName`, here
   `Plumb`; version; `main` must be `desktop/main.cjs`).
2. Resolves the Electron version from the installed
   `node_modules/electron/package.json` (exact `45.8.3`), falling back
   to an exact declared dependency. Run `npm ci` if neither is found.
3. Checks every allowlisted file exists, is a regular file, and is
   non-empty.
4. Checks `dist/`: if `dist/` is not a plain directory, or any target
   output directory already exists, the run fails listing the paths.
   Move or remove those yourself, then re-run.
5. Creates a fresh staging directory with `mkdtemp` under `target/`
   (named `target/package-staging-*`), copies the allowlisted files
   preserving layout, writes the generated `package.json`, and verifies
   the staged tree contains exactly those files and no links.
6. For each target, in order, calls `@electron/packager` with:
   `dir` = staging directory, `out` = `dist/`, `overwrite: false`,
   `prune: false`, `asar: false`, `junk: true`,
   `derefSymlinks: true`, and the pinned `electronVersion`. Files are
   shipped unarchived so the on-disk layout inside the bundle matches
   the layout the app expects for its custom protocol and worker/wasm
   loading. Each output is re-checked for existence immediately before
   its target is packaged, and the returned paths must lie in `dist/`.
7. Leaves the staging directory under `target/package-staging-*`
   for inspection. On failure, targets already
   finished stay in `dist/` and later targets are not attempted.

Dry run (`--dry-run`) stops after step 4 and prints the resolved
targets, expected output paths, and Electron version. It creates
nothing.

## Outputs

One directory per target under `dist/`:

| Command flags | Output directory |
| --- | --- |
| `--platform linux --arch x64` | `dist/Plumb-linux-x64/` |
| `--platform linux --arch arm64` | `dist/Plumb-linux-arm64/` |
| `--platform darwin --arch x64` | `dist/Plumb-darwin-x64/Plumb.app/` |
| `--platform darwin --arch arm64` | `dist/Plumb-darwin-arm64/Plumb.app/` |
| `--platform win32 --arch x64` | `dist/Plumb-win32-x64/Plumb.exe` (inside the directory) |
| `--platform win32 --arch arm64` | `dist/Plumb-win32-arm64/Plumb.exe` (inside the directory) |

Inside each bundle the app sits under `resources/app/` (macOS:
`Plumb.app/Contents/Resources/app/`) with the layout above:
`package.json`, `desktop/`, `platform/engine.mjs`, and `target/`.

## Safety properties

- No overwrite, ever: `overwrite: false` plus preflight and
  per-target existence checks. The script never deletes, empties, or
  replaces anything in `dist/` or any other pre-existing directory.
- Each run leaves a fresh allowlisted staging tree in
  `target/package-staging-*` for inspection. It is never reused.
- Allowlist staging only: no globbing of the repo or of `target/`, so
  unrelated build output and private files cannot leak into a bundle.
- No network setup beyond what the packager itself needs (below), no
  signing identities, no credentials read or written.

## Risks and notes

- Unsigned bundles: no code signing or notarization is configured for
  any platform, so macOS Gatekeeper and Windows SmartScreen will warn
  on first launch. Signing darwin bundles would additionally require
  running on a macOS host with a suitable identity.
- First run per target downloads the matching Electron 45.8.3 bundle
  through the packager download cache; cross-packaging
  (`--platform all`) therefore needs network access on first use, or a
  pre-seeded cache. Subsequent runs reuse the cache.
- Cross-built bundles are not launch-tested by this script. Verify
  each produced bundle on its own platform before distributing.
- `asar: false` keeps app files as plain files inside the bundle.
  That is deliberate for the current file-serving design, but it means
  the shipped files are directly readable in the bundle.
- No installer, DMG, or archive is produced: `dist/` contains the raw
  packager output directories only.
- If a multi-target run fails partway, earlier targets remain in
  `dist/`. Re-running the same command will then fail on those
  existing outputs; move them aside yourself before retrying, or run
  the remaining targets individually.
