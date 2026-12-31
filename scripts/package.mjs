#!/usr/bin/env node
// Package the built Plumb assets into unsigned Electron bundles in dist/.
//
// This script never builds the app. It copies an explicit allowlist of
// already-built files into a fresh staging directory under target/, then
// calls @electron/packager on that staging directory. Nothing outside the
// staging directory it created, and nothing already in dist/, is modified:
// existing output directories are a hard error, never overwritten.

import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PLATFORMS = Object.freeze(['linux', 'darwin', 'win32']);
export const ARCHES = Object.freeze(['x64', 'arm64']);
export const EXPECTED_MAIN = 'desktop/main.cjs';
export const STAGING_PREFIX = 'package-staging-';
export const TARGET_DIRNAME = 'target';
export const DIST_DIRNAME = 'dist';

// Every file shipped in the app, besides the generated staging
// package.json. Paths are relative to the repository root and double as
// the paths inside the packaged app. Anything not listed here -- sources,
// build scripts, adapters, tests, credentials, other build output in
// target/ -- is never copied.
export const REQUIRED_FILES = Object.freeze([
  'desktop/main.cjs',
  'desktop/preload.cjs',
  'desktop/store.cjs',
  'desktop/share.cjs',
  'desktop/mcp.mjs',
  'platform/engine.mjs',
  'platform/projection.mjs',
  'target/index.html',
  'target/app.mjs',
  'target/app.css',
  'target/plumb.wasm',
  'target/manrope.woff2',
  'target/pdf.worker.min.mjs',
  'target/sample-ground.png',
  'target/sample-revision.png',
  'target/sample-detail.png',
  'target/notices.txt',
]);

export const USAGE = [
  'Usage: npm run package [-- --platform <platform> --arch <arch>] [--dry-run]',
  '',
  '  --platform linux|darwin|win32|all   Target platform (default: host platform).',
  "                                       'all' means linux, darwin and win32.",
  '  --arch x64|arm64                    Target architecture (default: host arch;',
  '                                       with --platform all, both architectures).',
  '  --dry-run                           Validate inputs and print the plan;',
  '                                       create nothing and package nothing.',
  '  --help                              Show this help.',
  '',
  'Examples:',
  '  npm run package',
  '  npm run package -- --platform linux --arch x64',
  '  npm run package -- --platform darwin --arch arm64',
  '  npm run package -- --platform all --arch x64',
  '  npm run package -- --platform all',
  '',
  'Build the app assets first (this script does not build), then run this.',
  'Outputs are written to dist/ and are never overwritten: if an output',
  'directory already exists the run fails before packaging anything.',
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
      if (value !== 'all' && !PLATFORMS.includes(value)) {
        throw usageError('invalid --platform "' + value + '": expected ' + [...PLATFORMS, 'all'].join('|'));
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
  let platforms;
  if (parsed.platform === undefined) {
    if (!PLATFORMS.includes(host.platform)) {
      throw new Error('cannot infer the host platform "' + host.platform + '"; pass --platform ' + PLATFORMS.join('|') + '|all');
    }
    platforms = [host.platform];
  } else if (parsed.platform === 'all') {
    platforms = [...PLATFORMS];
  } else {
    platforms = [parsed.platform];
  }

  let arches;
  if (parsed.arch !== undefined) {
    arches = [parsed.arch];
  } else if (parsed.platform === 'all') {
    arches = [...ARCHES];
  } else if (ARCHES.includes(host.arch)) {
    arches = [host.arch];
  } else {
    throw new Error('cannot infer the host architecture "' + host.arch + '"; pass --arch ' + ARCHES.join('|'));
  }

  const targets = [];
  for (const platform of platforms) {
    for (const arch of arches) targets.push(Object.freeze({ platform, arch }));
  }
  return Object.freeze(targets);
}

export function expectedOutputDirName(appName, target) {
  return appName + '-' + target.platform + '-' + target.arch;
}

export function buildStagedPackage(pkg) {
  const staged = {
    name: pkg.name,
    productName: pkg.productName ?? pkg.name,
    version: pkg.version,
  };
  if (typeof pkg.description === 'string' && pkg.description.trim() !== '') {
    staged.description = pkg.description;
  }
  if (typeof pkg.license === 'string' && pkg.license.trim() !== '') {
    staged.license = pkg.license;
  }
  staged.main = EXPECTED_MAIN;
  staged.private = true;
  return staged;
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
  if (pkg.main !== EXPECTED_MAIN) {
    throw new Error(packagePath + ' must set "main" to "' + EXPECTED_MAIN + '" (found ' + JSON.stringify(pkg.main) + ')');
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

export async function getElectronVersion(rootDir, pkg) {
  const installedPath = path.join(rootDir, 'node_modules', 'electron', 'package.json');
  try {
    const installed = JSON.parse(await readFile(installedPath, 'utf8'));
    if (typeof installed.version === 'string' && VERSION_PATTERN.test(installed.version)) {
      return installed.version;
    }
    throw new Error('cannot determine the Electron version: installed Electron version ' + JSON.stringify(installed.version) + ' is not exact');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const section of ['devDependencies', 'dependencies']) {
    const declared = pkg[section]?.electron;
    if (typeof declared === 'string') {
      const exact = declared.startsWith('v') ? declared.slice(1) : declared;
      if (VERSION_PATTERN.test(exact)) return exact;
    }
  }
  throw new Error('cannot determine the Electron version; run npm ci so node_modules/electron is installed');
}

export async function checkRequiredFiles(rootDir, files = REQUIRED_FILES) {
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
    if (!info.isFile()) {
      problems.push(relative + ' is not a regular file');
    } else if (info.size === 0) {
      problems.push(relative + ' is empty');
    }
  }
  return problems;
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
  } catch {
    // dist/ does not exist yet; the packager will create it.
  }
  for (const target of targets) {
    const outputDir = path.join(distDir, expectedOutputDirName(appName, target));
    try {
      await lstat(outputDir);
      conflicts.push(outputDir);
    } catch {
      // Expected: no output there yet.
    }
  }
  return conflicts;
}

async function listStagingFiles(stagingDir) {
  const files = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error('staging contains a symbolic link: ' + path.relative(stagingDir, absolute));
      }
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isFile()) {
        files.push(path.relative(stagingDir, absolute).split(path.sep).join('/'));
      } else {
        throw new Error('staging contains a non-regular entry: ' + path.relative(stagingDir, absolute));
      }
    }
  }
  await walk(stagingDir);
  return files.sort();
}

