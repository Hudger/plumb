#!/usr/bin/env bun
// Package the already-built Plumb native app into a self-contained directory
// bundle for the current host OS and architecture.
//
// This script never builds the app. It validates the built files, installs the
// runtime node_modules with a frozen Bun install in a fresh staging directory
// under target/, assembles a fresh output directory, and only then moves it
// into dist/. Existing outputs are never overwritten and nothing is deleted.

import { spawnSync } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BUN_VERSION = '1.4.2';
export const PLATFORMS = Object.freeze(['linux', 'darwin', 'win32']);
export const ARCHES = Object.freeze(['x64', 'arm64']);
export const TARGET_DIRNAME = 'target';
export const DIST_DIRNAME = 'dist';
export const STAGING_PREFIX = 'package-staging-';

// First-party runtime modules. Relative imports between these files are
// discovered too, so a new helper imported by the host is included without
// shipping unused sources or tests.
export const FIRST_PARTY_FILES = Object.freeze([
  'desktop/host.mjs',
  'desktop/estimate.mjs',
  'desktop/dialogs.mjs',
  'desktop/raster.mjs',
  'desktop/search.mjs',
  'desktop/chat-host.mjs',
  'desktop/assistant.cjs',
  'desktop/catalog.cjs',
  'desktop/chat-store.cjs',
  'desktop/codex.cjs',
  'desktop/mcp.mjs',
  'desktop/share.cjs',
  'desktop/store.cjs',
  'desktop/transport.cjs',
  'platform/engine.mjs',
  'platform/scope.mjs',
  'platform/projection.mjs',
  'platform/import.mjs',
]);

export const TARGET_ASSETS = Object.freeze([
  'target/plumb.wasm',
  'target/manrope.woff2',
  'target/manrope-semibold.woff2',
  'target/tools.json',
  'target/notices.txt',
  'target/sample-ground.png',
  'target/sample-revision.png',
  'target/sample-detail.png',
]);

export const USAGE = [
  'Usage: bun scripts/package.mjs [--platform <host>] [--arch <host>] [--dry-run]',
  '',
  '  --platform linux|darwin|win32   Must match the current host platform.',
  '  --arch x64|arm64                Must match the current host architecture.',
  '  --dry-run                       Validate inputs and print the plan; create nothing.',
  '  --help                          Show this help.',
  '',
  'Build the app first (this script does not build):',
  '  bun run build --release',
  '  bun run package',
  '',
  'The bundle is written to dist/<productName>-<platform>-<arch>/. Existing',
  'outputs are a hard error and are never overwritten. Packaging is host-only:',
  'run it on each target OS/architecture to produce that platform bundle.',
].join('\n');

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const APP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

function usageError(message) {
  return new Error(message + '\n\n' + USAGE);
}

export function parseArgs(argv = []) {
  if (!Array.isArray(argv) || argv.some((value) => typeof value !== 'string')) {
    throw usageError('arguments must be strings');
  }
  let platform;
  let arch;
  let dryRun = false;
  let help = false;
  const seen = new Set();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      help = true;
      continue;
    }
    if (token === '--dry-run') {
      if (seen.has('--dry-run')) throw usageError('--dry-run specified more than once');
      seen.add('--dry-run');
      dryRun = true;
      continue;
    }
    const match = /^(--platform|--arch)(?:=(.*))?$/.exec(token);
    if (!match) throw usageError('unknown argument: ' + token);
    const flag = match[1];
    if (seen.has(flag)) throw usageError(flag + ' specified more than once');
    seen.add(flag);
    let value = match[2];
    if (value === undefined) {
      value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw usageError(flag + ' requires a value');
      }
      i += 1;
    }
    if (flag === '--platform') {
      if (!PLATFORMS.includes(value)) {
        throw usageError('invalid --platform "' + value + '": expected ' + PLATFORMS.join('|'));
      }
      platform = value;
    } else {
      if (!ARCHES.includes(value)) {
        throw usageError('invalid --arch "' + value + '": expected ' + ARCHES.join('|'));
      }
      arch = value;
    }
  }
  return Object.freeze({ platform, arch, dryRun, help });
}

