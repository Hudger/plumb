'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const controls = /[\u0000-\u001f\u007f]/;
const secureBackends = new Set(['keychain_access', 'dpapi', 'gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);
const receiptModes = new Set(['chat', 'quantities', 'geometry', 'drawing', 'survey']);

function cleanReceipt(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid receipt');
  const keys = Object.keys(value);
  if (keys.length !== (value.mode === 'survey' ? 7 : 5) || !['mode', 'historyCount', 'rev', 'sheet', 'model'].every(key => keys.includes(key))) {
    throw new Error('Invalid receipt');
  }
  const { mode, historyCount, rev, sheet, model } = value;
  if (!receiptModes.has(mode)) throw new Error('Invalid receipt');
  if (!Number.isSafeInteger(historyCount) || historyCount < 0) throw new Error('Invalid receipt');
  if (!Number.isSafeInteger(rev) || rev < 0) throw new Error('Invalid receipt');
  if (!Number.isSafeInteger(sheet) || sheet < 0) throw new Error('Invalid receipt');
  if (mode === 'chat' && (rev !== 0 || sheet !== 0)) throw new Error('Invalid receipt');
  if (typeof model !== 'string' || !model.trim() || model.length > 128 || controls.test(model)) {
    throw new Error('Invalid receipt');
  }
  const result = { mode, historyCount, rev, sheet, model: model.trim() };
  if (mode === 'survey') {
    const {pages,calls}=value;
    if (historyCount || sheet || !Array.isArray(pages) || !pages.length || pages.length>12 ||
        !pages.every(n=>Number.isInteger(n) && n>=1 && n<=10000) || new Set(pages).size!==pages.length ||
        !Number.isInteger(calls) || calls<pages.length*2 || calls>pages.length*3) throw new Error('Invalid receipt');
    Object.assign(result,{pages,calls});
  }
  return result;
}

function storedReceipt(value) {
  if (typeof value !== 'string') return null;
  try { return cleanReceipt(JSON.parse(value)); } catch { return null; }
}

function text(value, label, limit = 512) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || controls.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function endpoint(value) {
  text(value, 'endpoint', 4096);
  if (value !== value.trim() || /[?#\\]/.test(value) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value) || /^[a-z]+:\/\/[^/]*@/i.test(value)) throw new Error('Invalid endpoint');
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid endpoint'); }
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' ||
    (net.isIP(url.hostname) === 4 && url.hostname.startsWith('127.'));
  if (url.username || url.password || url.pathname === '/' ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
    throw new Error('Invalid endpoint');
  }
  return url.href;
}

function privatePath(filename) {
  if (filename === ':memory:') return filename;
  if (typeof filename !== 'string' || !filename.trim() || filename.includes('\0')) throw new Error('Invalid database path');
  const target = path.resolve(filename);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    const fd = fs.openSync(target, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
    fs.closeSync(fd);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Database path must be a regular file');
  }
  chmodPrivate(target);
  return target;
}

function chmodPrivate(filename) {
  try { fs.chmodSync(filename, 0o600); } catch (err) {
    if (!['ENOENT', 'EINVAL', 'ENOTSUP'].includes(err.code)) throw err;
  }
}

function openChats({ filename, safeStorage } = {}) {
  const target = privatePath(filename);
  const db = new DatabaseSync(target);
  const memoryKeys = new Map();
  let closed = false;
  try {
    if (typeof db.enableDefensive === 'function') db.enableDefensive(true);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=5000;');
    if (target !== ':memory:') db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_profiles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, protocol TEXT NOT NULL,
        url TEXT NOT NULL, model TEXT NOT NULL, secret BLOB, session_only INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_threads (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, profile_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_threads_project ON chat_threads(project_id);
      CREATE TABLE IF NOT EXISTS chat_messages (
        thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
        PRIMARY KEY(thread_id, position)
      );
      CREATE TABLE IF NOT EXISTS chat_receipts (
        thread_id TEXT NOT NULL, position INTEGER NOT NULL, receipt TEXT NOT NULL,
        PRIMARY KEY(thread_id, position),
        FOREIGN KEY(thread_id, position) REFERENCES chat_messages(thread_id, position) ON DELETE CASCADE
      );
    `);
    if (target !== ':memory:') for (const file of [target, `${target}-wal`, `${target}-shm`]) chmodPrivate(file);
  } catch (err) { db.close(); throw err; }

  function ensureOpen() { if (closed) throw new Error('Store is closed'); }
  function transaction(fn) {
    ensureOpen();
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (err) { try { db.exec('ROLLBACK'); } catch {} throw err; }
  }
  function secure() {
    try {
      return !!safeStorage && safeStorage.isEncryptionAvailable() &&
        secureBackends.has(safeStorage.getSelectedStorageBackend());
    } catch { return false; }
  }
  function profile(row) {
    return { id: row.id, name: row.name, protocol: row.protocol, url: row.url, model: row.model,
      hasKey: row.secret !== null || memoryKeys.has(row.id), sessionOnly: !!row.session_only };
  }
  function findProfile(id) {
    text(id, 'profile id', 128);
    const row = db.prepare('SELECT * FROM chat_profiles WHERE id=?').get(id);
    if (!row) throw new Error('Profile not found');
    return row;
  }
  function read(projectId, threadId) {
    ensureOpen(); text(projectId, 'project id', 128); text(threadId, 'thread id', 128);
    const row = db.prepare('SELECT id,title,profile_id FROM chat_threads WHERE id=? AND project_id=?').get(threadId, projectId);
    if (!row) throw new Error('Thread not found');
    const messages = db.prepare(`SELECT role,text,receipt FROM chat_messages
      LEFT JOIN chat_receipts USING (thread_id,position) WHERE thread_id=? ORDER BY position`).all(threadId)
      .map(({ role, text, receipt }) => {
        const message = { role, text };
        if (role === 'assistant' && receipt !== null) {
          const parsed = storedReceipt(receipt);
          if (parsed) message.receipt = parsed;
        }
        return message;
      });
    return { id: row.id, title: row.title, profileId: row.profile_id, messages };
  }
  function addProfile(input) {
    ensureOpen();
    if (!input || typeof input !== 'object') throw new Error('Invalid profile');
    const name = text(input.name, 'name');
    const model = text(input.model, 'model');
    const protocol = input.protocol;
    if (!['chat', 'responses', 'messages', 'codex'].includes(protocol)) throw new Error('Invalid protocol');
    let url = '';
    let key = '';
    if (protocol === 'codex') {
      if ((input.url != null && input.url !== '') || (input.api_key != null && input.api_key !== '')) throw new Error('Invalid codex profile');
    } else {
      url = endpoint(input.url);
      if (input.api_key) key = text(input.api_key, 'API key', 16384);
    }
    const id = crypto.randomUUID();
    let secret = null;
    let sessionOnly = false;
    if (key) {
      if (secure()) {
        try {
          const encrypted = safeStorage.encryptString(key);
          if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw new Error('Invalid ciphertext');
          secret = encrypted;
        } catch { sessionOnly = true; }
      } else sessionOnly = true;
    }
    db.prepare('INSERT INTO chat_profiles VALUES (?,?,?,?,?,?,?)').run(id, name, protocol, url, model, secret, sessionOnly ? 1 : 0);
    if (sessionOnly) memoryKeys.set(id, key);
    return profile(findProfile(id));
  }
  function append({ projectId, threadId, profileId, user, assistant, receipt }) {
    text(projectId, 'project id', 128); text(profileId, 'profile id', 128);
    if (typeof threadId !== 'string' || threadId.length > 128 || controls.test(threadId)) throw new Error('Invalid thread id');
    for (const message of [user, assistant]) {
      if (typeof message !== 'string' || !message.trim() || Buffer.byteLength(message) > 1024 * 1024) throw new Error('Invalid message');
    }
    const activity = receipt === undefined ? null : JSON.stringify(cleanReceipt(receipt));
    return transaction(() => {
      findProfile(profileId);
      let id = threadId;
      if (!id) {
        id = crypto.randomUUID();
        const title = user.trim().replace(/\s+/g, ' ').slice(0, 100);
        db.prepare('INSERT INTO chat_threads VALUES (?,?,?,?)').run(id, projectId, title, profileId);
      } else {
        const existing = db.prepare('SELECT profile_id FROM chat_threads WHERE id=? AND project_id=?').get(id, projectId);
        if (!existing) throw new Error('Thread not found');
        if (existing.profile_id !== profileId) throw new Error('Thread profile mismatch');
      }
      const { count } = db.prepare('SELECT count(*) AS count FROM chat_messages WHERE thread_id=?').get(id);
      if (count + 2 > 200) throw new Error('Message limit reached; start a new thread');
      const insert = db.prepare('INSERT INTO chat_messages (thread_id,position,role,text) VALUES (?,?,?,?)');
      insert.run(id, count, 'user', user); insert.run(id, count + 1, 'assistant', assistant);
      if (activity) db.prepare('INSERT INTO chat_receipts VALUES (?,?,?)').run(id, count + 1, activity);
      return read(projectId, id);
    });
  }
  return {
    profiles() { ensureOpen(); return db.prepare('SELECT * FROM chat_profiles ORDER BY rowid').all().map(profile); },
    addProfile,
    removeProfile(id) { transaction(() => { findProfile(id); db.prepare('DELETE FROM chat_profiles WHERE id=?').run(id); }); memoryKeys.delete(id); },
    credentials(id) {
      ensureOpen(); const row = findProfile(id); let key = memoryKeys.get(id) || '';
      if (row.secret !== null) {
        if (!secure()) throw new Error('Secure storage unavailable');
        try { key = safeStorage.decryptString(Buffer.from(row.secret)); } catch { throw new Error('Secure storage unavailable'); }
      }
      return { ...profile(row), key };
    },
    threads(projectId) { ensureOpen(); text(projectId, 'project id', 128); return db.prepare('SELECT id,title,profile_id FROM chat_threads WHERE project_id=? ORDER BY rowid DESC').all(projectId).map(row => ({ id: row.id, title: row.title, profileId: row.profile_id })); },
    read, append,
    removeThread(projectId, threadId) { transaction(() => { read(projectId, threadId); db.prepare('DELETE FROM chat_threads WHERE project_id=? AND id=?').run(projectId, threadId); }); },
    close() { if (!closed) { closed = true; memoryKeys.clear(); db.close(); } },
  };
}

module.exports = { openChats };
