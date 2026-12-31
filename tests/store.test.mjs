import { test, jest, onTestFinished } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const { openStore } = require('../desktop/store.cjs');

const PNG_1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGklEQVR4nGM4d+kaVsQAxG8+fEFDg0ECKwIAekaqKaP7DM0AAAAASUVORK5CYII=';
const PNG_2 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGklEQVR4nGM4dukUVsQAxE8+vEBDg0ECKwIAhyilKRJx0bgAAAAASUVORK5CYII=';
const JPEG_1 =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'plumb-store-'));
}

function makeProject(overrides = {}) {
  return {
    version: 1,
    next: 2,
    name: 'North Lot Takeoff',
    client: 'Acme Builders',
    sheets: [],
    conditions: [],
    marks: [],
    bids: [],
    ...overrides,
  };
}

test('persists across reopen on real sqlite file with private mode', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'nested', 'plumb.sqlite');

  const store = openStore(dbPath);
  const created = store.create(
    makeProject({
      sheets: [{ id: 1, name: 'A1', asset: 'sheet-a1', width: 800, height: 600 }],
    }),
    { 'sheet-a1': { src: PNG_1, words: [{ text: 'A1', x: 10, y: 20 }], text: 'A1' } },
  );
  const grant = store.issue(created.id, true, 60);
  store.close();
  store.close(); // idempotent close

  assert.throws(() => store.list(), /closed/i);

  const stat = fs.statSync(dbPath);
  assert.equal(stat.mode & 0o777, 0o600);

  // Raw DB file bytes must not contain the plaintext grant token.
  const rawDb = fs.readFileSync(dbPath);
  assert.equal(rawDb.includes(Buffer.from(grant.token, 'utf8')), false);

  const reopened = openStore(dbPath);
  onTestFinished(() => reopened.close());

  const list = reopened.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, created.id);
  assert.equal(list[0].name, 'North Lot Takeoff');
  assert.equal(list[0].rev, 1);
  assert.equal(list[0].archived, false);
  assert.equal(typeof list[0].updated, 'number');

  const loaded = reopened.read(created.id);
  assert.deepEqual(loaded, created);

  // Returned objects are detached clones.
  loaded.project.name = 'Mutated';
  assert.equal(reopened.read(created.id).project.name, 'North Lot Takeoff');

  const asset = reopened.asset(created.id, 'sheet-a1');
  assert.deepEqual(asset, { src: PNG_1, words: [{ text: 'A1', x: 10, y: 20 }], text: 'A1' });

  const auth = reopened.authorize(grant.token);
  assert.deepEqual(auth, {
    projectId: created.id,
    grantId: grant.id,
    write: true,
    expires: grant.expires,
  });
});

test('rejects symlink database paths', () => {
  const dir = makeTempDir();
  const realPath = path.join(dir, 'real.sqlite');
  const linkPath = path.join(dir, 'link.sqlite');
  fs.writeFileSync(realPath, '');
  fs.symlinkSync(realPath, linkPath);

  assert.throws(() => openStore(linkPath), /regular file/i);
});

