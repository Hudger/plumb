'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SHARE_FORMAT = 'plumb-share-v1';
const BINDINGS_FILENAME = 'share-bindings.json';
const PENDING_FILENAME = 'share-bindings.pending.json';
const STAGED_BINDINGS_PREFIX = '.share-bindings-stage-';
const STAGED_BINDINGS_PATTERN = /^\.share-bindings-stage-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const BINDINGS_VERSION = 1;
const PENDING_VERSION = 1;
const SNAPSHOT_FILE_MODE = 0o644;
const PRIVATE_FILE_MODE = 0o600;

const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const MAX_BINDINGS_BYTES = 8 * 1024 * 1024;
const MAX_ASSET_DATA_URL_LENGTH = 32 * 1024 * 1024;
const MAX_ASSET_BYTES = 24 * 1024 * 1024;
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_WORDS_JSON_BYTES = 8 * 1024 * 1024;
const MAX_ASSETS = 2000;
const MAX_KEY_LENGTH = 128;
const MAX_JSON_DEPTH = 64;
const MAX_SNAPSHOT_REV = 9_999_999_999;

const SNAPSHOT_PREFIX = 'snap-';
const SNAPSHOT_PATTERN = /^snap-([0-9]{10})\.json$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const ASSET_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DATA_URI_PATTERN = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_CHOICES = new Set(['push', 'pull', 'conflict', 'current']);
const SNAPSHOT_KEYS = new Set(['format', 'shareId', 'rev', 'prev', 'project', 'assets']);
const BINDING_KEYS = new Set([
  'shareId',
  'directory',
  'rev',
  'hash',
  'localRev',
  'contentHash',
  'sharedToLocal',
  'localToShared',
]);
const PENDING_OPS = new Set(['publish', 'push', 'pull']);
const PENDING_KEYS = new Set([
  'version',
  'op',
  'projectId',
  'stagedFile',
  'stagedHash',
  'previousBindingsHash',
  'previousBinding',
  'nextBinding',
]);
const RESERVED_SAMPLE_KEYS = new Set([
  'sample-floor-plan',
  'sample-site-plan',
  'sample-elevation',
]);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNonEmptyString(value, label, maxLength = MAX_KEY_LENGTH) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new Error(`Invalid ${label}`);
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function assertPathString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0 || CONTROL_CHAR_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function assertRevision(rev) {
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 || rev > MAX_SNAPSHOT_REV) {
    throw new Error('Invalid revision');
  }
  return rev;
}

function assertAssetKey(key) {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) {
    throw new Error('Invalid asset key');
  }
  if (FORBIDDEN_KEYS.has(key) || key.includes('..') || !ASSET_KEY_PATTERN.test(key)) {
    throw new Error('Invalid asset key');
  }
  return key;
}

function assertSafeJsonValue(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error('JSON nesting exceeds limit');
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Non-finite number in JSON');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertSafeJsonValue(value[i], depth + 1);
    }
    return;
  }
  if (!isPlainObject(value)) {
    throw new Error('Unsupported value in JSON');
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error('Forbidden property name in JSON');
    }
    assertSafeJsonValue(value[key], depth + 1);
  }
}

function parseJsonStrict(rawText, label) {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    throw new Error(`Malformed ${label}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Malformed ${label}`);
  }
  assertSafeJsonValue(parsed, 0);
  return parsed;
}

function canonicalJson(value) {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Non-finite number in canonical JSON');
    }
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      parts[i] = canonicalJson(value[i]);
    }
    return `[${parts.join(',')}]`;
  }
  if (!isPlainObject(value)) {
    throw new Error('Unsupported value in canonical JSON');
  }
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parts = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error('Forbidden property name in canonical JSON');
    }
    const propVal = value[key];
    if (propVal !== undefined) {
      parts.push(`${JSON.stringify(key)}:${canonicalJson(propVal)}`);
    }
  }
  return `{${parts.join(',')}}`;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function snapshotFilename(rev) {
  return `${SNAPSHOT_PREFIX}${String(rev).padStart(10, '0')}.json`;
}

function serializeBoundedJson(value, maxBytes, label) {
  let raw;
  try {
    raw = JSON.stringify(value);
  } catch {
    throw new Error(`${label} must be JSON-serializable`);
  }
  if (typeof raw !== 'string') {
    throw new Error(`${label} must be JSON-serializable`);
  }
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    throw new Error(`${label} exceeds size limit`);
  }
  return raw;
}

function validateAssetValue(value) {
  if (!isPlainObject(value)) {
    throw new Error('Asset must be an object');
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (k !== 'src' && k !== 'words' && k !== 'text') {
      throw new Error('Invalid asset property');
    }
  }
  if (typeof value.src !== 'string' || value.src.length > MAX_ASSET_DATA_URL_LENGTH) {
    throw new Error('Invalid asset src');
  }
  const match = DATA_URI_PATTERN.exec(value.src);
  if (!match) {
    throw new Error('Asset src must be a base64 PNG or JPEG data URI');
  }
  const kind = match[1];
  const b64 = match[2];
  if (b64.length % 4 !== 0) {
    throw new Error('Invalid asset base64 encoding');
  }
  const decoded = Buffer.from(b64, 'base64');
  if (decoded.length === 0 || decoded.length > MAX_ASSET_BYTES) {
    throw new Error('Invalid asset size');
  }
  if (decoded.toString('base64') !== b64) {
    throw new Error('Invalid asset base64 encoding');
  }
  if (kind === 'png') {
    if (decoded.length < PNG_SIGNATURE.length || !decoded.subarray(0, 8).equals(PNG_SIGNATURE)) {
      throw new Error('Asset src does not match PNG format');
    }
  } else if (kind === 'jpeg') {
    if (decoded.length < JPEG_SIGNATURE.length || !decoded.subarray(0, 3).equals(JPEG_SIGNATURE)) {
      throw new Error('Asset src does not match JPEG format');
    }
  }
  const words = value.words === undefined ? [] : value.words;
  if (typeof words !== 'string' && !Array.isArray(words)) {
    throw new Error('Asset words must be a string or array');
  }
  assertSafeJsonValue(words, 0);
  const wordsRaw = serializeBoundedJson(words, MAX_WORDS_JSON_BYTES, 'Asset words');
  const text = value.text === undefined ? '' : value.text;
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw new Error('Asset text must be a bounded string');
  }
  return {
    src: value.src,
    words: JSON.parse(wordsRaw),
    text,
  };
}

function assetsEqual(a, b) {
  return (
    a.src === b.src &&
    a.text === b.text &&
    canonicalJson(a.words) === canonicalJson(b.words)
  );
}

function makeSharedAssetKey(validatedAsset) {
  const hash = sha256Hex(canonicalJson(validatedAsset));
  return `a-${hash.slice(0, 32)}`;
}

function makeLocalAssetKey() {
  return `sh-${crypto.randomBytes(12).toString('hex')}`;
}

function stripProjectId(project) {
  if (!isPlainObject(project)) {
    throw new Error('Project must be an object');
  }
  const raw = serializeBoundedJson(project, MAX_PROJECT_BYTES, 'Project');
  const copy = parseJsonStrict(raw, 'project');
  if (!isPlainObject(copy)) {
    throw new Error('Project must be an object');
  }
  delete copy.id;
  return copy;
}

