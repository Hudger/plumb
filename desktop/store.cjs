'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const MAX_TTL_MINUTES = 60 * 24 * 30;
const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
const MAX_ASSET_DATA_URL_LENGTH = 32 * 1024 * 1024;
const MAX_ASSET_BYTES = 24 * 1024 * 1024;
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_WORDS_JSON_BYTES = 8 * 1024 * 1024;
const MAX_KEY_LENGTH = 128;
const MAX_NAME_LENGTH = 512;
const MAX_ACTOR_LENGTH = 128;
const MAX_TOKEN_LENGTH = 256;
const MAX_IDEMPOTENCY_LENGTH = 256;

const TOKEN_PREFIX = 'plumb_';
const TOKEN_PATTERN = /^plumb_[A-Za-z0-9_-]{43}$/;
const ASSET_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DATA_URI_PATTERN = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

const DEFAULT_SAMPLE_DIR = path.resolve(__dirname, '..', 'target');
const NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

const BUNDLED_SAMPLES = new Map([
  ['sample-floor-plan', 'sample-ground.png'],
  ['sample-site-plan', 'sample-revision.png'],
  ['sample-elevation', 'sample-detail.png'],
]);

const sampleCache = new Map();

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev >= 1),
  updated INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revisions (
  project_id TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev >= 1),
  actor TEXT NOT NULL,
  updated INTEGER NOT NULL,
  name TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (project_id, rev),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS assets (
  project_id TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  src TEXT NOT NULL,
  words_json TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (project_id, key),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  write_access INTEGER NOT NULL CHECK (write_access IN (0, 1)),
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS grants_project_active_idx
  ON grants (project_id, revoked_at, expires);

CREATE TABLE IF NOT EXISTS receipts (
  project_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  rev INTEGER NOT NULL CHECK (rev >= 1),
  created INTEGER NOT NULL,
  PRIMARY KEY (project_id, grant_id, request_id),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  FOREIGN KEY (grant_id) REFERENCES grants(id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, rev) REFERENCES revisions(project_id, rev) ON DELETE RESTRICT
);

CREATE TRIGGER IF NOT EXISTS projects_no_delete
BEFORE DELETE ON projects
BEGIN
  SELECT RAISE(ABORT, 'projects cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS revisions_no_update
BEFORE UPDATE ON revisions
BEGIN
  SELECT RAISE(ABORT, 'revisions are immutable');
END;

CREATE TRIGGER IF NOT EXISTS revisions_no_delete
BEFORE DELETE ON revisions
BEGIN
  SELECT RAISE(ABORT, 'revisions are immutable');
END;

CREATE TRIGGER IF NOT EXISTS assets_no_update
BEFORE UPDATE ON assets
BEGIN
  SELECT RAISE(ABORT, 'assets are immutable');
END;

CREATE TRIGGER IF NOT EXISTS assets_no_delete
BEFORE DELETE ON assets
BEGIN
  SELECT RAISE(ABORT, 'assets are immutable');
END;

CREATE TRIGGER IF NOT EXISTS grants_immutable_fields
BEFORE UPDATE ON grants
WHEN NEW.id IS NOT OLD.id
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.token_hash IS NOT OLD.token_hash
  OR NEW.write_access IS NOT OLD.write_access
  OR NEW.expires IS NOT OLD.expires
  OR NEW.created IS NOT OLD.created
  OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NOT OLD.revoked_at)
BEGIN
  SELECT RAISE(ABORT, 'grant fields are immutable');
END;

CREATE TRIGGER IF NOT EXISTS grants_no_delete
BEFORE DELETE ON grants
BEGIN
  SELECT RAISE(ABORT, 'grants cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS receipts_no_update
BEFORE UPDATE ON receipts
BEGIN
  SELECT RAISE(ABORT, 'receipts are immutable');
END;

CREATE TRIGGER IF NOT EXISTS receipts_no_delete
BEFORE DELETE ON receipts
BEGIN
  SELECT RAISE(ABORT, 'receipts are immutable');
END;
`;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNonEmptyString(value, label, maxLength) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new Error(`Invalid ${label}`);
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function assertRevision(rev) {
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) {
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

function serializeJson(value, maxBytes, label) {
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

function validateProject(project, expectedId) {
  if (!isPlainObject(project)) {
    throw new Error('Project must be an object');
  }
  if (Object.hasOwn(project, 'id') && project.id !== undefined) {
    if (typeof project.id !== 'string' || (expectedId !== undefined && project.id !== expectedId)) {
      throw new Error('Cross-project access denied');
    }
  }
  let name = 'Untitled project';
  if (project.name !== undefined) {
    if (typeof project.name !== 'string' || project.name.length > MAX_NAME_LENGTH) {
      throw new Error('Invalid project name');
    }
    if (CONTROL_CHAR_PATTERN.test(project.name)) {
      throw new Error('Invalid project name');
    }
    name = project.name.trim() || 'Untitled project';
  }
  const sheetAssetKeys = [];
  if (project.sheets !== undefined) {
    if (!Array.isArray(project.sheets)) {
      throw new Error('Project sheets must be an array');
    }
    for (const sheet of project.sheets) {
      if (!isPlainObject(sheet)) {
        throw new Error('Sheet must be an object');
      }
      sheetAssetKeys.push(assertAssetKey(sheet.asset));
    }
  }
  const data = serializeJson(project, MAX_PROJECT_BYTES, 'Project');
  return { name, data, parsed: JSON.parse(data), sheetAssetKeys };
}

function validateAssetValue(value) {
  if (!isPlainObject(value)) {
    throw new Error('Asset must be an object');
  }
  const allowedKeys = Object.keys(value);
  for (const k of allowedKeys) {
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
  const wordsJson = serializeJson(words, MAX_WORDS_JSON_BYTES, 'Asset words');
  const text = value.text === undefined ? '' : value.text;
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw new Error('Asset text must be a bounded string');
  }
  return { src: value.src, wordsJson, text };
}

function normalizeAssetsMap(assets) {
  if (assets === undefined) {
    return [];
  }
  if (!isPlainObject(assets)) {
    throw new Error('Assets must be an object');
  }
  const entries = [];
  for (const key of Object.keys(assets)) {
    assertAssetKey(key);
    if (BUNDLED_SAMPLES.has(key)) {
      throw new Error('Asset key is reserved');
    }
    entries.push({ key, ...validateAssetValue(assets[key]) });
  }
  return entries;
}

function resolveSampleDir(options) {
  if (options === undefined) {
    return DEFAULT_SAMPLE_DIR;
  }
  if (!isPlainObject(options)) {
    throw new Error('Invalid store options');
  }
  if (options.sampleDir === undefined) {
    return DEFAULT_SAMPLE_DIR;
  }
  if (typeof options.sampleDir !== 'string' || options.sampleDir.trim().length === 0 || options.sampleDir.includes('\0')) {
    throw new Error('Invalid sample directory');
  }
  return path.resolve(options.sampleDir);
}

function loadBundledSample(sampleDir, key) {
  const filename = BUNDLED_SAMPLES.get(key);
  if (!filename) {
    return null;
  }
  const filePath = path.join(sampleDir, filename);
  if (path.dirname(filePath) !== sampleDir || path.basename(filePath) !== filename) {
    throw new Error('Bundled sample asset path is invalid');
  }
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error('Bundled sample asset is unavailable');
    }
    throw err;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Bundled sample asset must be a regular file');
  }
  if (stat.size <= 0 || stat.size > MAX_ASSET_BYTES) {
    throw new Error('Invalid bundled sample asset size');
  }
  const cached = sampleCache.get(filePath);
  if (
    cached &&
    cached.ino === stat.ino &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs
  ) {
    return { src: cached.src, words: [], text: '' };
  }
  let fd;
  let bytes;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new Error('Bundled sample asset must be a regular file');
    }
    if (fstat.size <= 0 || fstat.size > MAX_ASSET_BYTES) {
      throw new Error('Invalid bundled sample asset size');
    }
    bytes = fs.readFileSync(fd);
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Bundled sample asset is not a valid PNG');
  }
  const src = `data:image/png;base64,${bytes.toString('base64')}`;
  sampleCache.set(filePath, {
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    src,
  });
  return { src, words: [], text: '' };
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function hashString(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function timingSafeEqualString(a, b) {
  return crypto.timingSafeEqual(hashString(a), hashString(b));
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length % 2 !== 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function chmodPrivate(filePath) {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    if (!err || (err.code !== 'ENOENT' && err.code !== 'EINVAL' && err.code !== 'ENOTSUP')) {
      throw err;
    }
  }
}

function prepareDatabasePath(dbPath) {
  if (dbPath === ':memory:') {
    return ':memory:';
  }
  if (typeof dbPath !== 'string' || dbPath.trim().length === 0 || dbPath.includes('\0')) {
    throw new Error('Invalid database path');
  }
  const resolved = path.resolve(dbPath);
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  let stat = null;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
  if (stat !== null) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('Database path must be a regular file');
    }
  } else {
    try {
      const fd = fs.openSync(
        resolved,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR,
        0o600,
      );
      fs.closeSync(fd);
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }
      const existing = fs.lstatSync(resolved);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error('Database path must be a regular file');
      }
    }
  }
  chmodPrivate(resolved);
  return resolved;
}

function openStore(dbPath, options) {
  const sampleDir = resolveSampleDir(options);
  const target = prepareDatabasePath(dbPath);
  const db = new DatabaseSync(target);
  let closed = false;

  try {
    if (typeof db.enableDefensive === 'function') {
      db.enableDefensive(true);
    }
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA trusted_schema = OFF;');
    db.exec('PRAGMA secure_delete = ON;');
    db.exec('PRAGMA temp_store = MEMORY;');
    db.exec('PRAGMA busy_timeout = 5000;');
    if (target !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = FULL;');
      chmodPrivate(target);
      chmodPrivate(`${target}-wal`);
      chmodPrivate(`${target}-shm`);
    }
    db.exec(SCHEMA_SQL);
    if (target !== ':memory:') {
      chmodPrivate(`${target}-wal`);
      chmodPrivate(`${target}-shm`);
    }
  } catch (err) {
    try {
      db.close();
    } catch {
      // Preserve initialization error.
    }
    throw err;
  }

  const stmts = {
    listProjects: db.prepare(
      'SELECT id, name, rev, updated, archived FROM projects ORDER BY updated DESC, id ASC',
    ),
    getProject: db.prepare(
      'SELECT id, name, rev, updated, archived, data FROM projects WHERE id = ?',
    ),
    projectExists: db.prepare('SELECT id, archived FROM projects WHERE id = ?'),
    insertProject: db.prepare(
      'INSERT INTO projects (id, name, rev, updated, archived, data) VALUES (?, ?, ?, ?, 0, ?)',
    ),
    updateProject: db.prepare(
      'UPDATE projects SET name = ?, rev = ?, updated = ?, data = ? WHERE id = ? AND rev = ? AND archived = 0',
    ),
    updateArchive: db.prepare(
      'UPDATE projects SET rev = ?, updated = ?, archived = ? WHERE id = ? AND rev = ?',
    ),
    insertRevision: db.prepare(
      'INSERT INTO revisions (project_id, rev, actor, updated, name, data) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    listHistory: db.prepare(
      'SELECT rev, actor, updated, name FROM revisions WHERE project_id = ? ORDER BY rev DESC',
    ),
    getRevision: db.prepare(
      'SELECT rev, data FROM revisions WHERE project_id = ? AND rev = ?',
    ),
    getAssetOwner: db.prepare(
      'SELECT project_id, src, words_json, text FROM assets WHERE key = ?',
    ),
    getAssetForProject: db.prepare(
      'SELECT src, words_json, text FROM assets WHERE project_id = ? AND key = ?',
    ),
    insertAsset: db.prepare(
      'INSERT INTO assets (project_id, key, src, words_json, text) VALUES (?, ?, ?, ?, ?)',
    ),
    insertGrant: db.prepare(
      'INSERT INTO grants (id, project_id, token_hash, write_access, created, expires, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
    ),
    listActiveGrants: db.prepare(
      'SELECT id, write_access, expires FROM grants WHERE project_id = ? AND revoked_at IS NULL AND expires > ? ORDER BY created DESC, id ASC',
    ),
    getGrantForProject: db.prepare(
      'SELECT id, revoked_at FROM grants WHERE id = ? AND project_id = ?',
    ),
    revokeGrant: db.prepare(
      'UPDATE grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND project_id = ?',
    ),
    getGrantByHash: db.prepare(
      'SELECT id, project_id, token_hash, write_access, expires, revoked_at FROM grants WHERE token_hash = ?',
    ),
    getReceipt: db.prepare(
      `SELECT r.fingerprint, r.rev, v.data
         FROM receipts r
         JOIN revisions v ON v.project_id = r.project_id AND v.rev = r.rev
        WHERE r.project_id = ? AND r.grant_id = ? AND r.request_id = ?`,
    ),
    insertReceipt: db.prepare(
      'INSERT INTO receipts (project_id, grant_id, request_id, fingerprint, rev, created) VALUES (?, ?, ?, ?, ?, ?)',
    ),
  };

  function ensureOpen() {
    if (closed) {
      throw new Error('Store is closed');
    }
  }

  function withWriteTx(fn) {
    ensureOpen();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve original error.
      }
      throw err;
    }
  }

  function withReadTx(fn) {
    ensureOpen();
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve original error.
      }
      throw err;
    }
  }

  function requireProject(id) {
    assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
    const row = stmts.getProject.get(id);
    if (!row) {
      throw new Error('Project not found');
    }
    return row;
  }

  function checkSheetAssetOwnership(projectId, sheetAssetKeys) {
    for (const key of sheetAssetKeys) {
      if (BUNDLED_SAMPLES.has(key)) {
        continue;
      }
      const existing = stmts.getAssetOwner.get(key);
      if (existing && existing.project_id !== projectId) {
        throw new Error('Cross-project asset reference denied');
      }
    }
  }

  function storeAssets(projectId, assetEntries) {
    for (const entry of assetEntries) {
      const existing = stmts.getAssetOwner.get(entry.key);
      if (existing) {
        if (existing.project_id !== projectId) {
          throw new Error('Cross-project asset key conflict');
        }
        if (
          existing.src !== entry.src ||
          existing.words_json !== entry.wordsJson ||
          existing.text !== entry.text
        ) {
          throw new Error('Asset is immutable');
        }
        continue;
      }
      stmts.insertAsset.run(projectId, entry.key, entry.src, entry.wordsJson, entry.text);
    }
  }

  function authorizeInternal(token) {
    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      token.length > MAX_TOKEN_LENGTH ||
      !TOKEN_PATTERN.test(token)
    ) {
      throw new Error('Invalid or expired grant');
    }
    const tokenHash = hashToken(token);
    const row = stmts.getGrantByHash.get(tokenHash);
    if (!row || !timingSafeEqualHex(row.token_hash, tokenHash)) {
      throw new Error('Invalid or expired grant');
    }
    const now = Date.now();
    if (row.revoked_at !== null || row.expires <= now) {
      throw new Error('Invalid or expired grant');
    }
    return {
      projectId: row.project_id,
      grantId: row.id,
      write: row.write_access === 1,
      expires: row.expires,
    };
  }

  function lookupReceiptInternal(auth, requestId, fingerprint) {
    const row = stmts.getReceipt.get(auth.projectId, auth.grantId, requestId);
    if (!row) {
      return null;
    }
    if (!timingSafeEqualString(row.fingerprint, fingerprint)) {
      throw new Error('Idempotency key reused with different fingerprint');
    }
    return {
      id: auth.projectId,
      rev: row.rev,
      project: JSON.parse(row.data),
    };
  }

  function list() {
    ensureOpen();
    return stmts.listProjects.all().map((row) => ({
      id: row.id,
      name: row.name,
      rev: row.rev,
      updated: row.updated,
      archived: row.archived === 1,
    }));
  }

  function create(project, assets = {}) {
    const validated = validateProject(project);
    const assetEntries = normalizeAssetsMap(assets);
    return withWriteTx(() => {
      const id = crypto.randomUUID();
      const rev = 1;
      const now = Date.now();
      checkSheetAssetOwnership(id, validated.sheetAssetKeys);
      stmts.insertProject.run(id, validated.name, rev, now, validated.data);
      stmts.insertRevision.run(id, rev, 'desktop', now, validated.name, validated.data);
      storeAssets(id, assetEntries);
      return { id, rev, project: validated.parsed };
    });
  }

  function read(id) {
    ensureOpen();
    const row = requireProject(id);
    return {
      id: row.id,
      rev: row.rev,
      project: JSON.parse(row.data),
    };
  }

  // Fence the final synchronous publication against other SQLite writers.
  // Build and fsync the staged file before taking this short reservation.
  function publishAtRevision(id, rev, commit) {
    assertRevision(rev);
    return withWriteTx(() => {
      const row = requireProject(id);
      if (row.archived === 1) throw new Error('Project is archived');
      if (row.rev !== rev) throw new Error('Stale revision');
      commit();
    });
  }

  function asset(id, key) {
    ensureOpen();
    assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
    assertAssetKey(key);
    const projectRow = stmts.projectExists.get(id);
    if (!projectRow) {
      throw new Error('Project not found');
    }
    const row = stmts.getAssetForProject.get(id, key);
    if (row) {
      return {
        src: row.src,
        words: JSON.parse(row.words_json),
        text: row.text,
      };
    }
    if (BUNDLED_SAMPLES.has(key)) {
      return loadBundledSample(sampleDir, key);
    }
    return null;
  }

  function save(id, rev, project, assets = {}, actor = 'desktop') {
    assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
    assertRevision(rev);
    assertNonEmptyString(actor, 'actor', MAX_ACTOR_LENGTH);
    const validated = validateProject(project, id);
    const assetEntries = normalizeAssetsMap(assets);
    return withWriteTx(() => {
      const current = stmts.getProject.get(id);
      if (!current) {
        throw new Error('Project not found');
      }
      if (current.archived === 1) {
        throw new Error('Project is archived');
      }
      if (current.rev !== rev) {
        throw new Error('Stale revision');
      }
      checkSheetAssetOwnership(id, validated.sheetAssetKeys);
      storeAssets(id, assetEntries);
      const nextRev = current.rev + 1;
      const now = Date.now();
      const info = stmts.updateProject.run(
        validated.name,
        nextRev,
        now,
        validated.data,
        id,
        rev,
      );
      if (info.changes !== 1) {
        throw new Error('Stale revision');
      }
      stmts.insertRevision.run(id, nextRev, actor, now, validated.name, validated.data);
      return { id, rev: nextRev, project: validated.parsed };
    });
  }

  function archive(id, rev, archived) {
    assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
    assertRevision(rev);
    if (typeof archived !== 'boolean') {
      throw new Error('archived must be a boolean');
    }
    return withWriteTx(() => {
      const current = stmts.getProject.get(id);
      if (!current) {
        throw new Error('Project not found');
      }
      if (current.rev !== rev) {
        throw new Error('Stale revision');
      }
      const nextRev = current.rev + 1;
      const now = Date.now();
      const flag = archived ? 1 : 0;
      const info = stmts.updateArchive.run(nextRev, now, flag, id, rev);
      if (info.changes !== 1) {
        throw new Error('Stale revision');
      }
      stmts.insertRevision.run(id, nextRev, 'desktop', now, current.name, current.data);
      return { id, rev: nextRev, archived };
    });
  }

  function history(id) {
    ensureOpen();
    requireProject(id);
    return stmts.listHistory.all(id).map((row) => ({
      rev: row.rev,
      actor: row.actor,
      updated: row.updated,
      name: row.name,
    }));
  }

  function revision(id, rev) {
    ensureOpen();
    assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
    assertRevision(rev);
    const projectRow = stmts.projectExists.get(id);
    if (!projectRow) {
      throw new Error('Project not found');
    }
    const row = stmts.getRevision.get(id, rev);
    if (!row) {
      throw new Error('Revision not found');
    }
    return {
      id,
      rev: row.rev,
      project: JSON.parse(row.data),
    };
  }

  function issue(id, write, ttlMinutes) {
    assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
    if (typeof write !== 'boolean') {
      throw new Error('write must be a boolean');
    }
    if (
      typeof ttlMinutes !== 'number' ||
      !Number.isFinite(ttlMinutes) ||
      ttlMinutes <= 0 ||
      ttlMinutes > MAX_TTL_MINUTES
    ) {
      throw new Error('Invalid grant TTL');
    }
    return withWriteTx(() => {
      const projectRow = stmts.projectExists.get(id);
      if (!projectRow) {
        throw new Error('Project not found');
      }
      if (write && projectRow.archived === 1) {
        throw new Error('Cannot issue write grant for archived project');
      }
      const grantId = crypto.randomUUID();
      const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
      const tokenHash = hashToken(token);
      const now = Date.now();
      const ttlMs = Math.max(1, Math.floor(ttlMinutes * 60_000));
      const expires = now + ttlMs;
      stmts.insertGrant.run(grantId, id, tokenHash, write ? 1 : 0, now, expires);
      return { token, id: grantId, expires };
    });
  }

  function grants(id) {
    ensureOpen();
    assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
    const projectRow = stmts.projectExists.get(id);
    if (!projectRow) {
      throw new Error('Project not found');
    }
    const now = Date.now();
    return stmts.listActiveGrants.all(id, now).map((row) => ({
      id: row.id,
      write: row.write_access === 1,
      expires: row.expires,
    }));
  }

  function revoke(id, grantId) {
    assertNonEmptyString(id, 'project id', MAX_KEY_LENGTH);
    assertNonEmptyString(grantId, 'grant id', MAX_KEY_LENGTH);
    return withWriteTx(() => {
      const projectRow = stmts.projectExists.get(id);
      if (!projectRow) {
        throw new Error('Project not found');
      }
      const row = stmts.getGrantForProject.get(grantId, id);
      if (!row) {
        throw new Error('Grant not found');
      }
      stmts.revokeGrant.run(Date.now(), grantId, id);
      return { id: grantId, revoked: true };
    });
  }

  function authorize(token) {
    ensureOpen();
    return authorizeInternal(token);
  }

  function receipt(token, requestId, fingerprint) {
    assertNonEmptyString(requestId, 'request id', MAX_IDEMPOTENCY_LENGTH);
    assertNonEmptyString(fingerprint, 'fingerprint', MAX_IDEMPOTENCY_LENGTH);
    return withReadTx(() => {
      const auth = authorizeInternal(token);
      if (!auth.write) {
        throw new Error('Write access required');
      }
      return lookupReceiptInternal(auth, requestId, fingerprint);
    });
  }

  function agentSave(token, rev, project, requestId, fingerprint) {
    assertRevision(rev);
    assertNonEmptyString(requestId, 'request id', MAX_IDEMPOTENCY_LENGTH);
    assertNonEmptyString(fingerprint, 'fingerprint', MAX_IDEMPOTENCY_LENGTH);
    return withWriteTx(() => {
      const auth = authorizeInternal(token);
      if (!auth.write) {
        throw new Error('Write access required');
      }
      const existingReceipt = lookupReceiptInternal(auth, requestId, fingerprint);
      if (existingReceipt !== null) {
        return existingReceipt;
      }
      const validated = validateProject(project, auth.projectId);
      const current = stmts.getProject.get(auth.projectId);
      if (!current) {
        throw new Error('Project not found');
      }
      if (current.archived === 1) {
        throw new Error('Project is archived');
      }
      if (current.rev !== rev) {
        throw new Error('Stale revision');
      }
      checkSheetAssetOwnership(auth.projectId, validated.sheetAssetKeys);
      const nextRev = current.rev + 1;
      const now = Date.now();
      const actor = `agent:${auth.grantId}`;
      const info = stmts.updateProject.run(
        validated.name,
        nextRev,
        now,
        validated.data,
        auth.projectId,
        rev,
      );
      if (info.changes !== 1) {
        throw new Error('Stale revision');
      }
      stmts.insertRevision.run(
        auth.projectId,
        nextRev,
        actor,
        now,
        validated.name,
        validated.data,
      );
      stmts.insertReceipt.run(
        auth.projectId,
        auth.grantId,
        requestId,
        fingerprint,
        nextRev,
        now,
      );
      return { id: auth.projectId, rev: nextRev, project: validated.parsed };
    });
  }

  function close() {
    if (closed) {
      return;
    }
    closed = true;
    db.close();
  }

  return {
    list,
    create,
    read,
    publishAtRevision,
    asset,
    save,
    archive,
    history,
    revision,
    close,
    issue,
    grants,
    revoke,
    authorize,
    agentSave,
    receipt,
  };
}

module.exports = { openStore };