export async function verifyStagingDir(stagingDir) {
  const actual = await listStagingFiles(stagingDir);
  const expected = [...REQUIRED_FILES, 'package.json'].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      'staging contents do not match the allowlist\n'
      + '  expected: ' + expected.join(', ') + '\n'
      + '  actual:   ' + actual.join(', '),
    );
  }
}

export async function createStagingDir(rootDir, stagedPackage) {
  const targetDir = path.join(rootDir, TARGET_DIRNAME);
  let targetInfo;
  try {
    targetInfo = await stat(targetDir);
  } catch {
    throw new Error(targetDir + ' is missing; build the app assets first');
  }
  if (!targetInfo.isDirectory()) {
    throw new Error(targetDir + ' is not a directory; build the app assets first');
  }
  // mkdtemp always returns a brand-new directory, so a previous run's
  // staging (for example after a killed process) is never reused,
  // emptied, or overwritten.
  const stagingDir = await mkdtemp(path.join(targetDir, STAGING_PREFIX));
  for (const relative of REQUIRED_FILES) {
      const destination = path.join(stagingDir, relative);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(path.join(rootDir, relative), destination);
    }
    await writeFile(
      path.join(stagingDir, 'package.json'),
      JSON.stringify(stagedPackage, null, 2) + '\n',
      { encoding: 'utf8', flag: 'wx' },
    );
  await verifyStagingDir(stagingDir);
  return stagingDir;
}

export function buildPackagerOptions({ stagingDir, distDir, appName, electronVersion, target }) {
  return {
    dir: stagingDir,
    name: appName,
    platform: target.platform,
    arch: target.arch,
    electronVersion,
    out: distDir,
    // Hard rules for this script: never replace an existing output
    // (preflight also refuses), and ship the staged files exactly as
    // copied -- there are no dependencies to prune.
    overwrite: false,
    prune: false,
    // Plain files, not an archive: the app reads target/ and platform/
    // from disk through its custom protocol, and the layout inside the
    // bundle stays identical to the layout on disk.
    asar: false,
    junk: true,
    derefSymlinks: true,
  };
}