function extractSheetAssetKeys(project) {
  if (!isPlainObject(project)) {
    throw new Error('Project must be an object');
  }
  const keys = [];
  if (project.sheets === undefined) {
    return keys;
  }
  if (!Array.isArray(project.sheets)) {
    throw new Error('Project sheets must be an array');
  }
  if (project.sheets.length > MAX_ASSETS) {
    throw new Error('Project sheet count exceeds limit');
  }
  for (let i = 0; i < project.sheets.length; i += 1) {
    const sheet = project.sheets[i];
    if (!isPlainObject(sheet)) {
      throw new Error('Sheet must be an object');
    }
    keys.push(assertAssetKey(sheet.asset));
  }
  return keys;
}

function remapProjectAssets(project, keyMap) {
  const cloned = parseJsonStrict(serializeBoundedJson(project, MAX_PROJECT_BYTES, 'Project'), 'project');
  if (Array.isArray(cloned.sheets)) {
    for (let i = 0; i < cloned.sheets.length; i += 1) {
      const sheet = cloned.sheets[i];
      if (!isPlainObject(sheet)) {
        throw new Error('Sheet must be an object');
      }
      const origKey = assertAssetKey(sheet.asset);
      const nextKey = Object.hasOwn(keyMap, origKey) ? keyMap[origKey] : undefined;
      if (typeof nextKey !== 'string') {
        throw new Error('Missing asset key mapping');
      }
      sheet.asset = nextKey;
    }
  }
  return cloned;
}

function computeContentHash(sharedProject, sharedAssets) {
  return sha256Hex(canonicalJson({ project: sharedProject, assets: sharedAssets }));
}

function fsyncDirBestEffort(dirPath) {
  let fd;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch (err) {
    if (
      !err ||
      (err.code !== 'EINVAL' &&
        err.code !== 'EROFS' &&
        err.code !== 'EBADF' &&
        err.code !== 'EPERM' &&
        err.code !== 'EACCES' &&
        err.code !== 'ENOTSUP')
    ) {
      throw err;
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on read-only directory handle.
      }
    }
  }
}

function unlinkOwnedStage(stagePath, dev, ino) {
  let st;
  try {
    st = fs.lstatSync(stagePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return;
    }
    return;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.dev !== dev || st.ino !== ino) {
    return;
  }
  try {
    fs.unlinkSync(stagePath);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      // Best-effort cleanup of our own exclusive stage file.
    }
  }
}

function readRegularFileBounded(realDir, filename, maxBytes) {
  const filePath = path.join(realDir, filename);
  if (path.dirname(filePath) !== realDir || path.basename(filePath) !== filename) {
    throw new Error('Invalid file path');
  }
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error('Required file is missing');
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Symlinks and non-regular files are not allowed');
  }
  const realFile = fs.realpathSync(filePath);
  if (path.dirname(realFile) !== realDir || path.basename(realFile) !== filename) {
    throw new Error('File escapes directory');
  }
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new Error('Symlinks and non-regular files are not allowed');
    }
    if (fstat.size <= 0) {
      throw new Error('File is empty');
    }
    if (fstat.size > maxBytes) {
      throw new Error('File exceeds size limit');
    }
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(fstat.size + 1, 64 * 1024));
    while (true) {
      const read = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (read === 0) {
        break;
      }
      total += read;
      if (total > maxBytes) {
        throw new Error('File exceeds size limit');
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, read)));
    }
    if (total === 0) {
      throw new Error('File is empty');
    }
    return Buffer.concat(chunks, total);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on read-only handle.
      }
    }
  }
}

function writeAllSync(fd, rawBytes, errorLabel) {
  let offset = 0;
  while (offset < rawBytes.length) {
    const written = fs.writeSync(fd, rawBytes, offset, rawBytes.length - offset);
    if (written <= 0) {
      throw new Error(errorLabel);
    }
    offset += written;
  }
}

function assertRegularOrMissing(realDir, filename, nonRegularMessage) {
  const filePath = path.join(realDir, filename);
  if (path.dirname(filePath) !== realDir || path.basename(filePath) !== filename) {
    throw new Error('Invalid file path');
  }
  try {
    const existing = fs.lstatSync(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(nonRegularMessage);
    }
    return existing;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function assertSnapshotSlotAvailable(finalPath) {
  try {
    const existing = fs.lstatSync(finalPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error('Symlinks and non-regular files are not allowed');
    }
    const err = new Error('Snapshot already exists');
    err.code = 'EEXIST';
    throw err;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
}

function safeUnlinkRegular(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return;
  }
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup after commit or rollback.
  }
}

function checkLinkedStageIdentity(finalPath, stageDev, stageIno) {
  let st;
  try {
    st = fs.lstatSync(finalPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return 'absent';
    }
    return 'unknown';
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return 'other';
  }
  if (st.dev === stageDev && st.ino === stageIno) {
    return 'matched';
  }
  return 'other';
}

function writeStagedPrivateFile(realDir, filename, rawBytes) {
  const stagePath = path.join(realDir, filename);
  if (path.dirname(stagePath) !== realDir || path.basename(stagePath) !== filename) {
    throw new Error('Invalid file path');
  }
  let fd;
  let stageCreated = false;
  let stageDev = null;
  let stageIno = null;
  try {
    fd = fs.openSync(
      stagePath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW_FLAG,
      PRIVATE_FILE_MODE,
    );
    stageCreated = true;
    const fstat = fs.fstatSync(fd);
    stageDev = fstat.dev;
    stageIno = fstat.ino;
    writeAllSync(fd, rawBytes, 'Failed to write bindings');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    return { path: stagePath, dev: stageDev, ino: stageIno };
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during cleanup.
      }
    }
    if (stageCreated && stageDev !== null && stageIno !== null) {
      unlinkOwnedStage(stagePath, stageDev, stageIno);
    }
    throw err;
  }
}

function overwriteStagedPrivateFile(stagePath, stageDev, stageIno, rawBytes) {
  let fd;
  try {
    fd = fs.openSync(stagePath, fs.constants.O_WRONLY | NOFOLLOW_FLAG);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.dev !== stageDev || fstat.ino !== stageIno) {
      throw new Error('Staged bindings file changed unexpectedly');
    }
    let offset = 0;
    while (offset < rawBytes.length) {
      const written = fs.writeSync(fd, rawBytes, offset, rawBytes.length - offset, offset);
      if (written <= 0) {
        throw new Error('Failed to write bindings');
      }
      offset += written;
    }
    fs.ftruncateSync(fd, rawBytes.length);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during cleanup.
      }
    }
  }
}

function writePrivateFileAtomic(realDir, filename, rawBytes) {
  const finalPath = path.join(realDir, filename);
  assertRegularOrMissing(realDir, filename, 'Symlinks and non-regular files are not allowed');
  const stageName = `.stage-${crypto.randomUUID()}.tmp`;
  const staged = writeStagedPrivateFile(realDir, stageName, rawBytes);
  let stagedOwned = true;
  try {
    fs.renameSync(staged.path, finalPath);
    stagedOwned = false;
    fsyncDirBestEffort(realDir);
  } finally {
    if (stagedOwned) {
      unlinkOwnedStage(staged.path, staged.dev, staged.ino);
    }
  }
}

