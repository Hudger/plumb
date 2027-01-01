import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, lstatSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { openChats } = createRequire(import.meta.url)('../desktop/chat-store.cjs');
const vault = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptString: (s) => Buffer.from([...Buffer.from(s)].map(b => b ^ 0xa5)),
  decryptString: (b) => Buffer.from([...b].map(n => n ^ 0xa5)).toString(),
};
const spec = { name: 'Synthetic', protocol: 'chat', url: 'https://example.test/v1/chat', model: 'example', api_key: 'unique-synthetic-key' };
function file() { return path.join(mkdtempSync(path.join(tmpdir(), 'plumb-chat-')), 'chats.sqlite'); }

test('encrypted credentials persist without appearing in rows or database; removal leaves history', () => {
  const filename = file();
  let store = openChats({ filename, safeStorage: vault });
  const p = store.addProfile(spec);
  assert.deepEqual(p, { id: p.id, name: spec.name, protocol: spec.protocol, url: spec.url, model: spec.model, hasKey: true, sessionOnly: false });
  assert.equal(store.credentials(p.id).key, spec.api_key);
  const thread = store.append({ projectId: 'a', threadId: '', profileId: p.id, user: 'hello', assistant: 'hi' });
  assert.deepEqual(thread.messages, [{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'hi' }]);
  assert.equal(lstatSync(filename).mode & 0o777, 0o600);
  store.close();
  assert.equal(readFileSync(filename).includes(Buffer.from(spec.api_key)), false);
  const raw = new DatabaseSync(filename);
  const row = raw.prepare('SELECT * FROM chat_profiles').get();
  assert.equal(JSON.stringify(row).includes(spec.api_key), false);
  raw.close();
  store = openChats({ filename, safeStorage: vault });
  assert.equal(store.credentials(p.id).key, spec.api_key);
  assert.deepEqual(store.read('a', thread.id), thread);
  store.removeProfile(p.id);
  assert.throws(() => store.credentials(p.id), /not found/i);
  assert.deepEqual(store.read('a', thread.id), thread);
  assert.throws(() => store.append({ projectId: 'a', threadId: thread.id, profileId: p.id, user: 'x', assistant: 'y' }), /profile not found/i);
  store.close();
});

test('missing or insecure vault keeps key only for the open session', () => {
  for (const safeStorage of [undefined, { ...vault, getSelectedStorageBackend: () => 'basic_text' }, { ...vault, encryptString: () => { throw Error('failure'); } }]) {
    const filename = file();
    let store = openChats({ filename, safeStorage });
    const p = store.addProfile(spec);
    assert.equal(p.sessionOnly, true);
    assert.equal(p.hasKey, true);
    assert.equal(store.credentials(p.id).key, spec.api_key);
    store.close();
    assert.equal(readFileSync(filename).includes(Buffer.from(spec.api_key)), false);
    store = openChats({ filename, safeStorage });
    assert.equal(store.profiles()[0].hasKey, false);
    assert.equal(store.credentials(p.id).key, '');
    store.close();
  }
});

test('thread binding, atomic pairs, budget and deletion', () => {
  const store = openChats({ filename: ':memory:', safeStorage: vault });
  const p = store.addProfile(spec);
  const other = store.addProfile({ ...spec, name: 'Other' });
  const pair = { projectId: 'a', threadId: '', profileId: p.id, user: 'one', assistant: 'two' };
  const t = store.append(pair);
  assert.deepEqual(store.threads('b'), []);
  assert.throws(() => store.read('b', t.id), /not found/i);
  assert.throws(() => store.removeThread('b', t.id), /not found/i);
  assert.throws(() => store.append({ ...pair, threadId: t.id, projectId: 'b' }), /not found/i);
  assert.throws(() => store.append({ ...pair, threadId: t.id, profileId: other.id }), /profile mismatch/i);
  assert.throws(() => store.append({ ...pair, threadId: t.id, assistant: '' }), /invalid message/i);
  assert.equal(store.read('a', t.id).messages.length, 2);
  for (let i = 0; i < 99; i++) store.append({ ...pair, threadId: t.id });
  assert.throws(() => store.append({ ...pair, threadId: t.id }), /new thread/i);
  assert.equal(store.read('a', t.id).messages.length, 200);
  store.removeThread('a', t.id);
  assert.throws(() => store.read('a', t.id), /not found/i);
  store.close();
});