test('retains immutable revision history and supports reversible archive', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const p1 = store.create(makeProject({ name: 'Draft 1' }));
  const p2 = store.save(p1.id, 1, makeProject({ name: 'Draft 2' }));
  assert.equal(p2.rev, 2);

  const p3 = store.save(p1.id, 2, makeProject({ name: 'Draft 3' }), {}, 'estimator');
  assert.equal(p3.rev, 3);

  // Stale writes and invalid revisions rejected.
  assert.throws(() => store.save(p1.id, 1, makeProject({ name: 'Stale' })), /stale/i);
  assert.throws(() => store.save(p1.id, 99, makeProject({ name: 'Future' })), /stale/i);
  assert.throws(() => store.save(p1.id, 0, makeProject({ name: 'Zero' })), /invalid revision/i);
  assert.throws(
    () => store.save(p1.id, 3, makeProject({ id: 'other-project', name: 'Bad' })),
    /cross-project/i,
  );

  // Archive validation and state transition.
  assert.throws(() => store.archive(p1.id, 3, 'true'), /boolean/i);
  assert.throws(() => store.archive(p1.id, 2, true), /stale/i);

  const grantBeforeArchive = store.issue(p1.id, true, 30);
  const archived = store.archive(p1.id, 3, true);
  assert.deepEqual(archived, { id: p1.id, rev: 4, archived: true });
  assert.equal(store.list()[0].archived, true);

  // Archived project rejects mutations and new write grants, while read access remains.
  assert.throws(() => store.save(p1.id, 4, makeProject({ name: 'Blocked' })), /archived/i);
  assert.throws(() => store.issue(p1.id, true, 30), /archived/i);
  assert.throws(
    () =>
      store.agentSave(
        grantBeforeArchive.token,
        4,
        makeProject({ name: 'Blocked Agent' }),
        'req-archived',
        'fp-archived',
      ),
    /archived/i,
  );
  const readOnlyGrant = store.issue(p1.id, false, 30);
  assert.equal(store.authorize(readOnlyGrant.token).write, false);
  assert.equal(store.read(p1.id).project.name, 'Draft 3');

  // Unarchive is reversible.
  const restored = store.archive(p1.id, 4, false);
  assert.deepEqual(restored, { id: p1.id, rev: 5, archived: false });
  const p6 = store.save(p1.id, 5, makeProject({ name: 'After Restore' }));
  assert.equal(p6.rev, 6);

  // Full history retained.
  const hist = store.history(p1.id);
  assert.deepEqual(
    hist.map((h) => ({ rev: h.rev, actor: h.actor, name: h.name })),
    [
      { rev: 6, actor: 'desktop', name: 'After Restore' },
      { rev: 5, actor: 'desktop', name: 'Draft 3' },
      { rev: 4, actor: 'desktop', name: 'Draft 3' },
      { rev: 3, actor: 'estimator', name: 'Draft 3' },
      { rev: 2, actor: 'desktop', name: 'Draft 2' },
      { rev: 1, actor: 'desktop', name: 'Draft 1' },
    ],
  );
  assert.equal(store.revision(p1.id, 1).project.name, 'Draft 1');
  assert.equal(store.revision(p1.id, 3).project.name, 'Draft 3');
  assert.throws(() => store.revision(p1.id, 99), /not found/i);

  // Direct SQL mutation/deletion blocked by triggers.
  const raw = new DatabaseSync(dbPath);
  onTestFinished(() => raw.close());
  assert.throws(() => raw.exec("DELETE FROM revisions WHERE rev = 1"), /immutable/i);
  assert.throws(() => raw.exec("UPDATE revisions SET name = 'Tampered' WHERE rev = 1"), /immutable/i);
  assert.throws(() => raw.exec("DELETE FROM projects"), /cannot be deleted/i);
});

function writeSamplePngs(dir) {
  const sampleDir = path.join(dir, 'samples');
  fs.mkdirSync(sampleDir, { recursive: true });
  const decode = (uri) => Buffer.from(uri.split(',')[1], 'base64');
  fs.writeFileSync(path.join(sampleDir, 'sample-ground.png'), decode(PNG_1));
  fs.writeFileSync(path.join(sampleDir, 'sample-revision.png'), decode(PNG_2));
  fs.writeFileSync(path.join(sampleDir, 'sample-detail.png'), decode(PNG_1));
  return sampleDir;
}