async function defaultLoadPackager() {
  const module = await import('@electron/packager');
  if (typeof module.packager !== 'function') {
    throw new Error('@electron/packager does not export a packager function');
  }
  return module.packager;
}

async function packageTargets({ rootDir, stagingDir, appName, electronVersion, targets, loadPackager, log }) {
  const packager = await loadPackager();
  const distDir = path.join(rootDir, DIST_DIRNAME);
  const outputs = [];
  for (const target of targets) {
    // Re-check immediately before packaging this target, so an output
    // created since preflight stops the run instead of being replaced
    // or silently skipped.
    const conflicts = await findOutputConflicts(rootDir, appName, [target]);
    if (conflicts.length > 0) {
      throw new Error('output already exists, refusing to overwrite:\n' + conflicts.map((entry) => '  ' + entry).join('\n'));
    }
    const label = target.platform + '/' + target.arch;
    log('package: ' + label + ' -> ' + path.join(distDir, expectedOutputDirName(appName, target)));
    const result = await packager(buildPackagerOptions({ stagingDir, distDir, appName, electronVersion, target }));
    const produced = Array.isArray(result) ? result : [result];
    if (produced.length === 0 || produced.some((entry) => typeof entry !== 'string')) {
      throw new Error('packager returned no output path for ' + label);
    }
    for (const entry of produced) {
      const resolved = path.resolve(entry);
      const relative = path.relative(path.resolve(distDir), resolved);
      if (relative === '' || relative === '..' || relative.startsWith('..' + path.sep)) {
        throw new Error('packager returned an output outside dist/: ' + entry);
      }
      outputs.push(resolved);
      log('package: ' + label + ' done: ' + resolved);
    }
  }
  return outputs;
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const rootDir = options.rootDir ?? ROOT_DIR;
  const log = options.log ?? ((line) => console.log(line));
  const errorLog = options.errorLog ?? ((line) => console.error(line));
  const loadPackager = options.loadPackager ?? defaultLoadPackager;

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

  let stagingDir = null;
  try {
    const { pkg, appName } = await readRootPackage(rootDir);
    const electronVersion = await getElectronVersion(rootDir, pkg);
    const targets = resolveTargets(parsed, options.host);
    const distDir = path.join(rootDir, DIST_DIRNAME);

    const missing = await checkRequiredFiles(rootDir);
    const conflicts = await findOutputConflicts(rootDir, appName, targets);
    const problems = [];
    if (missing.length > 0) {
      problems.push(
        'required built files are missing or invalid (build the app first; this script does not build):\n'
        + missing.map((entry) => '  ' + entry).join('\n'),
      );
    }
    if (conflicts.length > 0) {
      problems.push(
        'output already exists, refusing to overwrite -- move or remove it yourself, then re-run:\n'
        + conflicts.map((entry) => '  ' + entry).join('\n'),
      );
    }
    if (problems.length > 0) throw new Error(problems.join('\n'));

    if (parsed.dryRun) {
      log('package: dry run: Electron ' + electronVersion + ', app "' + appName + '" ' + pkg.version);
      for (const target of targets) {
        log('package: dry run: ' + target.platform + '/' + target.arch + ' -> ' + path.join(distDir, expectedOutputDirName(appName, target)));
      }
      log('package: dry run: would stage ' + REQUIRED_FILES.length + ' allowlisted files plus a generated package.json with main "' + EXPECTED_MAIN + '" in a fresh ' + TARGET_DIRNAME + '/' + STAGING_PREFIX + '* directory');
      log('package: dry run: no files created or changed');
      return 0;
    }

    stagingDir = await createStagingDir(rootDir, buildStagedPackage(pkg));
    log('package: staging ' + stagingDir);
    const outputs = await packageTargets({ rootDir, stagingDir, appName, electronVersion, targets, loadPackager, log });
    log('package: done: ' + outputs.length + ' output(s) in ' + distDir);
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
