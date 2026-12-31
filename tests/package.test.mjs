import { tmpdir } from 'node:os';
import { test, expect } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUN_VERSION,
  FIRST_PARTY_FILES,
  TARGET_ASSETS,
  bundleLayout,
  detectLibc,
  discoverFirstPartyFiles,
  infoPlistContents,
  launcherContents,
  main,
  parseArgs,
  resolveTargets,
  runtimePackages,
  verifyBun,
  verifyLaunchFiles,
} from '../scripts/package.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRATCH_PREFIX = path.join(tmpdir(),'plumb-package-test-');

function writeFile(root, relative, content, mode) {
  const absolute = path.join(root, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
  if (mode !== undefined) chmodSync(absolute, mode);
  return absolute;
}

function makeFixture({ native = true } = {}) {
  const root = mkdtempSync(SCRATCH_PREFIX);
  writeFile(root, 'docs/licenses/bun.md', 'Bun license fixture');
  for (const name of ['package.json', 'bun.lock', 'LICENSE']) {
    copyFileSync(path.join(ROOT, name), path.join(root, name));
  }
  for (const relative of [...FIRST_PARTY_FILES, ...TARGET_ASSETS]) {
    writeFile(root, relative, '// fixture ' + relative + '\n');
  }
  if (native) {
    const nativeRelative = process.platform === 'win32' ? 'target/Plumb.exe' : 'target/Plumb';
    const probe = [
      '#!/bin/sh',
      'printf "cwd=%s\\n" "$PWD"',
      'printf "bun=%s\\n" "${PLUMB_BUN:-}"',
      'printf "ld=%s\\n" "${LD_LIBRARY_PATH:-}"',
      'printf "args=%s\\n" "$*"',
      '',
    ].join('\n');
    if (process.platform === 'win32') copyFileSync(process.execPath, path.join(root, nativeRelative));
    else writeFile(root, nativeRelative, probe, 0o755);
  }
  const wgpuLib = writeFile(root, 'wgpu/libwgpu_native.so', 'libwgpu_native.so fixture\n');
  const wgpuLicense = writeFile(root, 'wgpu/LICENSE', 'fixture wgpu license\n');
  return { root, wgpuLib, wgpuLicense };
}

function logCollector() {
  const lines = [];
  return { lines, log: (line) => lines.push(String(line)), errorLog: (line) => lines.push(String(line)) };
}

test('parseArgs validates host flags and usage', () => {
  expect(parseArgs([])).toEqual({ platform: undefined, arch: undefined, dryRun: false, help: false });
  const parsed = parseArgs(['--platform=linux', '--arch', 'x64', '--dry-run']);
  expect(parsed.platform).toBe('linux');
  expect(parsed.arch).toBe('x64');
  expect(parsed.dryRun).toBe(true);
  expect(parseArgs(['--help']).help).toBe(true);
  expect(() => parseArgs(['--platform', 'all'])).toThrow('invalid --platform');
  expect(() => parseArgs(['--arch', 'arm'])).toThrow('invalid --arch');
  expect(() => parseArgs(['--arch'])).toThrow('requires a value');
  expect(() => parseArgs(['--dry-run', '--dry-run'])).toThrow('more than once');
  expect(() => parseArgs(['--bogus'])).toThrow('unknown argument');
});

test('resolveTargets is host-only and rejects mismatched platforms or architectures', () => {
  const host = { platform: 'linux', arch: 'x64' };
  expect(resolveTargets(parseArgs([]), host)).toEqual([{ platform: 'linux', arch: 'x64' }]);
  expect(resolveTargets(parseArgs(['--platform', 'linux', '--arch', 'x64']), host))
    .toEqual([{ platform: 'linux', arch: 'x64' }]);
  expect(() => resolveTargets(parseArgs(['--platform', 'darwin']), host)).toThrow('host-only');
  expect(() => resolveTargets(parseArgs(['--arch', 'arm64']), host)).toThrow('host-only');
  expect(() => resolveTargets(parseArgs([]), { platform: 'freebsd', arch: 'x64' })).toThrow('unsupported host platform');
});

test('bundle layouts and launchers set cwd and absolute PLUMB_BUN per host OS', () => {
  const linux = bundleLayout('linux', 'Plumb');
  expect(linux).toMatchObject({
    appRoot: '.',
    launcher: 'plumb',
    native: 'Plumb',
    bun: 'bun',
    libDir: 'lib',
    infoPlist: null,
  });
  const linuxLauncher = launcherContents('linux', 'Plumb', linux);
  expect(linuxLauncher).toContain('PLUMB_BUN="$ROOT/bun"');
  expect(linuxLauncher).toContain('export PLUMB_BUN');
  expect(linuxLauncher).toContain('LD_LIBRARY_PATH="$ROOT/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"');
  expect(linuxLauncher).toContain('cd "$ROOT"');
  expect(linuxLauncher).toContain('exec "$ROOT/Plumb" "$@"');

  const mac = bundleLayout('darwin', 'Plumb');
  expect(mac).toMatchObject({
    appRoot: 'Plumb.app/Contents/Resources/plumb',
    launcher: 'Plumb.app/Contents/MacOS/Plumb',
    infoPlist: 'Plumb.app/Contents/Info.plist',
    native: 'Plumb',
    bun: 'bun',
    libDir: null,
  });
  const macLauncher = launcherContents('darwin', 'Plumb', mac);
  expect(macLauncher).toContain('MACOS=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)');
  expect(macLauncher).toContain('ROOT=$(CDPATH= cd -- "$MACOS/../Resources/plumb" && pwd)');
  expect(macLauncher).toContain('PLUMB_BUN="$ROOT/bun"');
  expect(macLauncher).toContain('exec "$ROOT/Plumb" "$@"');
  expect(macLauncher).not.toContain('LD_LIBRARY_PATH');
  const plist = infoPlistContents('Plumb', '0.1.0');
  expect(plist).toContain('<key>CFBundleExecutable</key>');
  expect(plist).toContain('<string>Plumb</string>');
  expect(plist).toContain('<string>APPL</string>');
  expect(plist).toContain('<key>CFBundleShortVersionString</key>');

  const win = bundleLayout('win32', 'Plumb');
  expect(win).toMatchObject({
    appRoot: '.',
    launcher: 'plumb.cmd',
    native: 'Plumb.exe',
    bun: 'bun.exe',
    libDir: null,
  });
  const winLauncher = launcherContents('win32', 'Plumb', win);
  expect(winLauncher).toContain('\r\n');
  expect(winLauncher).toContain('for %%I in ("%~dp0.") do set "PLUMB_ROOT=%%~fI"');
  expect(winLauncher).toContain('set "PLUMB_BUN=%PLUMB_ROOT%\\bun.exe"');
  expect(winLauncher).toContain('cd /d "%PLUMB_ROOT%"');
  expect(winLauncher).toContain('"%PLUMB_ROOT%\\Plumb.exe" %*');
  expect(winLauncher).toContain('exit /b %ERRORLEVEL%');
});

test('runtimePackages includes only the runtime dependency closure and host native packages', () => {
  const linux = runtimePackages({ platform: 'linux', arch: 'x64' }, 'gnu');
  expect(linux).toEqual([
    '@napi-rs/canvas',
    '@resvg/resvg-js',
    'pdfjs-dist',
    'utif',
    'pako',
    '@napi-rs/canvas-linux-x64-gnu',
    '@resvg/resvg-js-linux-x64-gnu',
  ]);
  expect(linux).not.toContain('electron');
  expect(linux).not.toContain('lucide');
  expect(linux).not.toContain('@fontsource-variable/manrope');
  expect(runtimePackages({ platform: 'darwin', arch: 'arm64' }, ''))
    .toContain('@napi-rs/canvas-darwin-arm64');
  expect(runtimePackages({ platform: 'darwin', arch: 'arm64' }, ''))
    .toContain('@resvg/resvg-js-darwin-arm64');
  expect(runtimePackages({ platform: 'win32', arch: 'x64' }, ''))
    .toContain('@napi-rs/canvas-win32-x64-msvc');
  expect(runtimePackages({ platform: 'win32', arch: 'x64' }, ''))
    .toContain('@resvg/resvg-js-win32-x64-msvc');
});

test('first-party discovery includes search and import but not unused modules', async () => {
  const files = await discoverFirstPartyFiles(ROOT);
  expect(files).toContain('desktop/search.mjs');
  expect(files).toContain('desktop/host.mjs');
  expect(files).toContain('platform/import.mjs');
  expect(files).toContain('platform/scope.mjs');
  expect(files).toContain('platform/projection.mjs');
  expect(files).not.toContain('platform/symbols.mjs');
  expect(files).not.toContain('desktop/main.cjs');
  expect(files).not.toContain('desktop/preload.cjs');
});

test('verifyBun requires Bun 1.4.2', () => {
  expect(verifyBun(process.execPath)).toBe(BUN_VERSION);
  const root = mkdtempSync(SCRATCH_PREFIX);
  const fake = writeFile(root, 'fake-bun', '#!/bin/sh\necho 1.0.0\n', 0o755);
  expect(() => verifyBun(fake)).toThrow('requires Bun 1.4.2');
});

test('dry run validates inputs and creates nothing', async () => {
  const { root, wgpuLib, wgpuLicense } = makeFixture();
  const logs = logCollector();
  const code = await main(['--dry-run'], {
    rootDir: root,
    wgpuLib,
    wgpuLicense,
    log: logs.log,
    errorLog: logs.errorLog,
  });
  expect(code).toBe(0);
  expect(logs.lines.join('\n')).toContain('dry run: Plumb 0.1.0');
  expect(logs.lines.join('\n')).toContain('dry run: no files created or changed');
  expect(existsSync(path.join(root, 'dist'))).toBe(false);
  expect(readdirSync(path.join(root, 'target')).filter((name) => name.startsWith('package-staging-'))).toEqual([]);
});

test('missing native binary fails before packaging and creates no output', async () => {
  const { root, wgpuLib, wgpuLicense } = makeFixture({ native: false });
  const logs = logCollector();
  const code = await main([], {
    rootDir: root,
    wgpuLib,
    wgpuLicense,
    log: logs.log,
    errorLog: logs.errorLog,
  });
  expect(code).toBe(1);
  expect(logs.lines.join('\n')).toContain('target/Plumb is missing');
  expect(existsSync(path.join(root, 'dist'))).toBe(false);
  expect(readdirSync(path.join(root, 'target')).filter((name) => name.startsWith('package-staging-'))).toEqual([]);
});

test('Linux packaging requires libwgpu_native.so when none can be resolved', async () => {
  if (process.platform !== 'linux') return;
  const { root } = makeFixture();
  const logs = logCollector();
  const code = await main([], {
    rootDir: root,
    env: { PATH: process.env.PATH },
    log: logs.log,
    errorLog: logs.errorLog,
  });
  expect(code).toBe(1);
  expect(logs.lines.join('\n')).toContain('libwgpu_native.so');
  expect(existsSync(path.join(root, 'dist'))).toBe(false);
});

test('Windows launch checks use both image headers and the launcher, not POSIX mode bits', async () => {
  const root = mkdtempSync(SCRATCH_PREFIX);
  const layout = bundleLayout('win32', 'Plumb');
  const image = Buffer.alloc(128);
  image.write('MZ');
  image.writeUInt32LE(80, 60);
  image.write('PE', 80);
  writeFile(root, layout.native, image, 0o644);
  writeFile(root, layout.bun, image, 0o644);
  writeFile(root, layout.launcher, launcherContents('win32','Plumb', layout), 0o644);
  await verifyLaunchFiles(root, root, layout);
  writeFile(root, layout.launcher, 'broken');
  await expect(verifyLaunchFiles(root, root, layout)).rejects.toThrow('Invalid Windows launcher');
  writeFile(root, layout.bun, image.subarray(0, 65));
  await expect(verifyLaunchFiles(root, root, layout)).rejects.toThrow('Missing PE header');
  writeFile(root, layout.native, 'not an executable');
  await expect(verifyLaunchFiles(root, root, layout)).rejects.toThrow('Invalid Windows image');
});

test('packages a self-contained host bundle with frozen install, launcher and no overwrite', async () => {
  const { root, wgpuLib, wgpuLicense } = makeFixture();
  const logs = logCollector();
  const code = await main([], {
    rootDir: root,
    wgpuLib,
    wgpuLicense,
    log: logs.log,
    errorLog: logs.errorLog,
  });
  expect(code).toBe(0);
  const target = { platform: process.platform, arch: process.arch };
  const outputDir = path.join(root, 'dist', 'Plumb-' + target.platform + '-' + target.arch);
  expect(existsSync(outputDir)).toBe(true);
  const layout = bundleLayout(target.platform, 'Plumb');
  const appRoot = path.resolve(outputDir, layout.appRoot);

  for (const relative of [
    layout.native,
    layout.bun,
    'LICENSE',
    'licenses/Plumb-LICENSE.txt',
    'licenses/bun.md',
    ...TARGET_ASSETS,
    ...FIRST_PARTY_FILES,
  ]) {
    const file = path.resolve(appRoot, relative);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).size).toBeGreaterThan(0);
  }
  const launcherPath = path.join(outputDir, layout.launcher);
  expect(existsSync(launcherPath)).toBe(true);
  expect(readFileSync(launcherPath, 'utf8')).toBe(launcherContents(target.platform, 'Plumb', layout));
  if (layout.infoPlist) expect(existsSync(path.join(outputDir, layout.infoPlist))).toBe(true);
  if (process.platform !== 'win32') {
    expect(statSync(launcherPath).mode & 0o111).toBeGreaterThan(0);
    expect(statSync(path.join(appRoot, layout.native)).mode & 0o111).toBeGreaterThan(0);
    expect(statSync(path.join(appRoot, layout.bun)).mode & 0o111).toBeGreaterThan(0);
    expect(statSync(path.join(appRoot, layout.bun)).size).toBe(statSync(process.execPath).size);
  }

  const packages = runtimePackages(target);
  for (const name of packages) {
    const dir = path.join(appRoot, 'node_modules', ...name.split('/'));
    expect(existsSync(path.join(dir, 'package.json'))).toBe(true);
    let licenseFound = false;
    for (const file of readdirSync(dir)) {
      if (/^(LICENSE|LICENCE|COPYING)/i.test(file)) licenseFound = true;
    }
    if (!name.endsWith('-gnu') && !name.endsWith('-msvc') && !name.includes('-darwin-') && !name.includes('-linux-')) {
      expect(licenseFound).toBe(true);
    }
  }
  expect(existsSync(path.join(appRoot, 'node_modules', 'electron'))).toBe(false);
  expect(existsSync(path.join(appRoot, 'node_modules', 'lucide'))).toBe(false);
  expect(existsSync(path.join(appRoot, 'node_modules', '@fontsource-variable'))).toBe(false);
  if (process.platform === 'linux') {
    expect(existsSync(path.join(appRoot, 'lib', 'libwgpu_native.so'))).toBe(true);
    expect(readFileSync(path.join(appRoot, 'licenses', 'wgpu-native.txt'), 'utf8')).toContain('fixture wgpu license');
  }
  expect(readFileSync(path.join(appRoot, 'LICENSE'), 'utf8')).toBe(readFileSync(path.join(ROOT, 'LICENSE'), 'utf8'));

  const staging = readdirSync(path.join(root, 'target')).filter((name) => name.startsWith('package-staging-'));
  expect(staging.length).toBe(1);
  expect(existsSync(path.join(root, 'target', staging[0], 'install', 'node_modules', 'electron'))).toBe(false);

  if (process.platform !== 'win32') {
    const probe = Bun.spawnSync([launcherPath, 'one', 'two words'], {
      cwd: '/',
      encoding: 'utf8',
    });
    expect(probe.exitCode).toBe(0);
    const fields = {};
    for (const line of probe.stdout.toString().trim().split('\n')) {
      const index = line.indexOf('=');
      if (index > 0) fields[line.slice(0, index)] = line.slice(index + 1);
    }
    expect(fields.cwd).toBe(appRoot);
    expect(fields.bun).toBe(path.join(appRoot, layout.bun));
    expect(path.isAbsolute(fields.bun)).toBe(true);
    if (process.platform === 'linux') expect(fields.ld.startsWith(path.join(appRoot, 'lib'))).toBe(true);
    expect(fields.args).toBe('one two words');
  }

  const firstLauncher = readFileSync(launcherPath, 'utf8');
  const secondLogs = logCollector();
  const again = await main([], {
    rootDir: root,
    wgpuLib,
    wgpuLicense,
    log: secondLogs.log,
    errorLog: secondLogs.errorLog,
  });
  expect(again).toBe(1);
  expect(secondLogs.lines.join('\n')).toContain('refusing to overwrite');
  expect(readFileSync(launcherPath, 'utf8')).toBe(firstLauncher);
  expect(lstatSync(outputDir).isDirectory()).toBe(true);
});