export function resolveTargets(parsed, host = { platform: process.platform, arch: process.arch }) {
  if (!PLATFORMS.includes(host.platform)) {
    throw new Error('unsupported host platform "' + host.platform + '"; expected ' + PLATFORMS.join('|'));
  }
  if (!ARCHES.includes(host.arch)) {
    throw new Error('unsupported host architecture "' + host.arch + '"; expected ' + ARCHES.join('|'));
  }
  if (parsed.platform !== undefined && parsed.platform !== host.platform) {
    throw new Error(
      'packaging is host-only: cannot build ' + parsed.platform + ' on ' + host.platform
      + '; run this script on ' + parsed.platform,
    );
  }
  if (parsed.arch !== undefined && parsed.arch !== host.arch) {
    throw new Error(
      'packaging is host-only: cannot build ' + parsed.arch + ' on ' + host.arch
      + '; run this script on an ' + parsed.arch + ' host',
    );
  }
  return Object.freeze([Object.freeze({ platform: host.platform, arch: host.arch })]);
}

export function expectedOutputDirName(appName, target) {
  return appName + '-' + target.platform + '-' + target.arch;
}

export function nativeBinarySource(platform) {
  return platform === 'win32' ? 'target/Plumb.exe' : 'target/Plumb';
}

export function bundleLayout(platform, appName) {
  if (platform === 'darwin') {
    const app = appName + '.app';
    return Object.freeze({
      platform,
      outputKind: 'app',
      appRoot: app + '/Contents/Resources/plumb',
      launcher: app + '/Contents/MacOS/' + appName,
      infoPlist: app + '/Contents/Info.plist',
      native: 'Plumb',
      bun: 'bun',
      launcherKind: 'posix',
      libDir: null,
    });
  }
  if (platform === 'win32') {
    return Object.freeze({
      platform,
      outputKind: 'directory',
      appRoot: '.',
      launcher: 'plumb.cmd',
      infoPlist: null,
      native: 'Plumb.exe',
      bun: 'bun.exe',
      launcherKind: 'cmd',
      libDir: null,
    });
  }
  return Object.freeze({
    platform,
    outputKind: 'directory',
    appRoot: '.',
    launcher: 'plumb',
    infoPlist: null,
    native: 'Plumb',
    bun: 'bun',
    launcherKind: 'posix',
    libDir: 'lib',
  });
}