test('enforces asset format, immutability, bundled samples, and cross-project isolation', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'plumb.sqlite');
  const sampleDir = writeSamplePngs(dir);
  const store = openStore(dbPath, { sampleDir });
  onTestFinished(() => store.close());

  const a = store.create(
    makeProject({
      name: 'Project A',
      sheets: [
        { id: 1, name: 'S1', asset: 'asset-a-png', width: 8, height: 8 },
        { id: 2, name: 'S2', asset: 'asset-a-jpeg', width: 1, height: 1 },
        { id: 3, name: 'S3', asset: 'sample-floor-plan', width: 8, height: 8 },
      ],
    }),
    {
      'asset-a-png': { src: PNG_1, words: 'plan words', text: 'sheet 1' },
      'asset-a-jpeg': { src: JPEG_1, words: ['line1'], text: 'sheet 2' },
    },
  );
  const b = store.create(
    makeProject({
      name: 'Project B',
      sheets: [{ id: 1, name: 'S1', asset: 'sample-floor-plan', width: 8, height: 8 }],
    }),
  );

  // Own assets readable.
  assert.deepEqual(store.asset(a.id, 'asset-a-png'), {
    src: PNG_1,
    words: 'plan words',
    text: 'sheet 1',
  });
  assert.deepEqual(store.asset(a.id, 'asset-a-jpeg'), {
    src: JPEG_1,
    words: ['line1'],
    text: 'sheet 2',
  });

  // Bundled sample keys map to sample-{ground,revision,detail}.png and return detached objects.
  const sampleA = store.asset(a.id, 'sample-floor-plan');
  const sampleB = store.asset(b.id, 'sample-floor-plan');
  assert.equal(sampleA.src, PNG_1);
  assert.deepEqual(sampleA, sampleB);
  sampleA.words.push('mutated');
  assert.deepEqual(store.asset(b.id, 'sample-floor-plan').words, []);
  assert.equal(store.asset(a.id, 'sample-site-plan').src, PNG_2);
  assert.equal(store.asset(a.id, 'sample-elevation').src, PNG_1);
  assert.equal(store.asset(a.id, 'missing-key'), null);
  assert.throws(() => store.asset('nonexistent', 'sample-floor-plan'), /not found/i);

  // Cross-project read returns null.
  assert.equal(store.asset(b.id, 'asset-a-png'), null);

  // Cross-project write/reference rejected in create, save, and agentSave.
  assert.throws(
    () =>
      store.create(
        makeProject({ sheets: [{ id: 1, name: 'Steal', asset: 'asset-a-png', width: 8, height: 8 }] }),
      ),
    /cross-project/i,
  );
  assert.throws(
    () =>
      store.save(
        b.id,
        1,
        makeProject({ sheets: [{ id: 1, name: 'Steal', asset: 'asset-a-png', width: 8, height: 8 }] }),
      ),
    /cross-project/i,
  );
  assert.throws(
    () => store.save(b.id, 1, makeProject(), { 'asset-a-png': { src: PNG_1, words: '', text: '' } }),
    /cross-project/i,
  );
  const grantB = store.issue(b.id, true, 30);
  assert.throws(
    () =>
      store.agentSave(
        grantB.token,
        1,
        makeProject({ sheets: [{ id: 1, name: 'Steal', asset: 'asset-a-png', width: 8, height: 8 }] }),
        'req-steal',
        'fp-steal',
      ),
    /cross-project/i,
  );

  // Asset immutability: identical replay ok, modification rejected.
  const a2 = store.save(a.id, 1, a.project, {
    'asset-a-png': { src: PNG_1, words: 'plan words', text: 'sheet 1' },
  });
  assert.equal(a2.rev, 2);
  assert.throws(
    () =>
      store.save(a.id, 2, a.project, {
        'asset-a-png': { src: PNG_2, words: 'plan words', text: 'sheet 1' },
      }),
    /immutable/i,
  );
  assert.throws(
    () =>
      store.save(a.id, 2, a.project, {
        'sample-floor-plan': { src: PNG_2, words: '', text: '' },
      }),
    /reserved/i,
  );

  // Invalid asset keys and non-PNG/JPEG/external sources rejected.
  for (const badKey of ['', '../secret', 'a/b', 'a\\b', 'file:plan', 'bad key', '__proto__', 'constructor']) {
    assert.throws(() => store.asset(a.id, badKey), /invalid asset key/i);
    assert.throws(
      () => store.create(makeProject(), { [badKey]: { src: PNG_1, words: '', text: '' } }),
      /invalid asset key/i,
    );
  }
  for (const badSrc of [
    'http://example.com/plan.png',
    'file:///etc/passwd',
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    'data:image/jpeg;base64,' + PNG_1.split(',')[1],
    'data:image/png;base64,' + JPEG_1.split(',')[1],
    'data:image/png;base64,AAAA',
    'not-a-uri',
  ]) {
    assert.throws(
      () => store.create(makeProject(), { 'valid-key': { src: badSrc, words: '', text: '' } }),
      /asset|src|png|jpeg|base64/i,
    );
  }

  // Trigger blocks direct asset tampering.
  const raw = new DatabaseSync(dbPath);
  onTestFinished(() => raw.close());
  assert.throws(() => raw.exec("UPDATE assets SET text = 'evil'"), /immutable/i);
  assert.throws(() => raw.exec("DELETE FROM assets"), /immutable/i);
});