test('assistant receipts stay optional, structured and additive', () => {
  const store = openChats({ filename: ':memory:', safeStorage: vault });
  const p = store.addProfile(spec);
  const receipt = { mode: 'geometry', historyCount: 4, rev: 7, sheet: 2, model: 'gpt-short' };
  const thread = store.append({ projectId: 'a', threadId: '', profileId: p.id, user: 'question', assistant: 'answer', receipt });
  assert.deepEqual(thread.messages, [
    { role: 'user', text: 'question' },
    { role: 'assistant', text: 'answer', receipt },
  ]);
  assert.deepEqual(store.read('a', thread.id).messages, thread.messages);
  const plain = store.append({ projectId: 'a', threadId: thread.id, profileId: p.id, user: 'next', assistant: 'plain' });
  assert.deepEqual(plain.messages[2], { role: 'user', text: 'next' });
  assert.deepEqual(plain.messages[3], { role: 'assistant', text: 'plain' });
  assert.equal('receipt' in plain.messages[3], false);
  const chatReceipt = { mode: 'chat', historyCount: 0, rev: 0, sheet: 0, model: 'gpt-short' };
  const chatTurn = store.append({ projectId: 'a', threadId: thread.id, profileId: p.id, user: 'chat', assistant: 'reply', receipt: chatReceipt });
  assert.deepEqual(chatTurn.messages[5], { role: 'assistant', text: 'reply', receipt: chatReceipt });
  const base = { projectId: 'a', threadId: thread.id, profileId: p.id, user: 'x', assistant: 'y' };
  for (const bad of [
    { ...receipt, mode: 'other' },
    { ...receipt, extra: 'metadata' },
    { ...receipt, mode: 'chat', rev: 1 },
    { ...receipt, mode: 'chat', sheet: 1 },
    { ...receipt, historyCount: -1 },
    { ...receipt, historyCount: 1.5 },
    { ...receipt, rev: '7' },
    { ...receipt, sheet: -1 },
    { ...receipt, model: '' },
    { ...receipt, model: 'm'.repeat(129) },
    { ...receipt, model: 'bad\nmodel' },
    null,
  ]) assert.throws(() => store.append({ ...base, receipt: bad }), /invalid receipt/i);
  assert.equal(store.read('a', thread.id).messages.length, 6);
  store.close();
});

test('opening a legacy conversation database adds receipt storage without changing old messages', () => {
  const filename = file();
  const raw = new DatabaseSync(filename);
  raw.exec(`
    CREATE TABLE chat_profiles (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, protocol TEXT NOT NULL,
      url TEXT NOT NULL, model TEXT NOT NULL, secret BLOB, session_only INTEGER NOT NULL
    );
    CREATE TABLE chat_threads (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, profile_id TEXT NOT NULL
    );
    CREATE INDEX chat_threads_project ON chat_threads(project_id);
    CREATE TABLE chat_messages (
      thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      position INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
      PRIMARY KEY(thread_id, position)
    );
  `);
  raw.prepare('INSERT INTO chat_profiles VALUES (?,?,?,?,?,?,?)').run('p1', 'Old', 'chat', 'https://example.test/v1/chat', 'old-model', null, 0);
  raw.prepare('INSERT INTO chat_threads VALUES (?,?,?,?)').run('t1', 'project', 'Old thread', 'p1');
  raw.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run('t1', 0, 'user', 'old question');
  raw.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run('t1', 1, 'assistant', 'old answer');
  raw.close();
  let store = openChats({ filename, safeStorage: vault });
  const oldMessages = store.read('project', 't1').messages;
  assert.deepEqual(oldMessages, [
    { role: 'user', text: 'old question' },
    { role: 'assistant', text: 'old answer' },
  ]);
  assert.equal('receipt' in oldMessages[1], false);
  const receipt = { mode: 'quantities', historyCount: 2, rev: 5, sheet: 3, model: 'new-model' };
  const next = store.append({ projectId: 'project', threadId: 't1', profileId: 'p1', user: 'new question', assistant: 'new answer', receipt });
  assert.deepEqual(next.messages.slice(0, 2), oldMessages);
  assert.deepEqual(next.messages[3], { role: 'assistant', text: 'new answer', receipt });
  const rawCheck = new DatabaseSync(filename);
  const rows = rawCheck.prepare('SELECT position,receipt FROM chat_receipts WHERE thread_id=? ORDER BY position').all('t1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].position, 3);
  assert.deepEqual(JSON.parse(rows[0].receipt), receipt);
  // An older app can still write its original four-column message format.
  rawCheck.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run('t1', 4, 'user', 'another question');
  rawCheck.prepare('INSERT INTO chat_messages VALUES (?,?,?,?)').run('t1', 5, 'assistant', 'another answer');
  store.close();
  store = openChats({ filename, safeStorage: vault });
  assert.deepEqual(store.read('project', 't1').messages, [...next.messages,
    {role:'user',text:'another question'}, {role:'assistant',text:'another answer'}]);
  store.removeThread('project', 't1');
  assert.equal(rawCheck.prepare('SELECT count(*) AS n FROM chat_receipts').get().n, 0);
  rawCheck.close();
  store.close();
});

test('endpoint restrictions and codex profile', () => {
  const store = openChats({ filename: ':memory:' });
  for (const url of ['file:///secret', 'http://example.test/v1', 'http://127.example.org/v1/chat/completions', 'https://x.test/', 'https://u:p@x.test/v1', 'https://@x.test/v1', 'https://x.test/v1?q=key', 'https://x.test/v1#x', 'https://x.test/%0a', 'https://x.test/\n']) {
    assert.throws(() => store.addProfile({ ...spec, url }), /invalid endpoint/i, url);
  }
  for (const url of ['http://localhost:1234/v1', 'http://127.0.0.1/v1', 'http://[::1]/v1', 'https://example.test/v1']) assert.ok(store.addProfile({ ...spec, url }).id);
  assert.throws(() => store.addProfile({ ...spec, protocol: 'other' }), /protocol/i);
  const codex = store.addProfile({ name: 'Local', protocol: 'codex', model: 'default', url: '', api_key: '' });
  assert.equal(codex.hasKey, false);
  assert.equal(store.credentials(codex.id).key, '');
  assert.throws(() => store.addProfile({ ...spec, protocol: 'codex' }), /codex/i);
  store.close();
});

test('rejects symlink database paths', () => {
  const target = file();
  const store = openChats({ filename: target }); store.close();
  const link = `${target}.link`; symlinkSync(target, link);
  assert.throws(() => openChats({ filename: link }), /regular file/i);
});