export function launcherContents(platform, appName, layout = bundleLayout(platform, appName)) {
  if (layout.launcherKind === 'cmd') {
    return [
      '@echo off',
      'setlocal',
      'for %%I in ("%~dp0.") do set "PLUMB_ROOT=%%~fI"',
      'set "PLUMB_BUN=%PLUMB_ROOT%\\' + layout.bun + '"',
      'if not exist "%PLUMB_BUN%" (',
      '  echo ' + appName + ': bundled Bun runtime is missing: %PLUMB_BUN% 1>&2',
      '  exit /b 1',
      ')',
      'if not exist "%PLUMB_ROOT%\\' + layout.native + '" (',
      '  echo ' + appName + ': native app binary is missing: %PLUMB_ROOT%\\' + layout.native + ' 1>&2',
      '  exit /b 1',
      ')',
      'cd /d "%PLUMB_ROOT%"',
      '"%PLUMB_ROOT%\\' + layout.native + '" %*',
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n');
  }

  const lines = ['#!/bin/sh', 'set -eu'];
  if (platform === 'darwin') {
    lines.push(
      'MACOS=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      'ROOT=$(CDPATH= cd -- "$MACOS/../Resources/plumb" && pwd)',
    );
  } else {
    lines.push('ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)');
  }
  lines.push(
    'PLUMB_BUN="$ROOT/' + layout.bun + '"',
    'if [ ! -x "$PLUMB_BUN" ]; then',
    '  echo "' + appName + ': bundled Bun runtime is missing: $PLUMB_BUN" >&2',
    '  exit 1',
    'fi',
    'if [ ! -x "$ROOT/' + layout.native + '" ]; then',
    '  echo "' + appName + ': native app binary is missing: $ROOT/' + layout.native + '" >&2',
    '  exit 1',
    'fi',
    'export PLUMB_BUN',
  );
  if (layout.libDir) {
    lines.push(
      'LD_LIBRARY_PATH="$ROOT/' + layout.libDir + '${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"',
      'export LD_LIBRARY_PATH',
    );
  }
  lines.push('cd "$ROOT"', 'exec "$ROOT/' + layout.native + '" "$@"', '');
  return lines.join('\n');
}

export function infoPlistContents(appName, version) {
  const xml = (value) => String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>en</string>',
    '  <key>CFBundleExecutable</key>',
    '  <string>' + xml(appName) + '</string>',
    '  <key>CFBundleIdentifier</key>',
    '  <string>com.hudger.plumb</string>',
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    '  <string>' + xml(appName) + '</string>',
    '  <key>CFBundleDisplayName</key>',
    '  <string>' + xml(appName) + '</string>',
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    '  <string>' + xml(version) + '</string>',
    '  <key>CFBundleVersion</key>',
    '  <string>' + xml(version) + '</string>',
    '  <key>LSMinimumSystemVersion</key>',
    '  <string>11.0</string>',
    '  <key>NSHighResolutionCapable</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export async function readRootPackage(rootDir) {
  const packagePath = path.join(rootDir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(await readFile(packagePath, 'utf8'));
  } catch (error) {
    throw new Error('cannot read ' + packagePath + ': ' + error.message);
  }
  if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new Error(packagePath + ' must contain a JSON object');
  }
  if (typeof pkg.version !== 'string' || !VERSION_PATTERN.test(pkg.version)) {
    throw new Error(packagePath + ' must set an exact "version" such as "0.1.0"');
  }
  const appName = typeof pkg.productName === 'string' && pkg.productName.trim() !== ''
    ? pkg.productName.trim()
    : pkg.name;
  if (typeof appName !== 'string' || !APP_NAME_PATTERN.test(appName)) {
    throw new Error(packagePath + ' must set "productName" (or "name") to a plain app name such as "Plumb"');
  }
  return { pkg, appName };
}

export async function checkRequiredFiles(rootDir, files) {
  const problems = [];
  for (const relative of files) {
    const absolute = path.join(rootDir, relative);
    let info;
    try {
      info = await stat(absolute);
    } catch {
      problems.push(relative + ' is missing');
      continue;
    }
    if (!info.isFile()) problems.push(relative + ' is not a regular file');
    else if (info.size === 0) problems.push(relative + ' is empty');
  }
  return problems;
}

function scanRelativeImports(text) {
  if (typeof Bun !== 'undefined' && typeof Bun.Transpiler === 'function') {
    return new Bun.Transpiler({ loader: 'js' }).scanImports(text)
      .map((entry) => entry.path)
      .filter((specifier) => typeof specifier === 'string' && specifier.startsWith('.'));
  }
  const found = [];
  const pattern = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](\.\.?\/[^'"]+)['"]/g;
  let match;
  while ((match = pattern.exec(text)) !== null) found.push(match[1]);
  return found;
}

async function resolveRelativeModule(rootDir, importer, specifier) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier));
  const candidates = path.posix.extname(base)
    ? [base]
    : [base + '.mjs', base + '.cjs', base + '.js', base + '/index.mjs', base + '/index.cjs', base + '/index.js'];
  if (!base.startsWith('desktop/') && !base.startsWith('platform/')) {
    throw new Error(importer + ' imports outside desktop/ or platform/: ' + specifier);
  }
  for (const candidate of candidates) {
    try {
      const info = await stat(path.join(rootDir, candidate));
      if (info.isFile()) return candidate;
    } catch {
      // Try the next extension.
    }
  }
  throw new Error(importer + ' imports missing first-party module: ' + specifier);
}