test('validates built sample PNG files, symlinks, missing files, and cache refresh', () => {
  const dir = makeTempDir();
  const sampleDir = path.join(dir, 'samples');
  fs.mkdirSync(sampleDir, { recursive: true });
  const dbPath = path.join(dir, 'samples.sqlite');
  const store = openStore(dbPath, { sampleDir });
  onTestFinished(() => store.close());

  const p = store.create(makeProject({ name: 'Samples' }));
  const groundPath = path.join(sampleDir, 'sample-ground.png');

  // Missing built sample throws clearly.
  assert.throws(() => store.asset(p.id, 'sample-floor-plan'), /unavailable/i);

  // Non-PNG bytes rejected.
  fs.writeFileSync(groundPath, Buffer.from('not a png'));
  assert.throws(() => store.asset(p.id, 'sample-floor-plan'), /not a valid png/i);

  // Valid PNG loads and refreshes when file changes.
  fs.writeFileSync(groundPath, Buffer.from(PNG_1.split(',')[1], 'base64'));
  assert.equal(store.asset(p.id, 'sample-floor-plan').src, PNG_1);
  fs.writeFileSync(groundPath, Buffer.from(PNG_2.split(',')[1], 'base64'));
  const nextTime = new Date(Date.now() + 2000);
  fs.utimesSync(groundPath, nextTime, nextTime);
  assert.equal(store.asset(p.id, 'sample-floor-plan').src, PNG_2);

  // Symlink sample rejected.
  const revPath = path.join(sampleDir, 'sample-revision.png');
  fs.symlinkSync(groundPath, revPath);
  assert.throws(() => store.asset(p.id, 'sample-site-plan'), /regular file/i);

  // Default target directory maps cleanly whether samples are built yet or not.
  const defaultStore = openStore(path.join(dir, 'default.sqlite'));
  onTestFinished(() => defaultStore.close());
  const dp = defaultStore.create(makeProject({ name: 'Default Samples' }));
  const targetSample = path.resolve('target', 'sample-ground.png');
  if (fs.existsSync(targetSample)) {
    assert.match(defaultStore.asset(dp.id, 'sample-floor-plan').src, /^data:image\/png;base64,/);
  } else {
    assert.throws(() => defaultStore.asset(dp.id, 'sample-floor-plan'), /unavailable/i);
  }
});

test('manages grants securely with expiry, revocation, and zero secret leaks', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const a = store.create(makeProject({ name: 'Project A' }));
  const b = store.create(makeProject({ name: 'Project B' }));

  assert.throws(() => store.issue(a.id, 'yes', 10), /boolean/i);
  assert.throws(() => store.issue(a.id, true, 0), /ttl/i);
  assert.throws(() => store.issue(a.id, true, -5), /ttl/i);
  assert.throws(() => store.issue(a.id, true, Number.NaN), /ttl/i);
  assert.throws(() => store.issue(a.id, true, 60 * 24 * 365), /ttl/i);

  const readGrant = store.issue(a.id, false, 10);
  const writeGrant = store.issue(a.id, true, 10);
  assert.notEqual(readGrant.token, readGrant.id);
  assert.notEqual(writeGrant.token, writeGrant.id);

  // grants() exposes metadata only, never tokens or hashes.
  const listed = store.grants(a.id);
  assert.equal(listed.length, 2);
  for (const g of listed) {
    assert.deepEqual(Object.keys(g).sort(), ['expires', 'id', 'write']);
  }

  // Read-only grant denied write operations.
  assert.throws(
    () => store.agentSave(readGrant.token, 1, makeProject({ name: 'Nope' }), 'r1', 'fp1'),
    /write access/i,
  );
  assert.throws(() => store.receipt(readGrant.token, 'r1', 'fp1'), /write access/i);

  // Cross-project revocation rejected.
  assert.throws(() => store.revoke(b.id, writeGrant.id), /grant not found/i);
  assert.equal(store.authorize(writeGrant.token).grantId, writeGrant.id);

  // Revocation immediately blocks authorization and is idempotent.
  store.revoke(a.id, writeGrant.id);
  store.revoke(a.id, writeGrant.id);
  assert.equal(store.grants(a.id).length, 1);
  try {
    store.authorize(writeGrant.token);
    assert.fail('revoked grant should fail');
  } catch (err) {
    assert.equal(err.message.includes(writeGrant.token), false);
    assert.match(err.message, /invalid or expired/i);
  }

  // Invalid tokens never echo back in errors.
  const badToken = 'plumb_' + 'A'.repeat(43);
  try {
    store.authorize(badToken);
    assert.fail('unknown grant should fail');
  } catch (err) {
    assert.equal(err.message.includes(badToken), false);
  }

  // Expiry enforcement.
  const fakeNow = Date.now();
  jest.useFakeTimers();
  jest.setSystemTime(fakeNow);
  onTestFinished(() => jest.useRealTimers());
  const shortGrant = store.issue(a.id, true, 1);
  jest.advanceTimersByTime(59999);
  assert.equal(store.authorize(shortGrant.token).grantId, shortGrant.id);
  jest.advanceTimersByTime(1);
  assert.throws(() => store.authorize(shortGrant.token), /invalid or expired/i);
  assert.throws(
    () => store.agentSave(shortGrant.token, 1, makeProject({ name: 'Expired' }), 'r-exp', 'fp-exp'),
    /invalid or expired/i,
  );
  assert.equal(store.grants(a.id).some((g) => g.id === shortGrant.id), false);

  // DB triggers block widening grant scope, un-revoking, or deleting grants.
  const raw = new DatabaseSync(dbPath);
  onTestFinished(() => raw.close());
  assert.throws(
    () => raw.exec(`UPDATE grants SET write_access = 1 WHERE id = '${readGrant.id}'`),
    /immutable/i,
  );
  assert.throws(
    () => raw.exec(`UPDATE grants SET revoked_at = NULL WHERE id = '${writeGrant.id}'`),
    /immutable/i,
  );
  assert.throws(() => raw.exec('DELETE FROM grants'), /cannot be deleted/i);
});