function validateShareDir(directory, realUserData) {
  assertPathString(directory, 'shared directory');
  const resolved = path.resolve(directory);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error('Shared directory does not exist');
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Shared directory must be a regular directory, not a symlink');
  }
  const realDir = fs.realpathSync(resolved);
  if (realDir === realUserData) {
    throw new Error('Shared directory must be separate from local app data');
  }
  return realDir;
}

function ensureUserDataDir(userData) {
  assertPathString(userData, 'userData directory');
  const resolved = path.resolve(userData);
  try {
    const existing = fs.lstatSync(resolved);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error('userData path must be a regular directory');
    }
    return fs.realpathSync(resolved);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const created = fs.lstatSync(resolved);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error('userData path must be a regular directory');
  }
  return fs.realpathSync(resolved);
}

function readExistingUserDataDir(userData) {
  assertPathString(userData, 'userData directory');
  const resolved = path.resolve(userData);
  let existing;
  try {
    existing = fs.lstatSync(resolved);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new Error('userData path must be a regular directory');
  }
  return fs.realpathSync(resolved);
}

function scanSnapshotRevs(realDir) {
  const entries = fs.readdirSync(realDir);
  const revs = [];
  for (let i = 0; i < entries.length; i += 1) {
    const name = entries[i];
    if (!name.startsWith(SNAPSHOT_PREFIX)) {
      continue;
    }
    const entryPath = path.join(realDir, name);
    const stat = fs.lstatSync(entryPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('Shared folder contains a symlink or non-regular snapshot entry');
    }
    const match = SNAPSHOT_PATTERN.exec(name);
    if (!match) {
      throw new Error('Shared folder contains a malformed snapshot filename');
    }
    const rev = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(rev) || rev < 1 || rev > MAX_SNAPSHOT_REV || snapshotFilename(rev) !== name) {
      throw new Error('Shared folder contains an invalid snapshot revision');
    }
    revs.push(rev);
  }
  revs.sort((a, b) => a - b);
  for (let i = 0; i < revs.length; i += 1) {
    if (revs[i] !== i + 1) {
      throw new Error('Shared snapshot history is incomplete or out of sequence');
    }
  }
  return revs;
}

function parseSnapshotHeader(rawBytes, expectedRev, expectedPrev, expectedShareId) {
  const rawHash = sha256Hex(rawBytes);
  const parsed = parseJsonStrict(rawBytes.toString('utf8'), 'snapshot');
  if (!isPlainObject(parsed)) {
    throw new Error('Malformed snapshot');
  }
  const keys = Object.keys(parsed);
  for (let i = 0; i < keys.length; i += 1) {
    if (!SNAPSHOT_KEYS.has(keys[i])) {
      throw new Error('Snapshot contains unexpected fields');
    }
  }
  if (parsed.format !== SHARE_FORMAT) {
    throw new Error('Unsupported snapshot format');
  }
  if (typeof parsed.shareId !== 'string' || !UUID_PATTERN.test(parsed.shareId)) {
    throw new Error('Invalid snapshot shareId');
  }
  if (expectedShareId !== null && parsed.shareId !== expectedShareId) {
    throw new Error('Snapshot shareId does not match expected share');
  }
  if (parsed.rev !== expectedRev) {
    throw new Error('Snapshot revision does not match filename');
  }
  if (expectedRev === 1) {
    if (parsed.prev !== null) {
      throw new Error('Initial snapshot must not have a predecessor hash');
    }
  } else {
    if (typeof parsed.prev !== 'string' || !SHA256_HEX_PATTERN.test(parsed.prev)) {
      throw new Error('Invalid snapshot predecessor hash');
    }
    if (expectedPrev !== null && parsed.prev !== expectedPrev) {
      throw new Error('Snapshot predecessor hash mismatch');
    }
  }
  if (!isPlainObject(parsed.project)) {
    throw new Error('Snapshot project must be an object');
  }
  if (Object.hasOwn(parsed.project, 'id')) {
    throw new Error('Snapshot project must not contain a local id');
  }
  if (!isPlainObject(parsed.assets)) {
    throw new Error('Snapshot assets must be an object');
  }
  return { rawHash, snapshot: parsed };
}

function validateSnapshotPayload(snapshot) {
  const projectRaw = serializeBoundedJson(snapshot.project, MAX_PROJECT_BYTES, 'Project');
  const project = parseJsonStrict(projectRaw, 'project');
  if (!isPlainObject(project) || Object.hasOwn(project, 'id')) {
    throw new Error('Invalid snapshot project');
  }
  const sheetAssetKeys = extractSheetAssetKeys(project);
  const referenced = new Set(sheetAssetKeys);

  const assetKeys = Object.keys(snapshot.assets);
  if (assetKeys.length > MAX_ASSETS) {
    throw new Error('Snapshot asset count exceeds limit');
  }
  const validatedAssets = Object.create(null);
  for (let i = 0; i < assetKeys.length; i += 1) {
    const key = assertAssetKey(assetKeys[i]);
    if (RESERVED_SAMPLE_KEYS.has(key)) {
      throw new Error('Snapshot asset key is reserved');
    }
    if (!referenced.has(key)) {
      throw new Error('Snapshot contains an unreferenced asset');
    }
    validatedAssets[key] = validateAssetValue(snapshot.assets[key]);
  }
  for (let i = 0; i < sheetAssetKeys.length; i += 1) {
    const key = sheetAssetKeys[i];
    if (!Object.hasOwn(validatedAssets, key)) {
      throw new Error('Snapshot is missing a referenced sheet asset');
    }
  }
  return { project, assets: validatedAssets };
}

function verifyChainAndLoadLatest(realDir, revs, anchor) {
  if (revs.length === 0) {
    throw new Error('Shared folder has no project snapshots');
  }
  const latestRev = revs[revs.length - 1];
  let startRev = 1;
  let prevHash = null;
  let shareId = null;

  if (anchor !== null) {
    if (latestRev < anchor.rev) {
      throw new Error('Shared project revision is behind the last synced revision');
    }
    const anchorBytes = readRegularFileBounded(realDir, snapshotFilename(anchor.rev), MAX_SNAPSHOT_BYTES);
    const anchorParsed = parseSnapshotHeader(anchorBytes, anchor.rev, null, anchor.shareId);
    if (anchorParsed.rawHash !== anchor.hash) {
      throw new Error('Shared project history does not match the last synced snapshot');
    }
    shareId = anchor.shareId;
    prevHash = anchorParsed.rawHash;
    if (latestRev === anchor.rev) {
      return {
        latestRev,
        shareId,
        rawHash: anchorParsed.rawHash,
        snapshot: anchorParsed.snapshot,
      };
    }
    startRev = anchor.rev + 1;
  }

  let latestParsed = null;
  for (let rev = startRev; rev <= latestRev; rev += 1) {
    const bytes = readRegularFileBounded(realDir, snapshotFilename(rev), MAX_SNAPSHOT_BYTES);
    const parsed = parseSnapshotHeader(bytes, rev, prevHash, shareId);
    shareId = parsed.snapshot.shareId;
    prevHash = parsed.rawHash;
    latestParsed = parsed;
  }
  return {
    latestRev,
    shareId,
    rawHash: latestParsed.rawHash,
    snapshot: latestParsed.snapshot,
  };
}