export async function discoverFirstPartyFiles(rootDir) {
  const files = new Set(FIRST_PARTY_FILES);
  const queue = [...FIRST_PARTY_FILES];
  const scanned = new Set();
  while (queue.length > 0) {
    const relative = queue.shift();
    if (scanned.has(relative)) continue;
    scanned.add(relative);
    let text;
    try {
      text = await readFile(path.join(rootDir, relative), 'utf8');
    } catch (error) {
      throw new Error('cannot read first-party module ' + relative + ': ' + error.message);
    }
    for (const specifier of scanRelativeImports(text)) {
      const resolved = await resolveRelativeModule(rootDir, relative, specifier);
      if (!files.has(resolved)) {
        files.add(resolved);
        queue.push(resolved);
      }
    }
  }
  return Object.freeze([...files].sort());
}

export function detectLibc() {
  try {
    const report = typeof process.report?.getReport === 'function' ? process.report.getReport() : null;
    return report?.header?.glibcVersionRuntime ? 'gnu' : 'musl';
  } catch {
    return 'gnu';
  }
}

export function runtimePackages(target, libc = target.platform === 'linux' ? detectLibc() : '') {
  const packages = [
    '@napi-rs/canvas',
    '@resvg/resvg-js',
    'pdfjs-dist',
    'utif',
    'pako',
  ];
  if (target.platform === 'linux') {
    packages.push(
      '@napi-rs/canvas-linux-' + target.arch + '-' + libc,
      '@resvg/resvg-js-linux-' + target.arch + '-' + libc,
    );
  } else if (target.platform === 'darwin') {
    packages.push(
      '@napi-rs/canvas-darwin-' + target.arch,
      '@resvg/resvg-js-darwin-' + target.arch,
    );
  } else if (target.platform === 'win32') {
    packages.push(
      '@napi-rs/canvas-win32-' + target.arch + '-msvc',
      '@resvg/resvg-js-win32-' + target.arch + '-msvc',
    );
  }
  return Object.freeze(packages);
}

export function verifyBun(bunPath) {
  let info;
  try {
    info = spawnSync(bunPath, ['--version'], { encoding: 'utf8' });
  } catch (error) {
    throw new Error('cannot run Bun at ' + bunPath + ': ' + error.message);
  }
  if (info.error) throw new Error('cannot run Bun at ' + bunPath + ': ' + info.error.message);
  if (info.status !== 0) {
    throw new Error('cannot determine Bun version from ' + bunPath + ' (exit ' + info.status + ')');
  }
  const version = (info.stdout || '').trim();
  if (version !== BUN_VERSION) {
    throw new Error('packaging requires Bun ' + BUN_VERSION + ', but ' + bunPath + ' reports ' + JSON.stringify(version));
  }
  return version;
}