test('supports atomic idempotent agentSave and receipt preflight replay', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'plumb.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());

  const a = store.create(makeProject({ name: 'Initial' }));
  const b = store.create(makeProject({ name: 'Other' }));
  const g1 = store.issue(a.id, true, 30);
  const g2 = store.issue(a.id, true, 30);
  const gB = store.issue(b.id, true, 30);

  // Preflight replay before save returns null.
  assert.equal(store.receipt(g1.token, 'req-1', 'fp-1'), null);

  // Stale save with new requestId does not record receipt.
  assert.throws(
    () => store.agentSave(g1.token, 9, makeProject({ name: 'Stale' }), 'req-stale', 'fp-s'),
    /stale/i,
  );
  assert.equal(store.receipt(g1.token, 'req-stale', 'fp-s'), null);

  // First commit succeeds and updates revision + actor.
  const saved = store.agentSave(
    g1.token,
    1,
    makeProject({ name: 'Agent Edit 1' }),
    'req-1',
    'fp-1',
  );
  assert.equal(saved.id, a.id);
  assert.equal(saved.rev, 2);
  assert.equal(saved.project.name, 'Agent Edit 1');
  assert.equal(store.history(a.id)[0].actor, `agent:${g1.id}`);

  // Receipt matches committed snapshot.
  assert.deepEqual(store.receipt(g1.token, 'req-1', 'fp-1'), saved);

  // Desktop moves revision forward; exact retry still replays original committed result.
  const desktop = store.save(a.id, 2, makeProject({ name: 'Desktop Edit 2' }));
  assert.equal(desktop.rev, 3);
  const replay = store.agentSave(
    g1.token,
    1,
    makeProject({ name: 'Agent Edit 1' }),
    'req-1',
    'fp-1',
  );
  assert.deepEqual(replay, saved);
  assert.equal(store.read(a.id).rev, 3);

  // Fingerprint mismatch rejected on both receipt and agentSave.
  assert.throws(() => store.receipt(g1.token, 'req-1', 'fp-different'), /fingerprint/i);
  assert.throws(
    () => store.agentSave(g1.token, 3, makeProject({ name: 'Conflict' }), 'req-1', 'fp-different'),
    /fingerprint/i,
  );

  // Other grant on same project and grant on different project cannot see g1 receipt.
  assert.equal(store.receipt(g2.token, 'req-1', 'fp-1'), null);
  assert.equal(store.receipt(gB.token, 'req-1', 'fp-1'), null);

  // Revoking grant blocks replay of its receipt.
  store.revoke(a.id, g1.id);
  assert.throws(() => store.receipt(g1.token, 'req-1', 'fp-1'), /invalid or expired/i);
  assert.throws(
    () => store.agentSave(g1.token, 1, makeProject({ name: 'Agent Edit 1' }), 'req-1', 'fp-1'),
    /invalid or expired/i,
  );
});

