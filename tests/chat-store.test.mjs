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