export async function findOutputConflicts(rootDir, appName, targets) {
  const distDir = path.join(rootDir, DIST_DIRNAME);
  const conflicts = [];
  try {
    const info = await lstat(distDir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      conflicts.push(distDir + ' exists and is not a plain directory');
      return conflicts;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const target of targets) {
    const outputDir = path.join(distDir, expectedOutputDirName(appName, target));
    try {
      await lstat(outputDir);
      conflicts.push(outputDir);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return conflicts;
}

function uniqueExisting(paths) {
  const seen = new Set();
  const out = [];
  for (const entry of paths) {
    if (typeof entry !== 'string' || entry === '') continue;
    const absolute = path.resolve(entry);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    out.push(absolute);
  }
  return out;
}

export async function resolveWgpu(rootDir, target, options = {}) {
  if (target.platform !== 'linux') return null;
  const env = options.env ?? process.env;
  const nativeAbs = path.join(rootDir, nativeBinarySource(target.platform));
  const candidates = [];
  if (typeof options.wgpuLib === 'string') candidates.push(options.wgpuLib);
  if (typeof env.PLUMB_WGPU_LIB === 'string') candidates.push(env.PLUMB_WGPU_LIB);
  try {
    const linked = spawnSync('ldd', [nativeAbs], { encoding: 'utf8' });
    if (linked && typeof linked.stdout === 'string') {
      for (const line of linked.stdout.split(/\r?\n/)) {
        const match = /libwgpu_native\.so\s*=>\s*(\S+)/.exec(line);
        if (match) candidates.push(match[1]);
      }
    }
  } catch {
    // ldd is best-effort; PLUMB_WGPU_LIB remains authoritative.
  }
  candidates.push(
    '/usr/local/lib/libwgpu_native.so',
    '/usr/lib/libwgpu_native.so',
    '/usr/lib/x86_64-linux-gnu/libwgpu_native.so',
    '/usr/lib/aarch64-linux-gnu/libwgpu_native.so',
  );
  let libPath = null;
  for (const candidate of uniqueExisting(candidates)) {
    try {
      const info = await stat(candidate);
      if (info.isFile() && info.size > 0) {
        libPath = candidate;
        break;
      }
    } catch {
      // Try the next location.
    }
  }
  if (!libPath) {
    throw new Error(
      'Linux bundle requires libwgpu_native.so; install wgpu-native v29.0.1.1 or set '
      + 'PLUMB_WGPU_LIB=/absolute/path/to/libwgpu_native.so (see docs/packaging.md#linux-wgpu-library)',
    );
  }

  const licenseCandidates = [];
  if (typeof options.wgpuLicense === 'string') licenseCandidates.push(options.wgpuLicense);
  if (typeof env.PLUMB_WGPU_LICENSE === 'string') licenseCandidates.push(env.PLUMB_WGPU_LICENSE);
  const libDir = path.dirname(libPath);
  for (const name of ['LICENSE', 'LICENSE.txt', 'LICENSE.md', 'COPYING']) {
    licenseCandidates.push(path.join(libDir, name));
    licenseCandidates.push(path.join(libDir, '..', name));
    licenseCandidates.push(path.join(libDir, '..', 'wgpu-native', name));
    licenseCandidates.push(path.join(libDir, '..', 'wgpu-native-meta', name));
  }
  let licensePath = null;
  for (const candidate of uniqueExisting(licenseCandidates)) {
    try {
      const info = await stat(candidate);
      if (info.isFile() && info.size > 0) {
        licensePath = candidate;
        break;
      }
    } catch {
      // Try the next location.
    }
  }
  const licenseSource = licensePath ?? path.join(rootDir, 'docs/licenses/wgpu-native.txt');
  const licenseText = await readFile(licenseSource, 'utf8');
  return Object.freeze({ libPath, licenseText, licenseSource });
}

async function copyFileInto(src, dest, mode) {
  await mkdir(path.dirname(dest), { recursive: true });
  await copyFile(src, dest);
  if (mode !== undefined) await chmod(dest, mode);
}

async function writeFileInto(dest, content, mode) {
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, content, { encoding: 'utf8', flag: 'wx' });
  if (mode !== undefined) await chmod(dest, mode);
}

async function copyTree(srcDir, destDir) {
  const entries = await readdir(srcDir, { withFileTypes: true });
  await mkdir(destDir, { recursive: true });
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    const info = await lstat(src);
    if (info.isSymbolicLink()) {
      throw new Error('refusing to copy symbolic link from node_modules: ' + src);
    }
    if (info.isDirectory()) {
      await copyTree(src, dest);
    } else if (info.isFile()) {
      await copyFile(src, dest);
      await chmod(dest, info.mode & 0o777);
    } else {
      throw new Error('refusing to copy non-regular entry from node_modules: ' + src);
    }
  }
}

export async function runFrozenInstall({ stagingDir, rootDir, bunPath, log }) {
  const installDir = path.join(stagingDir, 'install');
  await mkdir(installDir, { recursive: true });
  await copyFileInto(path.join(rootDir, 'package.json'), path.join(installDir, 'package.json'));
  await copyFileInto(path.join(rootDir, 'bun.lock'), path.join(installDir, 'bun.lock'));
  log('package: frozen bun install in clean staging ' + installDir);
  const result = spawnSync(bunPath, ['install', '--frozen-lockfile', '--ignore-scripts'], {
    cwd: installDir,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error('frozen bun install failed to start: ' + result.error.message);
  }
  if (result.status !== 0) {
    const detail = ((result.stderr || '') + '\n' + (result.stdout || '')).trim().slice(-4000);
    throw new Error('frozen bun install failed (exit ' + result.status + '): ' + detail);
  }
  const nodeModules = path.join(installDir, 'node_modules');
  let info;
  try {
    info = await stat(nodeModules);
  } catch {
    throw new Error('frozen bun install did not create ' + nodeModules);
  }
  if (!info.isDirectory()) throw new Error(nodeModules + ' is not a directory');
  return installDir;
}

function packageDir(nodeModulesDir, packageName) {
  return path.join(nodeModulesDir, ...packageName.split('/'));
}

async function copyRuntimePackages({ installDir, appRootAbs, packages }) {
  const sourceModules = path.join(installDir, 'node_modules');
  for (const packageName of packages) {
    const source = packageDir(sourceModules, packageName);
    let info;
    try {
      info = await stat(source);
    } catch {
      throw new Error('frozen bun install did not provide required runtime package ' + packageName);
    }
    if (!info.isDirectory()) throw new Error('required runtime package ' + packageName + ' is not a directory');
    const manifest = path.join(source, 'package.json');
    try {
      const manifestInfo = await stat(manifest);
      if (!manifestInfo.isFile() || manifestInfo.size === 0) throw new Error('invalid package.json');
    } catch {
      throw new Error('required runtime package ' + packageName + ' has no package.json');
    }
    await copyTree(source, packageDir(path.join(appRootAbs, 'node_modules'), packageName));
  }
}

async function copyLicenses({ rootDir, installDir, appRootAbs, packages, wgpu }) {
  await copyFileInto(path.join(rootDir, 'docs/licenses/bun.md'), path.join(appRootAbs, 'licenses/bun.md'));
  await copyFileInto(
    path.join(rootDir, 'LICENSE'),
    path.join(appRootAbs, 'LICENSE'),
  );
  await copyFileInto(
    path.join(rootDir, 'LICENSE'),
    path.join(appRootAbs, 'licenses', 'Plumb-LICENSE.txt'),
  );
  const sourceModules = path.join(installDir, 'node_modules');
  for (const packageName of packages) {
    const dir = packageDir(sourceModules, packageName);
    for (const name of ['LICENSE', 'LICENSE.txt', 'LICENSE.md', 'COPYING']) {
      let info;
      try {
        info = await stat(path.join(dir, name));
      } catch {
        continue;
      }
      if (!info.isFile() || info.size === 0) continue;
      const safe = packageName.replace(/^@/, '').replace(/\//g, '-');
      await copyFileInto(
        path.join(dir, name),
        path.join(appRootAbs, 'licenses', safe + '-' + name + '.txt'),
      );
      break;
    }
  }
  if (wgpu) {
    await writeFileInto(
      path.join(appRootAbs, 'licenses', 'wgpu-native.txt'),
      wgpu.licenseText,
    );
  }
}

async function assembleBundle({
  rootDir, stagingDir, installDir, pkg, appName, target, firstPartyFiles, bunPath, wgpu, packages, log,
}) {
  const layout = bundleLayout(target.platform, appName);
  const bundleDir = path.join(stagingDir, 'bundle');
  await mkdir(bundleDir, { recursive: true });
  const appRootAbs = path.resolve(bundleDir, layout.appRoot);

  for (const relative of firstPartyFiles) {
    await copyFileInto(path.join(rootDir, relative), path.join(appRootAbs, relative));
  }
  for (const relative of TARGET_ASSETS) {
    await copyFileInto(path.join(rootDir, relative), path.join(appRootAbs, relative));
  }
  await copyFileInto(
    path.join(rootDir, nativeBinarySource(target.platform)),
    path.join(appRootAbs, layout.native),
    0o755,
  );
  await copyFileInto(
    bunPath,
    path.join(appRootAbs, layout.bun),
    0o755,
  );
  await copyRuntimePackages({ installDir, appRootAbs, packages });
  await copyLicenses({ rootDir, installDir, appRootAbs, packages, wgpu });

  if (wgpu) {
    await copyFileInto(wgpu.libPath, path.join(appRootAbs, layout.libDir, 'libwgpu_native.so'), 0o755);
  }
  const launcher = launcherContents(target.platform, appName, layout);
  await writeFileInto(path.join(bundleDir, layout.launcher), launcher, 0o755);
  if (layout.infoPlist) {
    await writeFileInto(path.join(bundleDir, layout.infoPlist), infoPlistContents(appName, pkg.version));
  }
  await verifyAssembledBundle({ bundleDir, appRootAbs, layout, target, firstPartyFiles, packages, wgpu });
  log('package: assembled ' + layout.outputKind + ' bundle in staging');
  return { bundleDir, layout };
}

export async function verifyLaunchFiles(bundleDir, appRootAbs, layout) {
  const binaries = [path.join(appRootAbs, layout.native), path.join(appRootAbs, layout.bun)];
  const launcher = path.join(bundleDir, layout.launcher);
  if (layout.platform === 'win32') {
    // Windows doesn't expose a Unix execute bit. Check both image signatures
    // and the launcher before testing the extracted app on its target host.
    for (const file of binaries) {
      const image = Bun.file(file);
      const head = Buffer.from(await image.slice(0, 64).arrayBuffer());
      if (head.length !== 64 || head.readUInt16LE(0) !== 0x5a4d) throw new Error('Invalid Windows image: ' + path.basename(file));
      const offset = head.readUInt32LE(60);
      if (offset < 64 || offset + 24 > image.size || await image.slice(offset, offset + 4).text() !== 'PE\0\0') {
        throw new Error('Missing PE header: ' + path.basename(file));
      }
    }
    if (await readFile(launcher, 'utf8') !== launcherContents('win32', 'Plumb', layout)) throw new Error('Invalid Windows launcher');
    return;
  }
  for (const executable of [...binaries, launcher]) {
    const info = await stat(executable);
    if ((info.mode & 0o111) === 0) {
      throw new Error('assembled bundle executable bit is missing on ' + path.relative(bundleDir, executable));
    }
  }
}

async function verifyAssembledBundle({ bundleDir, appRootAbs, layout, target, firstPartyFiles, packages, wgpu }) {
  const required = [
    path.join(appRootAbs, layout.native),
    path.join(appRootAbs, layout.bun),
    path.join(appRootAbs, 'LICENSE'),
    path.join(bundleDir, layout.launcher),
    ...firstPartyFiles.map((relative) => path.join(appRootAbs, relative)),
    ...TARGET_ASSETS.map((relative) => path.join(appRootAbs, relative)),
    ...packages.map((name) => path.join(appRootAbs, 'node_modules', ...name.split('/'), 'package.json')),
  ];
  if (layout.infoPlist) required.push(path.join(bundleDir, layout.infoPlist));
  if (wgpu) required.push(path.join(appRootAbs, layout.libDir, 'libwgpu_native.so'));
  for (const absolute of required) {
    let info;
    try {
      info = await stat(absolute);
    } catch {
      throw new Error('assembled bundle is missing ' + path.relative(bundleDir, absolute));
    }
    if (!info.isFile() || info.size === 0) {
      throw new Error('assembled bundle file is not a non-empty regular file: ' + path.relative(bundleDir, absolute));
    }
  }
  await verifyLaunchFiles(bundleDir, appRootAbs, layout);
  if (await pathExists(path.join(appRootAbs, 'node_modules', 'electron'))) {
    throw new Error('assembled bundle unexpectedly contains electron');
  }
}

async function pathExists(absolute) {
  try {
    await lstat(absolute);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function createStagingDir(rootDir) {
  const targetDir = path.join(rootDir, TARGET_DIRNAME);
  let info;
  try {
    info = await stat(targetDir);
  } catch {
    throw new Error(targetDir + ' is missing; build the app assets first');
  }
  if (!info.isDirectory()) throw new Error(targetDir + ' is not a directory; build the app assets first');
  return mkdtemp(path.join(targetDir, STAGING_PREFIX));
}

async function publishBundle({ rootDir, appName, target, bundleDir }) {
  const distDir = path.join(rootDir, DIST_DIRNAME);
  try {
    const info = await lstat(distDir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(distDir + ' exists and is not a plain directory');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(distDir, { recursive: true });
  }
  const outputDir = path.join(distDir, expectedOutputDirName(appName, target));
  if (await pathExists(outputDir)) {
    throw new Error('output already exists, refusing to overwrite:\n  ' + outputDir);
  }
  await rename(bundleDir, outputDir);
  return outputDir;
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const rootDir = options.rootDir ?? ROOT_DIR;
  const log = options.log ?? ((line) => console.log(line));
  const errorLog = options.errorLog ?? ((line) => console.error(line));
  const host = options.host ?? { platform: process.platform, arch: process.arch };
  const bunPath = options.bunPath ?? process.execPath;
  const env = options.env ?? process.env;

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    errorLog('package: ' + error.message);
    return 1;
  }
  if (parsed.help) {
    log(USAGE);
    return 0;
  }

  try {
    const { pkg, appName } = await readRootPackage(rootDir);
    const targets = resolveTargets(parsed, host);
    const target = targets[0];
    const packages = runtimePackages(target, options.libc);
    const version = verifyBun(bunPath);

    const baseRequired = [
      ...FIRST_PARTY_FILES,
      ...TARGET_ASSETS,
      nativeBinarySource(target.platform),
      'LICENSE',
      'package.json',
      'bun.lock',
    ];
    const missing = await checkRequiredFiles(rootDir, baseRequired);
    if (missing.length > 0) {
      throw new Error(
        'required built files are missing or invalid (build the app first; this script does not build):\n'
        + missing.map((entry) => '  ' + entry).join('\n'),
      );
    }
    const firstPartyFiles = await discoverFirstPartyFiles(rootDir);
    const extraMissing = await checkRequiredFiles(
      rootDir,
      firstPartyFiles.filter((relative) => !baseRequired.includes(relative)),
    );
    if (extraMissing.length > 0) {
      throw new Error('discovered first-party files are missing or invalid:\n' + extraMissing.map((entry) => '  ' + entry).join('\n'));
    }

    const wgpu = await resolveWgpu(rootDir, target, {
      wgpuLib: options.wgpuLib,
      wgpuLicense: options.wgpuLicense,
      env,
    });
    const conflicts = await findOutputConflicts(rootDir, appName, targets);
    if (conflicts.length > 0) {
      throw new Error(
        'output already exists, refusing to overwrite -- move or remove it yourself, then re-run:\n'
        + conflicts.map((entry) => '  ' + entry).join('\n'),
      );
    }

    const expectedOutput = path.join(rootDir, DIST_DIRNAME, expectedOutputDirName(appName, target));
    if (parsed.dryRun) {
      log('package: dry run: ' + appName + ' ' + pkg.version + ', ' + target.platform + '/' + target.arch + ', Bun ' + version);
      log('package: dry run: first-party files: ' + firstPartyFiles.join(', '));
      log('package: dry run: target assets: ' + TARGET_ASSETS.join(', ') + ', native ' + nativeBinarySource(target.platform));
      if (wgpu) log('package: dry run: wgpu ' + wgpu.libPath + ' (license: ' + wgpu.licenseSource + ')');
      log('package: dry run: node_modules packages: ' + packages.join(', '));
      log('package: dry run: frozen bun install in a fresh ' + TARGET_DIRNAME + '/' + STAGING_PREFIX + '* staging directory');
      log('package: dry run: output ' + expectedOutput);
      log('package: dry run: no files created or changed');
      return 0;
    }

    const stagingDir = await createStagingDir(rootDir);
    log('package: staging ' + stagingDir);
    const installDir = await runFrozenInstall({ stagingDir, rootDir, bunPath, log });
    const { bundleDir, layout } = await assembleBundle({
      rootDir, stagingDir, installDir, pkg, appName, target, firstPartyFiles, bunPath, wgpu, packages, log,
    });
    const outputDir = await publishBundle({ rootDir, appName, target, bundleDir });
    const launcherRel = path.join(layout.appRoot === '.' ? '' : layout.appRoot, layout.native);
    log('package: done: ' + outputDir);
    log('package: launch with ' + path.join(path.relative(rootDir, outputDir), layout.launcher)
      + ' (native binary ' + launcherRel + ')');
    return 0;
  } catch (error) {
    errorLog('package: error: ' + error.message);
    return 1;
  }
}

const invokedAsScript = typeof process.argv[1] === 'string'
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsScript) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error('package: error: ' + error.message);
      process.exitCode = 1;
    },
  );
}