test('handles multi-connection and worker-thread concurrency safely', async () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'concurrent.sqlite');
  const s1 = openStore(dbPath);
  const s2 = openStore(dbPath);
  onTestFinished(() => {
    s1.close();
    s2.close();
  });

  const created = s1.create(makeProject({ name: 'Start' }));
  const grant = s1.issue(created.id, true, 30);

  // Conflicting save across two connections.
  const won = s1.save(created.id, 1, makeProject({ name: 'Conn 1' }));
  assert.equal(won.rev, 2);
  assert.throws(() => s2.save(created.id, 1, makeProject({ name: 'Conn 2' })), /stale/i);

  // Revocation on s1 is immediately enforced on s2.
  const revGrant = s1.issue(created.id, true, 30);
  s1.revoke(created.id, revGrant.id);
  assert.throws(
    () => s2.agentSave(revGrant.token, 2, makeProject({ name: 'Late' }), 'r-late', 'fp-late'),
    /invalid or expired/i,
  );

  // Archive on s2 is immediately enforced on s1.
  s2.archive(created.id, 2, true);
  assert.throws(
    () => s1.agentSave(grant.token, 3, makeProject({ name: 'After Arch' }), 'r-arch', 'fp-arch'),
    /archived/i,
  );
  s1.archive(created.id, 3, false);

  // Parallel worker threads contend on the exact same rev (4).
  const storeModulePath = path.resolve('desktop/store.cjs');
  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { openStore } = require(workerData.storeModulePath);
    const store = openStore(workerData.dbPath);
    try {
      const res = store.agentSave(
        workerData.token,
        workerData.rev,
        { version: 1, name: workerData.name, sheets: [], conditions: [], marks: [], bids: [] },
        workerData.requestId,
        workerData.fingerprint,
      );
      parentPort.postMessage({ ok: true, rev: res.rev, name: res.project.name });
    } catch (err) {
      parentPort.postMessage({ ok: false, error: err.message });
    } finally {
      store.close();
    }
  `;

  const outcomes = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      new Promise((resolve, reject) => {
        const w = new Worker(workerCode, {
          eval: true,
          workerData: {
            storeModulePath,
            dbPath,
            token: grant.token,
            rev: 4,
            name: `Worker ${i}`,
            requestId: `worker-req-${i}`,
            fingerprint: `worker-fp-${i}`,
          },
        });
        w.once('message', resolve);
        w.once('error', reject);
      }),
    ),
  );

  const winners = outcomes.filter((o) => o.ok);
  const losers = outcomes.filter((o) => !o.ok);
  assert.equal(winners.length, 1);
  assert.equal(winners[0].rev, 5);
  assert.equal(losers.length, 5);
  for (const loser of losers) {
    assert.match(loser.error, /stale/i);
  }
  assert.equal(s1.read(created.id).rev, 5);
  assert.equal(s1.history(created.id).length, 5);
});

test('handles multi-process agentSave contention safely', async () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'process-concurrent.sqlite');
  const store = openStore(dbPath);
  onTestFinished(() => store.close());
  const created = store.create(makeProject({ name: 'Process Start' }));
  const grant = store.issue(created.id, true, 30);
  const storeModulePath = path.resolve('desktop/store.cjs');
  const childCode = `
    const { openStore } = require(process.env.PLUMB_STORE_MODULE);
    const cfg = JSON.parse(process.env.PLUMB_CHILD_CASE);
    const store = openStore(cfg.dbPath);
    try {
      const res = store.agentSave(
        cfg.token,
        cfg.rev,
        { version: 1, name: cfg.name, sheets: [], conditions: [], marks: [], bids: [] },
        cfg.requestId,
        cfg.fingerprint,
      );
      console.log(JSON.stringify({ ok: true, rev: res.rev, name: res.project.name }));
    } catch (err) {
      console.log(JSON.stringify({ ok: false, error: err.message }));
    } finally {
      store.close();
    }
  `;
  const runChild = (index) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', childCode], {
      env: {
        ...process.env,
        PLUMB_STORE_MODULE: storeModulePath,
        PLUMB_CHILD_CASE: JSON.stringify({
          dbPath,
          token: grant.token,
          rev: 1,
          name: `Process ${index}`,
          requestId: `process-req-${index}`,
          fingerprint: `process-fp-${index}`,
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`child exited with ${code}: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (err) {
        reject(new Error(`invalid child output: ${stdout} ${stderr}: ${err.message}`));
      }
    });
  });

  const outcomes = await Promise.all(Array.from({ length: 6 }, (_, i) => runChild(i)));
  const winners = outcomes.filter((o) => o.ok);
  const losers = outcomes.filter((o) => !o.ok);
  assert.equal(winners.length, 1);
  assert.equal(winners[0].rev, 2);
  assert.equal(losers.length, 5);
  for (const loser of losers) {
    assert.match(loser.error, /stale/i);
  }
  assert.equal(store.read(created.id).rev, 2);
  assert.equal(store.read(created.id).project.name, winners[0].name);
  assert.equal(store.history(created.id).length, 2);
});