function validateKeyMap(raw, label) {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid ${label}`);
  }
  const out = Object.create(null);
  const keys = Object.keys(raw);
  for (let i = 0; i < keys.length; i += 1) {
    const k = assertAssetKey(keys[i]);
    const v = assertAssetKey(raw[k]);
    out[k] = v;
  }
  return out;
}

function copyKeyMap(map) {
  const out = Object.create(null);
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    out[k] = map[k];
  }
  return out;
}

function validateBindingRecord(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid share binding');
  }
  const keys = Object.keys(raw);
  for (let i = 0; i < keys.length; i += 1) {
    if (!BINDING_KEYS.has(keys[i])) {
      throw new Error('Invalid share binding field');
    }
  }
  if (typeof raw.shareId !== 'string' || !UUID_PATTERN.test(raw.shareId)) {
    throw new Error('Invalid share binding shareId');
  }
  assertPathString(raw.directory, 'share binding directory');
  assertRevision(raw.rev);
  if (typeof raw.hash !== 'string' || !SHA256_HEX_PATTERN.test(raw.hash)) {
    throw new Error('Invalid share binding hash');
  }
  assertRevision(raw.localRev);
  if (typeof raw.contentHash !== 'string' || !SHA256_HEX_PATTERN.test(raw.contentHash)) {
    throw new Error('Invalid share binding contentHash');
  }
  return {
    shareId: raw.shareId,
    directory: raw.directory,
    rev: raw.rev,
    hash: raw.hash,
    localRev: raw.localRev,
    contentHash: raw.contentHash,
    sharedToLocal: validateKeyMap(raw.sharedToLocal, 'sharedToLocal map'),
    localToShared: validateKeyMap(raw.localToShared, 'localToShared map'),
  };
}

function copyBindingsMap(bindings) {
  const out = Object.create(null);
  const ids = Object.keys(bindings);
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    out[id] = bindings[id];
  }
  return out;
}

function bindingsEqual(a, b) {
  if (a === null || b === null) {
    return a === b;
  }
  return canonicalJson(a) === canonicalJson(b);
}

function validatePendingRecord(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid pending share binding');
  }
  const keys = Object.keys(raw);
  for (let i = 0; i < keys.length; i += 1) {
    if (!PENDING_KEYS.has(keys[i])) {
      throw new Error('Invalid pending share binding field');
    }
  }
  if (raw.version !== PENDING_VERSION) {
    throw new Error('Unsupported pending share binding version');
  }
  if (typeof raw.op !== 'string' || !PENDING_OPS.has(raw.op)) {
    throw new Error('Invalid pending share binding op');
  }
  const projectId = assertNonEmptyString(raw.projectId, 'project id', MAX_KEY_LENGTH);
  if (FORBIDDEN_KEYS.has(projectId)) {
    throw new Error('Invalid project id');
  }
  if (typeof raw.stagedFile !== 'string' || !STAGED_BINDINGS_PATTERN.test(raw.stagedFile)) {
    throw new Error('Invalid pending staged bindings file');
  }
  if (typeof raw.stagedHash !== 'string' || !SHA256_HEX_PATTERN.test(raw.stagedHash)) {
    throw new Error('Invalid pending staged bindings hash');
  }
  if (
    raw.previousBindingsHash !== null &&
    (typeof raw.previousBindingsHash !== 'string' || !SHA256_HEX_PATTERN.test(raw.previousBindingsHash))
  ) {
    throw new Error('Invalid pending previous bindings hash');
  }
  const previousBinding = raw.previousBinding === null ? null : validateBindingRecord(raw.previousBinding);
  const nextBinding = validateBindingRecord(raw.nextBinding);
  if (raw.op === 'publish') {
    if (previousBinding !== null || nextBinding.rev !== 1) {
      throw new Error('Invalid pending publish binding');
    }
  } else if (raw.op === 'push') {
    if (
      previousBinding === null ||
      nextBinding.shareId !== previousBinding.shareId ||
      nextBinding.directory !== previousBinding.directory ||
      nextBinding.rev !== previousBinding.rev + 1
    ) {
      throw new Error('Invalid pending push binding');
    }
  } else if (raw.op === 'pull') {
    if (
      previousBinding === null ||
      nextBinding.shareId !== previousBinding.shareId ||
      nextBinding.directory !== previousBinding.directory ||
      nextBinding.rev <= previousBinding.rev ||
      nextBinding.localRev <= previousBinding.localRev
    ) {
      throw new Error('Invalid pending pull binding');
    }
  }
  return {
    version: PENDING_VERSION,
    op: raw.op,
    projectId,
    stagedFile: raw.stagedFile,
    stagedHash: raw.stagedHash,
    previousBindingsHash: raw.previousBindingsHash,
    previousBinding,
    nextBinding,
  };
}

function readPendingRecord(realUserData) {
  const existing = assertRegularOrMissing(
    realUserData,
    PENDING_FILENAME,
    'Pending bindings file must be a regular file',
  );
  if (existing === null) {
    return null;
  }
  const rawBytes = readRegularFileBounded(realUserData, PENDING_FILENAME, MAX_BINDINGS_BYTES);
  const parsed = parseJsonStrict(rawBytes.toString('utf8'), 'pending share bindings');
  return validatePendingRecord(parsed);
}

function tryValidateStagedFile(realUserData, stagedFile, stagedHash) {
  try {
    const existing = assertRegularOrMissing(
      realUserData,
      stagedFile,
      'Staged bindings file must be a regular file',
    );
    if (existing === null) {
      return false;
    }
    const rawBytes = readRegularFileBounded(realUserData, stagedFile, MAX_BINDINGS_BYTES);
    return sha256Hex(rawBytes) === stagedHash;
  } catch {
    return false;
  }
}

function inspectSnapshotForRecovery(realUserData, pending) {
  const { op, previousBinding, nextBinding } = pending;
  const expectedPrev = op === 'push' ? previousBinding.hash : null;
  const realDir = validateShareDir(nextBinding.directory, realUserData);
  if (realDir !== nextBinding.directory) {
    throw new Error('Shared directory changed');
  }
  const filename = snapshotFilename(nextBinding.rev);
  const filePath = path.join(realDir, filename);
  if (path.dirname(filePath) !== realDir || path.basename(filePath) !== filename) {
    throw new Error('Invalid snapshot path');
  }
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: 'missing', realDir };
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Symlinks and non-regular files are not allowed');
  }
  const bytes = readRegularFileBounded(realDir, filename, MAX_SNAPSHOT_BYTES);
  const rawHash = sha256Hex(bytes);
  if (rawHash === nextBinding.hash) {
    const parsed = parseSnapshotHeader(bytes, nextBinding.rev, expectedPrev, nextBinding.shareId);
    if (parsed.rawHash !== nextBinding.hash) {
      throw new Error('Snapshot hash mismatch during recovery');
    }
    return { status: 'match', realDir };
  }
  // Only treat a valid competing snapshot (not corrupt/tampered bytes) as
  // proof that our staged snapshot was never linked.
  const parsed = parseSnapshotHeader(
    bytes,
    nextBinding.rev,
    op === 'push' ? expectedPrev : null,
    op === 'push' ? nextBinding.shareId : null,
  );
  if (op === 'publish' && parsed.snapshot.shareId === nextBinding.shareId) {
    throw new Error('Pending publish snapshot conflicts with existing snapshot');
  }
  return { status: 'mismatch', realDir };
}

function loadBindingsRaw(userData, createDirIfMissing) {
  const realUserData = createDirIfMissing ? ensureUserDataDir(userData) : readExistingUserDataDir(userData);
  const bindings = Object.create(null);
  if (realUserData === null) {
    return { realUserData: null, bindings, bindingsHash: null, exists: false };
  }
  const existing = assertRegularOrMissing(
    realUserData,
    BINDINGS_FILENAME,
    'Bindings file must be a regular file',
  );
  if (existing === null) {
    return { realUserData, bindings, bindingsHash: null, exists: false };
  }
  const rawBytes = readRegularFileBounded(realUserData, BINDINGS_FILENAME, MAX_BINDINGS_BYTES);
  const bindingsHash = sha256Hex(rawBytes);
  const parsed = parseJsonStrict(rawBytes.toString('utf8'), 'share bindings');
  if (!isPlainObject(parsed) || parsed.version !== BINDINGS_VERSION || !isPlainObject(parsed.bindings)) {
    throw new Error('Malformed share bindings');
  }
  const projectIds = Object.keys(parsed.bindings);
  for (let i = 0; i < projectIds.length; i += 1) {
    const projectId = assertNonEmptyString(projectIds[i], 'project id', MAX_KEY_LENGTH);
    if (FORBIDDEN_KEYS.has(projectId)) {
      throw new Error('Invalid project id');
    }
    bindings[projectId] = validateBindingRecord(parsed.bindings[projectId]);
  }
  return { realUserData, bindings, bindingsHash, exists: true };
}

function saveBindings(realUserData, bindings) {
  const payload = { version: BINDINGS_VERSION, bindings };
  const rawText = serializeBoundedJson(payload, MAX_BINDINGS_BYTES, 'Share bindings');
  const rawBytes = Buffer.from(rawText, 'utf8');
  writePrivateFileAtomic(realUserData, BINDINGS_FILENAME, rawBytes);
  return sha256Hex(rawBytes);
}

function prepareBindingsCommit(realUserData, state, op, projectId, nextBinding) {
  const previousBinding = Object.hasOwn(state.bindings, projectId) ? state.bindings[projectId] : null;
  assertRegularOrMissing(realUserData, BINDINGS_FILENAME, 'Bindings file must be a regular file');
  assertRegularOrMissing(realUserData, PENDING_FILENAME, 'Pending bindings file must be a regular file');

  const nextBindings = copyBindingsMap(state.bindings);
  nextBindings[projectId] = nextBinding;
  const stagedPayload = { version: BINDINGS_VERSION, bindings: nextBindings };
  const stagedRawText = serializeBoundedJson(stagedPayload, MAX_BINDINGS_BYTES, 'Share bindings');
  const stagedBytes = Buffer.from(stagedRawText, 'utf8');
  const stagedHash = sha256Hex(stagedBytes);
  const stagedFile = `${STAGED_BINDINGS_PREFIX}${crypto.randomUUID()}.json`;

  const pendingRecord = {
    version: PENDING_VERSION,
    op,
    projectId,
    stagedFile,
    stagedHash,
    previousBindingsHash: state.bindingsHash,
    previousBinding,
    nextBinding,
  };
  const pendingRawText = serializeBoundedJson(pendingRecord, MAX_BINDINGS_BYTES, 'Pending share bindings');
  const pendingBytes = Buffer.from(pendingRawText, 'utf8');

  // Stage and fsync the full replacement bindings file first, then atomically
  // publish the pending journal before any external snapshot link or store save.
  const staged = writeStagedPrivateFile(realUserData, stagedFile, stagedBytes);
  fsyncDirBestEffort(realUserData);
  try {
    writePrivateFileAtomic(realUserData, PENDING_FILENAME, pendingBytes);
  } catch (err) {
    unlinkOwnedStage(staged.path, staged.dev, staged.ino);
    fsyncDirBestEffort(realUserData);
    throw err;
  }

  const bindingsPath = path.join(realUserData, BINDINGS_FILENAME);
  const pendingPath = path.join(realUserData, PENDING_FILENAME);
  return {
    staged,
    stagedHash,
    pendingRecord,
    commit() {
      assertRegularOrMissing(realUserData, BINDINGS_FILENAME, 'Bindings file must be a regular file');
      fs.renameSync(staged.path, bindingsPath);
      fsyncDirBestEffort(realUserData);
      safeUnlinkRegular(pendingPath);
      fsyncDirBestEffort(realUserData);
      state.bindings[projectId] = nextBinding;
      state.bindingsHash = stagedHash;
      state.exists = true;
    },
    rollback() {
      safeUnlinkRegular(pendingPath);
      unlinkOwnedStage(staged.path, staged.dev, staged.ino);
      fsyncDirBestEffort(realUserData);
    },
  };
}

function createShare(options) {
  if (!isPlainObject(options)) {
    throw new Error('Share options must be an object');
  }
  const { store, userData, validate, decide } = options;
  if (
    !store ||
    typeof store.read !== 'function' ||
    typeof store.publishAtRevision !== 'function' ||
    typeof store.save !== 'function' ||
    typeof store.create !== 'function' ||
    typeof store.asset !== 'function'
  ) {
    throw new Error('Invalid store');
  }
  assertPathString(userData, 'userData directory');
  if (typeof validate !== 'function') {
    throw new Error('validate must be a function');
  }
  if (typeof decide !== 'function') {
    throw new Error('decide must be a function');
  }

  let queue = Promise.resolve();
  function withLock(fn) {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function validateProjectCanonical(project) {
    const stripped = stripProjectId(project);
    const result = await validate(stripped);
    if (!isPlainObject(result)) {
      throw new Error('Project validation failed');
    }
    const canonical = stripProjectId(result);
    extractSheetAssetKeys(canonical);
    return canonical;
  }

  async function buildSharedState(projectId, localProject, existingLocalToShared, existingSharedToLocal) {
    const canonicalLocal = await validateProjectCanonical(localProject);
    const sheetAssetKeys = extractSheetAssetKeys(canonicalLocal);
    const localToShared = copyKeyMap(existingLocalToShared);
    const sharedToLocal = copyKeyMap(existingSharedToLocal);
    const sharedAssets = Object.create(null);
    const perCallMap = Object.create(null);

    for (let i = 0; i < sheetAssetKeys.length; i += 1) {
      const localKey = sheetAssetKeys[i];
      if (Object.hasOwn(perCallMap, localKey)) {
        continue;
      }
      const rawAsset = store.asset(projectId, localKey);
      if (!rawAsset) {
        throw new Error('Missing local sheet asset');
      }
      const validatedAsset = validateAssetValue(rawAsset);
      let sharedKey;
      if (Object.hasOwn(localToShared, localKey)) {
        sharedKey = localToShared[localKey];
        if (RESERVED_SAMPLE_KEYS.has(sharedKey)) {
          throw new Error('Invalid shared asset mapping');
        }
        if (Object.hasOwn(sharedAssets, sharedKey) && !assetsEqual(sharedAssets[sharedKey], validatedAsset)) {
          throw new Error('Conflicting local asset content for shared key');
        }
      } else {
        sharedKey = makeSharedAssetKey(validatedAsset);
        if (Object.hasOwn(sharedAssets, sharedKey) && !assetsEqual(sharedAssets[sharedKey], validatedAsset)) {
          throw new Error('Shared asset key collision');
        }
        localToShared[localKey] = sharedKey;
      }
      if (!Object.hasOwn(sharedToLocal, sharedKey)) {
        sharedToLocal[sharedKey] = localKey;
      }
      if (!Object.hasOwn(sharedAssets, sharedKey)) {
        sharedAssets[sharedKey] = validatedAsset;
      }
      perCallMap[localKey] = sharedKey;
    }

    const sharedProject = remapProjectAssets(canonicalLocal, perCallMap);
    const contentHash = computeContentHash(sharedProject, sharedAssets);
    return {
      sharedProject,
      sharedAssets,
      contentHash,
      localToShared,
      sharedToLocal,
    };
  }

  async function prepareRemotePayload(snapshot) {
    const payload = validateSnapshotPayload(snapshot);
    const canonicalProject = await validateProjectCanonical(payload.project);
    const canonicalKeys = extractSheetAssetKeys(canonicalProject);
    for (let i = 0; i < canonicalKeys.length; i += 1) {
      if (!Object.hasOwn(payload.assets, canonicalKeys[i])) {
        throw new Error('Validated project references a missing asset');
      }
    }
    const contentHash = computeContentHash(canonicalProject, payload.assets);
    return {
      sharedProject: canonicalProject,
      sharedAssets: payload.assets,
      contentHash,
    };
  }

  function buildFreshLocalAssets(sharedProject, sharedAssets) {
    const sharedToLocal = Object.create(null);
    const localToShared = Object.create(null);
    const newLocalAssets = Object.create(null);
    const assetKeys = Object.keys(sharedAssets);
    for (let i = 0; i < assetKeys.length; i += 1) {
      const sharedKey = assetKeys[i];
      let localKey = makeLocalAssetKey();
      while (Object.hasOwn(localToShared, localKey)) {
        localKey = makeLocalAssetKey();
      }
      sharedToLocal[sharedKey] = localKey;
      localToShared[localKey] = sharedKey;
      newLocalAssets[localKey] = sharedAssets[sharedKey];
    }
    const localProject = remapProjectAssets(sharedProject, sharedToLocal);
    return { localProject, newLocalAssets, sharedToLocal, localToShared };
  }

  function buildPullLocalAssets(projectId, sharedProject, sharedAssets, existingSharedToLocal, existingLocalToShared) {
    const sharedToLocal = copyKeyMap(existingSharedToLocal);
    const localToShared = copyKeyMap(existingLocalToShared);
    const newLocalAssets = Object.create(null);
    const assetKeys = Object.keys(sharedAssets);
    for (let i = 0; i < assetKeys.length; i += 1) {
      const sharedKey = assetKeys[i];
      const remoteAsset = sharedAssets[sharedKey];
      if (Object.hasOwn(sharedToLocal, sharedKey)) {
        const localKey = sharedToLocal[sharedKey];
        const existingLocal = store.asset(projectId, localKey);
        if (existingLocal) {
          const validatedExisting = validateAssetValue(existingLocal);
          if (!assetsEqual(validatedExisting, remoteAsset)) {
            throw new Error('Shared asset content changed for an existing key');
          }
          continue;
        }
        if (RESERVED_SAMPLE_KEYS.has(localKey)) {
          throw new Error('Bundled sample asset is unavailable');
        }
        newLocalAssets[localKey] = remoteAsset;
        continue;
      }
      let localKey = makeLocalAssetKey();
      while (Object.hasOwn(localToShared, localKey)) {
        localKey = makeLocalAssetKey();
      }
      sharedToLocal[sharedKey] = localKey;
      localToShared[localKey] = sharedKey;
      newLocalAssets[localKey] = remoteAsset;
    }
    const localProject = remapProjectAssets(sharedProject, sharedToLocal);
    return { localProject, newLocalAssets, sharedToLocal, localToShared };
  }

  function formatInfo(binding) {
    if (!binding) {
      return null;
    }
    return {
      directory: binding.directory,
      rev: binding.rev,
      localRev: binding.localRev,
    };
  }

  async function reconcilePending(bindingsState, options) {
    const { realUserData } = bindingsState;
    if (realUserData === null) {
      return bindingsState;
    }
    const pending = readPendingRecord(realUserData);
    if (pending === null) {
      return bindingsState;
    }
    const { persist, targetProjectId } = options;
    if (!persist && targetProjectId !== null && pending.projectId !== targetProjectId) {
      return bindingsState;
    }

    const pendingPath = path.join(realUserData, PENDING_FILENAME);
    const stagedPath = path.join(realUserData, pending.stagedFile);
    const bindingsPath = path.join(realUserData, BINDINGS_FILENAME);
    const currentBinding = Object.hasOwn(bindingsState.bindings, pending.projectId)
      ? bindingsState.bindings[pending.projectId]
      : null;

    function clearPendingFiles() {
      safeUnlinkRegular(pendingPath);
      safeUnlinkRegular(stagedPath);
      fsyncDirBestEffort(realUserData);
    }

    function commitRecoveredBinding() {
      if (persist) {
        if (
          bindingsState.bindingsHash === pending.previousBindingsHash &&
          tryValidateStagedFile(realUserData, pending.stagedFile, pending.stagedHash)
        ) {
          assertRegularOrMissing(realUserData, BINDINGS_FILENAME, 'Bindings file must be a regular file');
          fs.renameSync(stagedPath, bindingsPath);
          fsyncDirBestEffort(realUserData);
          safeUnlinkRegular(pendingPath);
          fsyncDirBestEffort(realUserData);
          bindingsState.bindings[pending.projectId] = pending.nextBinding;
          bindingsState.bindingsHash = pending.stagedHash;
          bindingsState.exists = true;
          return;
        }
        const merged = copyBindingsMap(bindingsState.bindings);
        merged[pending.projectId] = pending.nextBinding;
        const nextHash = saveBindings(realUserData, merged);
        clearPendingFiles();
        bindingsState.bindings = merged;
        bindingsState.bindingsHash = nextHash;
        bindingsState.exists = true;
        return;
      }
      bindingsState.bindings[pending.projectId] = pending.nextBinding;
    }

    if (
      bindingsState.bindingsHash === pending.stagedHash ||
      bindingsEqual(currentBinding, pending.nextBinding)
    ) {
      if (persist) {
        clearPendingFiles();
      }
      return bindingsState;
    }

    if (!bindingsEqual(currentBinding, pending.previousBinding)) {
      throw new Error('Pending share binding conflicts with current bindings');
    }

    if (pending.op === 'publish' || pending.op === 'push') {
      const inspection = inspectSnapshotForRecovery(realUserData, pending);
      if (inspection.status === 'match') {
        commitRecoveredBinding();
        return bindingsState;
      }
      if (persist) {
        clearPendingFiles();
      }
      return bindingsState;
    }

    // op === 'pull': reconcile against the local store before deciding.
    const localRecord = store.read(pending.projectId);
    if (localRecord.rev < pending.nextBinding.localRev) {
      if (persist) {
        clearPendingFiles();
      }
      return bindingsState;
    }
    let candidateProject = null;
    if (localRecord.rev === pending.nextBinding.localRev) {
      candidateProject = localRecord.project;
    } else if (typeof store.revision === 'function') {
      const revRecord = store.revision(pending.projectId, pending.nextBinding.localRev);
      candidateProject = revRecord && revRecord.project ? revRecord.project : null;
    } else {
      throw new Error('Pending pull conflicts with newer local revision');
    }
    if (candidateProject === null) {
      throw new Error('Pending pull conflicts with newer local revision');
    }
    const candidateState = await buildSharedState(
      pending.projectId,
      candidateProject,
      pending.nextBinding.localToShared,
      pending.nextBinding.sharedToLocal,
    );
    if (candidateState.contentHash === pending.nextBinding.contentHash) {
      commitRecoveredBinding();
      return bindingsState;
    }
    if (persist) {
      clearPendingFiles();
    }
    return bindingsState;
  }

  async function loadBindings(createDirIfMissing, targetProjectId = null) {
    const bindingsState = loadBindingsRaw(userData, createDirIfMissing);
    return reconcilePending(bindingsState, {
      persist: createDirIfMissing,
      targetProjectId,
    });
  }

  function publishSnapshotWithBindings(
    bindingsState,
    id,
    rev,
    realDir,
    filename,
    rawBytes,
    op,
    nextBinding,
  ) {
    if (rawBytes.length === 0 || rawBytes.length > MAX_SNAPSHOT_BYTES) {
      throw new Error('Snapshot exceeds size limit');
    }
    const finalPath = path.join(realDir, filename);
    if (path.dirname(finalPath) !== realDir || path.basename(finalPath) !== filename) {
      throw new Error('Invalid snapshot path');
    }
    assertSnapshotSlotAvailable(finalPath);
    fs.accessSync(realDir, fs.constants.W_OK);

    // Stage and fsync bindings + pending journal BEFORE creating or linking
    // the snapshot so readonly/full userData never links a snapshot.
    const pendingCommit = prepareBindingsCommit(bindingsState.realUserData, bindingsState, op, id, nextBinding);

    const stageName = `.stage-${crypto.randomUUID()}.tmp`;
    const stagePath = path.join(realDir, stageName);
    let fd;
    let stageCreated = false;
    let stageDev = null;
    let stageIno = null;
    let linkAttempted = false;
    let linkSucceeded = false;

    try {
      fd = fs.openSync(
        stagePath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW_FLAG,
        SNAPSHOT_FILE_MODE,
      );
      stageCreated = true;
      const fstat = fs.fstatSync(fd);
      stageDev = fstat.dev;
      stageIno = fstat.ino;
      writeAllSync(fd, rawBytes, 'Failed to write snapshot');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;

      store.publishAtRevision(id, rev, () => {
        linkAttempted = true;
        fs.linkSync(stagePath, finalPath);
        linkSucceeded = true;
      });
      fsyncDirBestEffort(realDir);
    } catch (err) {
      if (!linkSucceeded) {
        if (!linkAttempted) {
          pendingCommit.rollback();
        } else {
          const outcome = checkLinkedStageIdentity(finalPath, stageDev, stageIno);
          if (outcome === 'absent' || outcome === 'other') {
            pendingCommit.rollback();
          }
          // If 'matched' or 'unknown', keep pending/staged intact for recovery.
        }
      }
      throw err;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error during cleanup.
        }
      }
      if (stageCreated && stageDev !== null && stageIno !== null) {
        unlinkOwnedStage(stagePath, stageDev, stageIno);
      }
    }

    // Snapshot is durably linked; commit the pre-staged bindings file.
    // If renameSync fails, pending + staged remain on disk for safe recovery.
    pendingCommit.commit();
  }

  function info(id) {
    return withLock(async () => {
      assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
      const { bindings } = await loadBindings(false, id);
      const binding = Object.hasOwn(bindings, id) ? bindings[id] : null;
      return formatInfo(binding);
    });
  }

  function publish(id, rev, directory) {
    return withLock(async () => {
      assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
      assertRevision(rev);
      const bindingsState = await loadBindings(true, id);
      const { realUserData, bindings } = bindingsState;
      if (Object.hasOwn(bindings, id)) {
        throw new Error('Project is already shared');
      }
      const realDir = validateShareDir(directory, realUserData);
      const existingRevs = scanSnapshotRevs(realDir);
      if (existingRevs.length > 0) {
        throw new Error('Shared folder already contains a project');
      }
      const localRecord = store.read(id);
      if (localRecord.rev !== rev) {
        throw new Error('Stale revision');
      }
      const state = await buildSharedState(
        id,
        localRecord.project,
        Object.create(null),
        Object.create(null),
      );
      const shareId = crypto.randomUUID();
      const snapshot = {
        format: SHARE_FORMAT,
        shareId,
        rev: 1,
        prev: null,
        project: state.sharedProject,
        assets: state.sharedAssets,
      };
      const rawText = serializeBoundedJson(snapshot, MAX_SNAPSHOT_BYTES, 'Snapshot');
      const rawBytes = Buffer.from(rawText, 'utf8');
      const rawHash = sha256Hex(rawBytes);

      const binding = {
        shareId,
        directory: realDir,
        rev: 1,
        hash: rawHash,
        localRev: localRecord.rev,
        contentHash: state.contentHash,
        sharedToLocal: state.sharedToLocal,
        localToShared: state.localToShared,
      };
      try {
        publishSnapshotWithBindings(
          bindingsState,
          id,
          rev,
          realDir,
          snapshotFilename(1),
          rawBytes,
          'publish',
          binding,
        );
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          throw new Error('Shared folder already contains a project');
        }
        throw err;
      }
      return formatInfo(binding);
    });
  }

  function join(directory) {
    return withLock(async () => {
      const bindingsState = await loadBindings(true, null);
      const { realUserData, bindings } = bindingsState;
      const realDir = validateShareDir(directory, realUserData);
      const revs = scanSnapshotRevs(realDir);
      const loaded = verifyChainAndLoadLatest(realDir, revs, null);
      const remote = await prepareRemotePayload(loaded.snapshot);
      const { localProject, newLocalAssets, sharedToLocal, localToShared } = buildFreshLocalAssets(
        remote.sharedProject,
        remote.sharedAssets,
      );

      // Pre-stage a full-sized private bindings file BEFORE store.create so
      // readonly/full userData or symlinked bindings fail without creating an
      // orphaned local project.
      let probeId = '00000000-0000-0000-0000-000000000000';
      if (Object.hasOwn(bindings, probeId)) {
        probeId = crypto.randomUUID();
      }
      const baseBinding = {
        shareId: loaded.shareId,
        directory: realDir,
        rev: loaded.latestRev,
        hash: loaded.rawHash,
        localRev: 1,
        contentHash: remote.contentHash,
        sharedToLocal,
        localToShared,
      };
      const probeBindings = copyBindingsMap(bindings);
      probeBindings[probeId] = baseBinding;
      const probeBytes = Buffer.from(
        serializeBoundedJson(
          { version: BINDINGS_VERSION, bindings: probeBindings },
          MAX_BINDINGS_BYTES,
          'Share bindings',
        ),
        'utf8',
      );
      const probeFile = `${STAGED_BINDINGS_PREFIX}${crypto.randomUUID()}.json`;
      assertRegularOrMissing(realUserData, BINDINGS_FILENAME, 'Bindings file must be a regular file');
      const staged = writeStagedPrivateFile(realUserData, probeFile, probeBytes);
      let stagedOwned = true;
      try {
        const record = store.create(localProject, newLocalAssets);
        const nextBindings = copyBindingsMap(bindings);
        nextBindings[record.id] = {
          ...baseBinding,
          localRev: record.rev,
        };
        const finalBytes = Buffer.from(
          serializeBoundedJson(
            { version: BINDINGS_VERSION, bindings: nextBindings },
            MAX_BINDINGS_BYTES,
            'Share bindings',
          ),
          'utf8',
        );
        const bindingsPath = path.join(realUserData, BINDINGS_FILENAME);
        if (finalBytes.length === probeBytes.length) {
          overwriteStagedPrivateFile(staged.path, staged.dev, staged.ino, finalBytes);
          assertRegularOrMissing(realUserData, BINDINGS_FILENAME, 'Bindings file must be a regular file');
          fs.renameSync(staged.path, bindingsPath);
          stagedOwned = false;
          fsyncDirBestEffort(realUserData);
        } else {
          writePrivateFileAtomic(realUserData, BINDINGS_FILENAME, finalBytes);
        }
        return record;
      } finally {
        if (stagedOwned) {
          unlinkOwnedStage(staged.path, staged.dev, staged.ino);
        }
      }
    });
  }

  function fork(id) {
    return withLock(async () => {
      assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
      const { realUserData, bindings } = await loadBindings(false, id);
      if (realUserData === null || !Object.hasOwn(bindings, id)) {
        throw new Error('Project is not shared');
      }
      const binding = bindings[id];
      const realDir = validateShareDir(binding.directory, realUserData);
      const revs = scanSnapshotRevs(realDir);
      const loaded = verifyChainAndLoadLatest(realDir, revs, {
        shareId: binding.shareId,
        rev: binding.rev,
        hash: binding.hash,
      });
      const remote = await prepareRemotePayload(loaded.snapshot);
      const { localProject, newLocalAssets } = buildFreshLocalAssets(
        remote.sharedProject,
        remote.sharedAssets,
      );
      return store.create(localProject, newLocalAssets);
    });
  }

  function sync(id, rev, confirmedDirectory) {
    return withLock(async () => {
      assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
      assertRevision(rev);
      const bindingsState = await loadBindings(true, id);
      const { realUserData, bindings } = bindingsState;
      if (!Object.hasOwn(bindings, id)) {
        throw new Error('Project is not shared');
      }
      const binding = bindings[id];
      if (confirmedDirectory !== undefined && binding.directory !== confirmedDirectory) {
        throw new Error('Shared directory changed');
      }
      const localRecord = store.read(id);
      if (localRecord.rev !== rev) {
        throw new Error('Stale revision');
      }
      const realDir = validateShareDir(binding.directory, realUserData);
      if (realDir !== binding.directory) {
        throw new Error('Shared directory changed');
      }
      const revs = scanSnapshotRevs(realDir);
      const loaded = verifyChainAndLoadLatest(realDir, revs, {
        shareId: binding.shareId,
        rev: binding.rev,
        hash: binding.hash,
      });
      const remoteChanged = loaded.latestRev > binding.rev;

      let localState = null;
      let localChanged = false;
      if (localRecord.rev !== binding.localRev) {
        localState = await buildSharedState(
          id,
          localRecord.project,
          binding.localToShared,
          binding.sharedToLocal,
        );
        localChanged = localState.contentHash !== binding.contentHash;
      }

      const choice = decide(localChanged, remoteChanged);
      if (typeof choice !== 'string' || !ALLOWED_CHOICES.has(choice)) {
        throw new Error('Invalid sync decision');
      }

      if (choice === 'current') {
        if (localChanged || remoteChanged) {
          throw new Error('Invalid sync decision');
        }
        if (localRecord.rev !== binding.localRev) {
          bindings[id] = {
            ...binding,
            localRev: localRecord.rev,
          };
          saveBindings(realUserData, bindings);
        }
        return { status: 'current', record: localRecord };
      }

      if (choice === 'conflict') {
        return { status: 'conflict', record: localRecord };
      }

      if (choice === 'pull') {
        if (!remoteChanged || localChanged) {
          throw new Error('Invalid sync decision');
        }
        const remote = await prepareRemotePayload(loaded.snapshot);
        const { localProject, newLocalAssets, sharedToLocal, localToShared } = buildPullLocalAssets(
          id,
          remote.sharedProject,
          remote.sharedAssets,
          binding.sharedToLocal,
          binding.localToShared,
        );
        const expectedLocalRev = localRecord.rev + 1;
        const nextBinding = {
          shareId: loaded.shareId,
          directory: realDir,
          rev: loaded.latestRev,
          hash: loaded.rawHash,
          localRev: expectedLocalRev,
          contentHash: remote.contentHash,
          sharedToLocal,
          localToShared,
        };
        // Stage and fsync bindings + pending journal BEFORE saving to store
        // so readonly/full userData never leaves the store ahead of bindings.
        const pendingCommit = prepareBindingsCommit(realUserData, bindingsState, 'pull', id, nextBinding);
        let record;
        try {
          record = store.save(id, localRecord.rev, localProject, newLocalAssets, 'sync');
        } catch (err) {
          pendingCommit.rollback();
          throw err;
        }
        if (record.rev === expectedLocalRev) {
          pendingCommit.commit();
        } else {
          const adjusted = { ...nextBinding, localRev: record.rev };
          bindings[id] = adjusted;
          saveBindings(realUserData, bindings);
          pendingCommit.rollback();
        }
        return { status: 'pull', record };
      }

      if (choice === 'push') {
        if (remoteChanged || !localChanged) {
          throw new Error('Invalid sync decision');
        }
        const state =
          localState ||
          (await buildSharedState(
            id,
            localRecord.project,
            binding.localToShared,
            binding.sharedToLocal,
          ));
        const nextRev = binding.rev + 1;
        const snapshot = {
          format: SHARE_FORMAT,
          shareId: binding.shareId,
          rev: nextRev,
          prev: binding.hash,
          project: state.sharedProject,
          assets: state.sharedAssets,
        };
        const rawText = serializeBoundedJson(snapshot, MAX_SNAPSHOT_BYTES, 'Snapshot');
        const rawBytes = Buffer.from(rawText, 'utf8');
        const rawHash = sha256Hex(rawBytes);

        const nextBinding = {
          shareId: binding.shareId,
          directory: realDir,
          rev: nextRev,
          hash: rawHash,
          localRev: localRecord.rev,
          contentHash: state.contentHash,
          sharedToLocal: state.sharedToLocal,
          localToShared: state.localToShared,
        };
        try {
          publishSnapshotWithBindings(
            bindingsState,
            id,
            rev,
            realDir,
            snapshotFilename(nextRev),
            rawBytes,
            'push',
            nextBinding,
          );
        } catch (err) {
          if (err && err.code === 'EEXIST') {
            return { status: 'conflict', record: localRecord };
          }
          throw err;
        }
        return { status: 'push', record: localRecord };
      }

      throw new Error('Invalid sync decision');
    });
  }

  return {
    publish,
    join,
    sync,
    fork,
    info,
  };
}

module.exports = { createShare };
