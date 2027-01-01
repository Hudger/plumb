# Packaging Plumb

`bun run package` turns the already-built native Plumb app into a
self-contained directory bundle for the current host operating system and
architecture. The script is `scripts/package.mjs`. It does not build the app,
compile Blood, sign anything, or delete existing files.

## Prerequisites

1. Install the [build prerequisites](../README.md#get-started). The packager
   requires Bun 1.4.2 on the host; it verifies the running Bun executable with
   `bun --version` and refuses any other version.
2. Run `blood pkg fetch` and `bun install --frozen-lockfile`
   so the workspace dependencies exist.
3. Run `bun run build --release`, `bun test tests` and `bun run test:desktop`.
   Packaging uses the existing build. Rebuild after editing any sources.

Packaging is **host-only**: it produces `<productName>-<platform>-<arch>` for
the machine that runs it. Cross-building another OS or architecture is not
supported because the native binary, wgpu library and Bun runtime are host
artifacts. Run the packager on each Linux, macOS and Windows machine you want
to ship to.

## Commands

    # Package the current host (platform and architecture inferred from the host)
    bun run package

    # Validate inputs and print the plan without creating or changing anything
    bun run package --dry-run

    # Explicitly assert the host target (mismatched values are an error)
    bun run package --platform linux --arch x64
    bun run package --platform darwin --arch arm64
    bun run package --platform win32 --arch x64

    # Help
    bun run package --help

`--platform` accepts `linux`, `darwin` or `win32`, and `--arch` accepts
`x64` or `arm64`. A value that differs from the current host fails instead of
silently cross-packaging. `--platform=linux` and `--platform linux` are both
accepted; unknown, duplicated or valueless flags are an error.

## Required built files

Packaging checks every file below exists, is a regular file and is non-empty.
Missing files are a fatal error listing every problem; there is no fallback to
global tools or pre-existing directories.

First-party runtime modules:

- `desktop/host.mjs`
- `desktop/estimate.mjs`
- `desktop/dialogs.mjs`
- `desktop/raster.mjs`
- `desktop/search.mjs`
- `desktop/survey.mjs` (loaded by the assistant for full takeoffs)
- `desktop/chat-host.mjs`
- `desktop/assistant.cjs`
- `desktop/catalog.cjs`
- `desktop/chat-store.cjs`
- `desktop/codex.cjs`
- `desktop/mcp.mjs`
- `desktop/share.cjs`
- `desktop/store.cjs`
- `desktop/transport.cjs`
- `platform/engine.mjs`
- `platform/scope.mjs`
- `platform/projection.mjs`
- `platform/import.mjs`

Relative imports between first-party modules are scanned as well, so a helper
imported by one of these files is required and copied automatically. Nothing
else from `desktop/` or `platform/` (such as `platform/symbols.mjs` or any
tests) is shipped.

Built assets:

- `target/Plumb` on Linux and macOS, or `target/Plumb.exe` on Windows
  (the native app binary)
- `target/plumb.wasm`
- `target/manrope.woff2`
- `target/manrope-semibold.woff2`
- `target/tools.json`
- `target/notices.txt`
- `target/sample-ground.png`
- `target/sample-revision.png`
- `target/sample-detail.png`

Other required inputs: `LICENSE`, `package.json` and `bun.lock`.

## What a run does

1. Reads `package.json` (app name from `productName`, falling back to
   `name`; exact `version`) and verifies Bun 1.4.2.
2. Resolves the host target and checks every required file.
3. On Linux, resolves `libwgpu_native.so` and its license (see
   [Linux wgpu library](#linux-wgpu-library)).
4. Checks `dist/`: if `dist/` is not a plain directory, or the target output
   directory already exists, the run fails listing the paths. Move or remove
   an old output yourself, then re-run. The packager never deletes or
   overwrites anything.
5. Creates a fresh staging directory under `target/package-staging-*` with
   `mkdtemp`.
6. Copies `package.json` and `bun.lock` into a clean `install/` directory
   inside staging and runs `bun install --frozen-lockfile --ignore-scripts`
   there with the verified Bun 1.4.2 executable. It never copies the
   checkout's `node_modules`, so leftover build-time packages
   cannot leak into a bundle. Only the runtime dependency closure is copied
   into the bundle: `@napi-rs/canvas`, `@resvg/resvg-js`, `pdfjs-dist`,
   `utif`, `pako`, and the canvas/resvg native optional packages for the host
   platform and architecture. Development-only packages such as `lucide` and
   `@fontsource/manrope` are fetched by the frozen install in
   staging but are not copied into the bundle. Licenses from those runtime
   packages are copied alongside the root `LICENSE` and
   `target/notices.txt`.
7. Assembles the complete bundle in staging, copies the host Bun 1.4.2
   executable (`bun` or `bun.exe`) and the native binary (executable mode),
   writes platform launcher metadata, and verifies the staged tree.
8. Renames the finished bundle directory into `dist/` only after assembly and
   verification succeed. Staging remains under `target/package-staging-*`
   for inspection; it is never reused or recursively deleted. If a run fails
   before publication, no `dist/` output is created.

Dry run (`--dry-run`) validates the package metadata, required files, Bun
version, Linux wgpu inputs and output conflicts, prints the planned files and
target, and creates nothing.

## Outputs and launch

The manual **Native desktop journeys** workflow builds unsigned development
archives for testing. It extracts each archive on its target host, launches
the bundled runtime and checks for a rendered drawing before uploading a
`portable-` artifact. These artifacts expire after 14 days. Unpack the
outer artifact first, then extract the enclosed `.tar.gz` or `.zip`. Keep
the entire bundle together and use the launcher below.

| Host | Output | Launcher | App root |
| --- | --- | --- | --- |
| Linux | `dist/Plumb-linux-x64/` | `plumb` | bundle directory |
| macOS | `dist/Plumb-darwin-arm64/Plumb.app/` | `Plumb.app/Contents/MacOS/Plumb` | `Plumb.app/Contents/Resources/plumb/` |
| Windows | `dist/Plumb-win32-x64/` | `plumb.cmd` | bundle directory |

(Use `arm64` or `x64` as appropriate for the host.)

Layout inside the app root:

- `Plumb` / `Plumb.exe` — native Blood app binary from `target/`
- `bun` / `bun.exe` — bundled Bun 1.4.2 runtime
- `desktop/`, `platform/` — first-party runtime modules
- `target/` — `plumb.wasm`, both Manrope weights, `tools.json`, `notices.txt` and the
  `sample-*.png` drawings
- `node_modules/` — runtime packages from the frozen install
- `LICENSE` and `licenses/` — project and third-party license files
- Linux only: `lib/libwgpu_native.so` and `licenses/wgpu-native.txt`
- macOS only, inside `Plumb.app/Contents`: `Info.plist` and the launcher in
  `MacOS/`

The native app expects its **working directory** to be the app root, where
`desktop/host.mjs`, `target/` and `node_modules/` live, and needs
**`PLUMB_BUN`** set to the **absolute path** of the bundled Bun executable.
The launchers do both:

- Linux `plumb` resolves its own directory, sets `PLUMB_BUN="$ROOT/bun"`,
  prepends `$ROOT/lib` to `LD_LIBRARY_PATH`, changes to `$ROOT` and
  `exec`s `$ROOT/Plumb`.
- macOS `Plumb.app/Contents/MacOS/Plumb` resolves
  `../Resources/plumb`, sets `PLUMB_BUN` to its bundled `bun`, changes to
  that app root and `exec`s `Plumb`.
- Windows `plumb.cmd` canonicalizes `%~dp0` to an absolute
  `PLUMB_ROOT`, sets `PLUMB_BUN=%PLUMB_ROOT%\bun.exe`, changes drive and
  directory with `cd /d`, and runs `Plumb.exe` with the original arguments.
  Launch through `plumb.cmd` so the working directory and `PLUMB_BUN` are
  set; running `Plumb.exe` directly does not set them.

All launchers fail clearly if their native binary or bundled Bun is missing;
they never fall back to a system `bun` or another install.

## Linux wgpu library

The Linux native binary links against `libwgpu_native.so`. Packaging includes
the shared library as `lib/libwgpu_native.so` so the bundle is self-contained,
and the launcher puts `lib/` first on `LD_LIBRARY_PATH` (the native binary's
compiled RUNPATH may still point at a build machine path).

Resolution order:

1. `PLUMB_WGPU_LIB` (absolute path to `libwgpu_native.so`) if set.
2. The `libwgpu_native.so` path reported by `ldd target/Plumb`.
3. Common system locations (`~/.local/lib`,
   `/usr/local/lib`, `/usr/lib` and Linux multiarch directories).

If no library is found, packaging fails with instructions instead of producing
a Linux bundle without it. To obtain one, install or build wgpu-native
v29.0.1.1 (the version currently used by the Blood UI dependency), for
example by extracting the release shared library for your architecture, then
pass it explicitly:

    PLUMB_WGPU_LIB=/absolute/path/to/libwgpu_native.so bun run package

License lookup checks `PLUMB_WGPU_LICENSE`, then `LICENSE`, `LICENSE.txt`,
`LICENSE.md` or `COPYING` beside the shared library and in nearby
`wgpu-native/` or `wgpu-native-meta/` directories. If no license file is
present, the bundle includes the pinned [wgpu-native MIT license](https://github.com/gfx-rs/wgpu-native/blob/v29.0.1.1/LICENSE.MIT)
from `docs/licenses/wgpu-native.txt`. The [Bun 1.4.2 notice](https://github.com/oven-sh/bun/blob/bun-v1.4.2/LICENSE.md)
from `docs/licenses/bun.md` is copied for all hosts.

## Safety properties

- Host-only output; no network downloads of additional runtimes.
- No overwrite, ever: preflight and pre-publication existence checks; the
  final rename only targets a path checked to be absent.
- No deletion or cleanup of existing files, `dist/`, staging directories or
  the checkout's `node_modules`.
- Frozen install happens in a fresh clean staging directory, not in the
  checkout. Only allowlisted first-party files, built assets and runtime
  packages are copied into the bundle; stale modules from
  a developer's `node_modules` are never shipped.
- The native binary, Bun executable, frozen lockfile and required runtime
  packages are all required; missing inputs fail with a clear error.
- No signing, credentials or secrets are read or written.

## Risks and notes

- Bundles are unsigned: macOS Gatekeeper and Windows SmartScreen will warn on
  first launch. Signing and notarization are not configured.
- The bundled Bun executable is copied from the running host Bun 1.4.2
  binary; packaging checks the version before copying.
- macOS app bundles contain a shell launcher rather than a signed Mach-O
  bundle executable, so code signing would need to cover the launcher and
  the native binary/JSON layout carefully.
- Cross-built bundles, installers, DMGs and archives are not produced by this
  script. Verify each bundle on its target platform before distributing.
- A multi-run failure leaves any earlier completed output in `dist/` and a
  fresh staging tree in `target/`; re-running after fixing the cause will
  refuse to overwrite existing output until you move it aside yourself.
