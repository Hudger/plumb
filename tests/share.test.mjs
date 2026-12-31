import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { engine } from '../platform/engine.mjs';

const require = createRequire(import.meta.url);
const { openStore } = require('../desktop/store.cjs');
const { createShare } = require('../desktop/share.cjs');

const PNG_1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGklEQVR4nGM4d+kaVsQAxG8+fEFDg0ECKwIAekaqKaP7DM0AAAAASUVORK5CYII=';
const PNG_2 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGklEQVR4nGM4dukUVsQAxE8+vEBDg0ECKwIAhyilKRJx0bgAAAAASUVORK5CYII=';
const JPEG_1 =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

function decide(localChanged, remoteChanged) {
  if (!runEngine) throw new Error('target/plumb.wasm is required for share tests');
  return runEngine({ action: { op: 'sync-choice', id: Number(localChanged), sheet: Number(remoteChanged) } }).body;
}

const wasmPath = new URL('../target/plumb.wasm', import.meta.url);
const hasWasm = fs.existsSync(wasmPath);
const runEngine = hasWasm ? engine(fs.readFileSync(wasmPath)) : null;

async function realValidate(project) {
  if (!runEngine) {
    throw new Error('target/plumb.wasm is required for share tests');
  }
  const output = runEngine({ project, action: { op: 'validate' } });
  if (!output || (typeof output.error === 'string' && output.error.length > 0)) {
    throw new Error(output?.error || 'Document validation failed');
  }
  if (!output.project || typeof output.project !== 'object') {
    throw new Error('Document validation failed');
  }
  return output.project;
}

function makeTempDir(t, prefix = 'plumb-share-') {
  const scratchRoot = '/var/tmp/james/opencode';
  return fs.mkdtempSync(path.join(fs.existsSync(scratchRoot) ? scratchRoot : os.tmpdir(), prefix));
}

function setupReplica(t, label, options = {}) {
  const base = makeTempDir(t, `plumb-${label}-`);
  const dbPath = path.join(base, 'plumb.sqlite');
  const userData = path.join(base, 'userData');
  fs.mkdirSync(userData, { mode: 0o700 });
  const store = openStore(dbPath, options.storeOptions);
  t.after(() => store.close());
  const share = createShare({
    store,
    userData,
    validate: options.validate || realValidate,
    decide: options.decide || decide,
  });
  return { base, dbPath, userData, store, share };
}

function makeProject(overrides = {}) {
  return {
    version: 1,
    next: 2,
    name: 'North Lot Takeoff',
    client: 'Acme Builders',
    unit: 'ft',
    sheets: [
      {
        id: 1,
        name: 'A101',
        asset: 'plan-a',
        width: 1000,
        height: 800,
      },
    ],
    conditions: [],
    marks: [],
    bids: [],
    ...overrides,
  };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function listSnapshots(shareDir) {
  return fs
    .readdirSync(shareDir)
    .filter((n) => n.startsWith('snap-'))
    .sort();
}

test('another connection editing during validation prevents stale publication', async (t) => {
  const dir = makeTempDir(t);
  let beforeCommit;
  const a = setupReplica(t, 'concurrent', { validate: async project => {
    const result = await realValidate(project);
    if (beforeCommit) beforeCommit();
    return result;
  } });
  const writer = openStore(a.dbPath);
  t.after(() => writer.close());
  const { id, rev } = a.store.create(makeProject(), { 'plan-a': { src: PNG_1 } });
  beforeCommit = () => {
    const current = writer.read(id);
    writer.save(id, current.rev, { ...current.project, name: 'Updated by a second writer' });
  };
  await assert.rejects(a.share.publish(id, rev, dir), /stale revision/i);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(await a.share.info(id), null);
  assert.equal(a.store.read(id).rev, rev + 1);
});

test('publish, join, push, pull, current, conflict, and fork across two independent stores', async (t) => {
  assert.ok(hasWasm, 'target/plumb.wasm must exist for real-engine validation');
  const shareDir = makeTempDir(t, 'plumb-shared-');
  const a = setupReplica(t, 'a');
  const b = setupReplica(t, 'b');

  // Create project on A with asset, grant, and revision history.
  const pA1 = a.store.create(makeProject(), {
    'plan-a': { src: PNG_1, words: [{ t: 'A101' }], text: 'Floor plan' },
  });
  const secretGrant = a.store.issue(pA1.id, true, 30);
  const pA2 = a.store.save(pA1.id, pA1.rev, makeProject({ name: 'North Lot v2' }));

  assert.equal(await a.share.info(pA2.id), null);

  // Publish v2 from A.
  const pubInfo = await a.share.publish(pA2.id, pA2.rev, shareDir);
  assert.equal(pubInfo.rev, 1);
  assert.equal(pubInfo.localRev, pA2.rev);
  assert.equal(pubInfo.directory, fs.realpathSync(shareDir));
  assert.deepEqual(await a.share.info(pA2.id), pubInfo);

  // Verify snapshot is immutable, self-contained, and leaks zero private data.
  const snapNames = listSnapshots(shareDir);
  assert.deepEqual(snapNames, ['snap-0000000001.json']);
  const snap1Bytes = fs.readFileSync(path.join(shareDir, 'snap-0000000001.json'));
  const snap1Text = snap1Bytes.toString('utf8');
  const snap1 = JSON.parse(snap1Text);
  assert.equal(snap1.format, 'plumb-share-v1');
  assert.equal(snap1.rev, 1);
  assert.equal(snap1.prev, null);
  assert.ok(!Object.hasOwn(snap1.project, 'id'));
  assert.ok(!snap1Text.includes(pA2.id));
  assert.ok(!snap1Text.includes(secretGrant.token));
  assert.ok(!snap1Text.includes(secretGrant.id));
  assert.ok(!snap1Text.includes('plan-a'));
  assert.ok(!snap1Text.includes(a.userData));
  assert.ok(!snap1Text.includes(a.dbPath));
  assert.ok(!snap1Text.includes(shareDir));
  assert.ok(!snap1Text.includes('revisions'));
  assert.ok(!snap1Text.includes('grants'));
  assert.ok(!snap1Text.includes('actor'));
  assert.equal(Object.keys(snap1.assets).length, 1);
  const sharedKey1 = snap1.project.sheets[0].asset;
  assert.equal(snap1.assets[sharedKey1].src, PNG_1);
  assert.deepEqual(snap1.assets[sharedKey1].words, [{ t: 'A101' }]);
  assert.equal(snap1.assets[sharedKey1].text, 'Floor plan');
  // No leftover stage files.
  assert.deepEqual(fs.readdirSync(shareDir), ['snap-0000000001.json']);

  // B joins as a new local copy with a distinct local asset key.
  const pB1 = await b.share.join(shareDir);
  assert.equal(pB1.rev, 1);
  assert.equal(pB1.project.name, 'North Lot v2');
  const bAssetKey1 = pB1.project.sheets[0].asset;
  assert.notEqual(bAssetKey1, 'plan-a');
  assert.notEqual(bAssetKey1, sharedKey1);
  assert.equal(b.store.asset(pB1.id, bAssetKey1).src, PNG_1);
  assert.deepEqual(await b.share.info(pB1.id), {
    directory: fs.realpathSync(shareDir),
    rev: 1,
    localRev: 1,
  });

  // Syncing when neither changed is current.
  const curB = await b.share.sync(pB1.id, pB1.rev);
  assert.equal(curB.status, 'current');
  assert.equal(curB.record.rev, pB1.rev);

  // B edits project AND adds a new sheet/asset, then pushes.
  const pB2 = b.store.save(
    pB1.id,
    pB1.rev,
    {
      ...pB1.project,
      next: 3,
      name: 'North Lot B edit',
      sheets: [
        ...pB1.project.sheets,
        { id: 2, name: 'A102', asset: 'b-second-sheet', width: 1200, height: 900 },
      ],
    },
    { 'b-second-sheet': { src: PNG_2, words: [], text: 'Site plan' } },
  );
  const pushB = await b.share.sync(pB2.id, pB2.rev);
  assert.equal(pushB.status, 'push');
  assert.equal(pushB.record.rev, pB2.rev);
  assert.deepEqual(listSnapshots(shareDir), ['snap-0000000001.json', 'snap-0000000002.json']);
  const snap2Bytes = fs.readFileSync(path.join(shareDir, 'snap-0000000002.json'));
  const snap2 = JSON.parse(snap2Bytes.toString('utf8'));
  assert.equal(snap2.rev, 2);
  assert.equal(snap2.prev, sha256(snap1Bytes));
  assert.equal(snap2.shareId, snap1.shareId);
  assert.equal(snap2.project.sheets[0].asset, sharedKey1);
  assert.ok(!JSON.stringify(snap2).includes('b-second-sheet'));

  // A pulls B's update, reusing its original local key for sheet 1 and mapping sheet 2 cleanly.
  const pullA = await a.share.sync(pA2.id, pA2.rev);
  assert.equal(pullA.status, 'pull');
  assert.equal(pullA.record.rev, pA2.rev + 1);
  assert.equal(pullA.record.project.name, 'North Lot B edit');
  assert.equal(pullA.record.project.sheets[0].asset, 'plan-a');
  const aSheet2Key = pullA.record.project.sheets[1].asset;
  assert.notEqual(aSheet2Key, 'b-second-sheet');
  assert.equal(a.store.asset(pullA.record.id, aSheet2Key).src, PNG_2);
  assert.equal(a.store.asset(pullA.record.id, aSheet2Key).text, 'Site plan');

  // Reopen binding durability check using a fresh createShare instance on A's userData.
  const aReopened = createShare({
    store: a.store,
    userData: a.userData,
    validate: realValidate,
    decide,
  });
  assert.deepEqual(await aReopened.info(pullA.record.id), {
    directory: fs.realpathSync(shareDir),
    rev: 2,
    localRev: pullA.record.rev,
  });

  // Concurrent offline edits: B pushes rev 3, A tries to sync and gets conflict preserving both.
  const pA4 = a.store.save(pullA.record.id, pullA.record.rev, {
    ...pullA.record.project,
    name: 'A offline edit',
  });
  const pB3 = b.store.save(pB2.id, pB2.rev, {
    ...pB2.project,
    name: 'B offline edit',
  });
  const pushB3 = await b.share.sync(pB3.id, pB3.rev);
  assert.equal(pushB3.status, 'push');

  const conflictA = await aReopened.sync(pA4.id, pA4.rev);
  assert.equal(conflictA.status, 'conflict');
  assert.equal(conflictA.record.rev, pA4.rev);
  assert.equal(conflictA.record.project.name, 'A offline edit');
  // Local A still has offline edit intact and binding remains pinned to rev 2.
  assert.equal(a.store.read(pA4.id).project.name, 'A offline edit');
  assert.equal((await aReopened.info(pA4.id)).rev, 2);

  // Fork recovers remote latest as a separate local copy without clobbering A or colliding asset keys.
  const forked = await aReopened.fork(pA4.id);
  assert.notEqual(forked.id, pA4.id);
  assert.equal(forked.rev, 1);
  assert.equal(forked.project.name, 'B offline edit');
  assert.equal(await aReopened.info(forked.id), null);
  assert.equal(a.store.read(pA4.id).project.name, 'A offline edit');
  assert.notEqual(forked.project.sheets[0].asset, 'plan-a');
  assert.equal(a.store.asset(forked.id, forked.project.sheets[0].asset).src, PNG_1);
  assert.equal(a.store.asset(forked.id, forked.project.sheets[1].asset).src, PNG_2);

  // Joining the same share a second time into B also succeeds with distinct asset keys.
  const pBSecondCopy = await b.share.join(shareDir);
  assert.notEqual(pBSecondCopy.id, pB3.id);
  assert.notEqual(pBSecondCopy.project.sheets[0].asset, bAssetKey1);
  assert.equal(b.store.asset(pBSecondCopy.id, pBSecondCopy.project.sheets[0].asset).src, PNG_1);
});

test('publish self-contains bundled sample assets without leaking reserved keys', async (t) => {
  assert.ok(hasWasm, 'target/plumb.wasm must exist for real-engine validation');
  const sampleGround = path.resolve('target', 'sample-ground.png');
  if (!fs.existsSync(sampleGround)) {
    t.skip('sample assets not present in target/');
    return;
  }
  const shareDir = makeTempDir(t, 'plumb-sample-share-');
  const a = setupReplica(t, 'sample-a', { storeOptions: { sampleDir: path.resolve('target') } });
  // Replica B points at an empty sampleDir so it can only succeed if snapshots are self-contained.
  const emptySamples = makeTempDir(t, 'plumb-empty-samples-');
  const b = setupReplica(t, 'sample-b', { storeOptions: { sampleDir: emptySamples } });

  const sampleProject = runEngine({ action: { op: 'sample' } }).project;
  const pA = a.store.create(sampleProject);
  const info = await a.share.publish(pA.id, pA.rev, shareDir);
  assert.equal(info.rev, 1);

  const snapText = fs.readFileSync(path.join(shareDir, 'snap-0000000001.json'), 'utf8');
  assert.ok(!snapText.includes('sample-floor-plan'));
  assert.ok(!snapText.includes('sample-site-plan'));
  assert.ok(!snapText.includes('sample-elevation'));

  const pB = await b.share.join(shareDir);
  assert.equal(pB.project.sheets.length, sampleProject.sheets.length);
  for (const sheet of pB.project.sheets) {
    assert.match(b.store.asset(pB.id, sheet.asset).src, /^data:image\/png;base64,/);
  }

  // B pushes a note edit; A pulls while keeping its original bundled sample sheet keys.
  const pB2 = b.store.save(pB.id, pB.rev, { ...pB.project, notes: 'Verified on site' });
  assert.equal((await b.share.sync(pB2.id, pB2.rev)).status, 'push');
  const pulled = await a.share.sync(pA.id, pA.rev);
  assert.equal(pulled.status, 'pull');
  assert.equal(pulled.record.project.notes, 'Verified on site');
  assert.equal(pulled.record.project.sheets[0].asset, 'sample-floor-plan');
});

test('handles duplicate starts, stale revisions, and concurrent push races safely', async (t) => {
  const shareDir = makeTempDir(t, 'plumb-race-');
  const a = setupReplica(t, 'race-a');
  const b = setupReplica(t, 'race-b');

  const pA = a.store.create(makeProject({ name: 'Race Base' }), {
    'plan-a': { src: JPEG_1, words: [], text: '' },
  });

  // Duplicate publish rejects the second call.
  const pubResults = await Promise.allSettled([
    a.share.publish(pA.id, pA.rev, shareDir),
    a.share.publish(pA.id, pA.rev, shareDir),
  ]);
  assert.equal(pubResults.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(pubResults.filter((r) => r.status === 'rejected').length, 1);

  // Stale rev rejected on sync.
  const pA2 = a.store.save(pA.id, pA.rev, { ...pA.project, name: 'Race A2' });
  await assert.rejects(() => a.share.sync(pA2.id, pA.rev), /stale/i);

  // Duplicate sync calls with same rev serialize cleanly (one push, one current).
  const dupSync = await Promise.all([
    a.share.sync(pA2.id, pA2.rev),
    a.share.sync(pA2.id, pA2.rev),
  ]);
  assert.deepEqual(dupSync.map((r) => r.status), ['push', 'current']);

  // B joins rev 2, then both A and B edit offline and call sync simultaneously.
  const pB = await b.share.join(shareDir);
  const pA3 = a.store.save(pA2.id, pA2.rev, { ...pA2.project, name: 'A Winner or Conflict' });
  const pB2 = b.store.save(pB.id, pB.rev, { ...pB.project, name: 'B Winner or Conflict' });

  const [resA, resB] = await Promise.all([
    a.share.sync(pA3.id, pA3.rev),
    b.share.sync(pB2.id, pB2.rev),
  ]);
  const statuses = [resA.status, resB.status].sort();
  assert.deepEqual(statuses, ['conflict', 'push']);
  // Winning snapshot is intact and losing replica keeps its offline edit.
  assert.deepEqual(listSnapshots(shareDir), [
    'snap-0000000001.json',
    'snap-0000000002.json',
    'snap-0000000003.json',
  ]);
  assert.equal(a.store.read(pA3.id).project.name, 'A Winner or Conflict');
  assert.equal(b.store.read(pB2.id).project.name, 'B Winner or Conflict');
  // No leftover stage files.
  assert.deepEqual(
    fs.readdirSync(shareDir).filter((n) => n.startsWith('.stage-')),
    [],
  );
});

test('rejects symlinks, tampered chains, malformed/oversize payloads, missing assets, and invalid projects before applying', async (t) => {
  const base = makeTempDir(t, 'plumb-sec-');
  const realShare = path.join(base, 'share');
  const symlinkShare = path.join(base, 'share-link');
  const outsideFile = path.join(base, 'outside.json');
  fs.mkdirSync(realShare, { mode: 0o700 });
  fs.symlinkSync(realShare, symlinkShare);
  fs.writeFileSync(outsideFile, '{}');

  const a = setupReplica(t, 'sec-a');
  const b = setupReplica(t, 'sec-b');
  const pA = a.store.create(makeProject(), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });

  // Reject symlink directory on publish and join.
  await assert.rejects(() => a.share.publish(pA.id, pA.rev, symlinkShare), /symlink/i);
  await assert.rejects(() => b.share.join(symlinkShare), /symlink/i);
  assert.equal(await a.share.info(pA.id), null);

  // Publish legitimately to realShare.
  await a.share.publish(pA.id, pA.rev, realShare);
  const pB = await b.share.join(realShare);

  // Reject publishing into an already-occupied share directory.
  const pAOther = a.store.create(
    makeProject({
      name: 'Other',
      sheets: [{ id: 1, name: 'A101', asset: 'other-asset', width: 1000, height: 800 }],
    }),
    { 'other-asset': { src: PNG_2, words: [], text: '' } },
  );
  await assert.rejects(
    () =>
      a.share.publish(
        pAOther.id,
        pAOther.rev,
        realShare,
      ),
    /already contains/i,
  );
  assert.equal(await a.share.info(pAOther.id), null);

  // Symlink snapshot file rejected.
  const snap2Path = path.join(realShare, 'snap-0000000002.json');
  fs.symlinkSync(outsideFile, snap2Path);
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /symlink/i);
  fs.unlinkSync(snap2Path);

  // Bad prev hash rejected before applying.
  const snap1Path = path.join(realShare, 'snap-0000000001.json');
  const snap1 = JSON.parse(fs.readFileSync(snap1Path, 'utf8'));
  const badPrev = {
    ...snap1,
    rev: 2,
    prev: '0'.repeat(64),
    project: { ...snap1.project, name: 'Bad Prev' },
  };
  fs.writeFileSync(snap2Path, JSON.stringify(badPrev));
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /predecessor|hash/i);
  assert.equal(b.store.read(pB.id).project.name, 'North Lot Takeoff');
  fs.unlinkSync(snap2Path);

  // Wrong shareId rejected.
  const snap1Hash = sha256(fs.readFileSync(snap1Path));
  const badShareId = {
    ...snap1,
    shareId: crypto.randomUUID(),
    rev: 2,
    prev: snap1Hash,
    project: { ...snap1.project, name: 'Swapped Share' },
  };
  fs.writeFileSync(snap2Path, JSON.stringify(badShareId));
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /shareId/i);
  fs.unlinkSync(snap2Path);

  // Missing asset in snapshot rejected before applying.
  const missingAssetSnap = {
    ...snap1,
    rev: 2,
    prev: snap1Hash,
    assets: {},
  };
  fs.writeFileSync(snap2Path, JSON.stringify(missingAssetSnap));
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /missing.*asset/i);
  assert.equal(b.store.read(pB.id).rev, pB.rev);
  fs.unlinkSync(snap2Path);

  // Invalid project rejected by real engine validate() BEFORE applying to store.
  const invalidProjectSnap = {
    ...snap1,
    rev: 2,
    prev: snap1Hash,
    project: { ...snap1.project, unit: 'furlong' },
  };
  fs.writeFileSync(snap2Path, JSON.stringify(invalidProjectSnap));
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /unit|project|name/i);
  assert.equal(b.store.read(pB.id).rev, pB.rev);
  assert.equal((await b.share.info(pB.id)).rev, 1);
  fs.unlinkSync(snap2Path);

  // Malformed JSON rejected.
  fs.writeFileSync(snap2Path, '{not json');
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /malformed/i);
  fs.unlinkSync(snap2Path);

  // Snapshot containing local project id rejected.
  const leakedIdSnap = {
    ...snap1,
    rev: 2,
    prev: snap1Hash,
    project: { ...snap1.project, id: 'leaked-local-id' },
  };
  fs.writeFileSync(snap2Path, JSON.stringify(leakedIdSnap));
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /local id/i);
  fs.unlinkSync(snap2Path);

  // Snapshot sequence gap (rev 3 without rev 2) rejected.
  const snap3Path = path.join(realShare, 'snap-0000000003.json');
  fs.writeFileSync(snap3Path, JSON.stringify({ ...snap1, rev: 3, prev: snap1Hash }));
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /sequence|incomplete/i);
  fs.unlinkSync(snap3Path);

  // Oversize snapshot file rejected via size limit without loading it into memory.
  const fdOver = fs.openSync(snap2Path, 'w', 0o600);
  fs.ftruncateSync(fdOver, 128 * 1024 * 1024 + 1);
  fs.closeSync(fdOver);
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /size limit/i);
  fs.unlinkSync(snap2Path);

  // Malformed snapshot filename rejected.
  const badNamePath = path.join(realShare, 'snap-2.json');
  fs.writeFileSync(badNamePath, '{}');
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /malformed snapshot filename/i);
  fs.unlinkSync(badNamePath);

  // Non-regular snapshot entry (directory) rejected.
  fs.mkdirSync(snap2Path);
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /symlink|non-regular/i);
  fs.rmdirSync(snap2Path);

  // Unreferenced extra asset in snapshot rejected.
  const extraAssetSnap = {
    ...snap1,
    rev: 2,
    prev: snap1Hash,
    assets: { ...snap1.assets, 'extra-unused': { src: PNG_2, words: [], text: '' } },
  };
  fs.writeFileSync(snap2Path, JSON.stringify(extraAssetSnap));
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /unreferenced/i);
  fs.unlinkSync(snap2Path);

  // Reserved bundled sample asset key in snapshot rejected.
  const reservedAssetSnap = {
    ...snap1,
    rev: 2,
    prev: snap1Hash,
    project: {
      ...snap1.project,
      sheets: [{ ...snap1.project.sheets[0], asset: 'sample-floor-plan' }],
    },
    assets: { 'sample-floor-plan': { src: PNG_1, words: [], text: '' } },
  };
  fs.writeFileSync(snap2Path, JSON.stringify(reservedAssetSnap));
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /reserved/i);
  fs.unlinkSync(snap2Path);

  // Forbidden property name in snapshot JSON rejected.
  fs.writeFileSync(
    snap2Path,
    `{"format":"plumb-share-v1","shareId":"${snap1.shareId}","rev":2,"prev":"${snap1Hash}","project":{"__proto__":{}},"assets":{}}`,
  );
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /forbidden property/i);
  fs.unlinkSync(snap2Path);

  // Mutated asset content under an already-mapped shared key rejected on pull.
  const existingSharedKey = snap1.project.sheets[0].asset;
  const swappedAssetSnap = {
    ...snap1,
    rev: 2,
    prev: snap1Hash,
    assets: { [existingSharedKey]: { src: PNG_2, words: [], text: 'swapped' } },
  };
  fs.writeFileSync(snap2Path, JSON.stringify(swappedAssetSnap));
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /asset content changed/i);
  fs.unlinkSync(snap2Path);

  // Tampered anchor snapshot (rev 1 modified in place) rejected.
  const origSnap1 = fs.readFileSync(snap1Path);
  const tamperedSnap1 = JSON.stringify({ ...snap1, project: { ...snap1.project, name: 'Tampered' } });
  fs.writeFileSync(snap1Path, tamperedSnap1);
  await assert.rejects(() => b.share.sync(pB.id, pB.rev), /history|last synced/i);
  fs.writeFileSync(snap1Path, origSnap1);
  assert.equal((await b.share.sync(pB.id, pB.rev)).status, 'current');

  // Symlink share-bindings.json in userData rejected.
  const symlinkUserData = makeTempDir(t, 'plumb-sym-ud-');
  const bindingsLink = path.join(symlinkUserData, 'share-bindings.json');
  fs.symlinkSync(outsideFile, bindingsLink);
  const badShare = createShare({
    store: b.store,
    userData: symlinkUserData,
    validate: realValidate,
    decide,
  });
  await assert.rejects(() => badShare.info(pB.id), /regular file/i);
});

test('handles read-only shared directory without mutating store or bindings', async (t) => {
  const shareDir = makeTempDir(t, 'plumb-ro-');
  const a = setupReplica(t, 'ro-a');
  const b = setupReplica(t, 'ro-b');

  const pA = a.store.create(makeProject({ name: 'ReadOnly Test' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });

  // Skip chmod test when running as root (root bypasses DAC permissions).
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot) {
    t.skip('running as root bypasses read-only directory permissions');
    return;
  }

  fs.chmodSync(shareDir, 0o555);
  try {
    await assert.rejects(() => a.share.publish(pA.id, pA.rev, shareDir));
    assert.equal(await a.share.info(pA.id), null);
  } finally {
    fs.chmodSync(shareDir, 0o700);
  }

  await a.share.publish(pA.id, pA.rev, shareDir);
  const pB = await b.share.join(shareDir);
  const pB2 = b.store.save(pB.id, pB.rev, { ...pB.project, name: 'Offline RO Edit' });

  fs.chmodSync(shareDir, 0o555);
  try {
    // Push fails cleanly without changing binding.
    await assert.rejects(() => b.share.sync(pB2.id, pB2.rev));
    assert.equal((await b.share.info(pB2.id)).rev, 1);
    assert.equal(b.store.read(pB2.id).project.name, 'Offline RO Edit');
    // Read-only operations (current / fork) still work.
    assert.equal((await a.share.sync(pA.id, pA.rev)).status, 'current');
    const forked = await a.share.fork(pA.id);
    assert.equal(forked.project.name, 'ReadOnly Test');
  } finally {
    fs.chmodSync(shareDir, 0o700);
  }
});

test('sync roundtrip with no-op edit back to synced content stays current', async (t) => {
  const shareDir = makeTempDir(t, 'plumb-noop-');
  const a = setupReplica(t, 'noop-a');
  const p1 = a.store.create(makeProject({ name: 'Stable' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });
  await a.share.publish(p1.id, p1.rev, shareDir);
  const p2 = a.store.save(p1.id, p1.rev, { ...p1.project, name: 'Temp' });
  const p3 = a.store.save(p2.id, p2.rev, { ...p2.project, name: 'Stable' });
  const res = await a.share.sync(p3.id, p3.rev);
  assert.equal(res.status, 'current');
  assert.equal((await a.share.info(p3.id)).localRev, p3.rev);
  assert.deepEqual(listSnapshots(shareDir), ['snap-0000000001.json']);
});

test('rejects invalid decide return values and invalid constructor arguments', async (t) => {
  const shareDir = makeTempDir(t, 'plumb-bad-');
  const a = setupReplica(t, 'bad-a', { decide: () => 'overwrite' });
  const p1 = a.store.create(makeProject(), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });
  await a.share.publish(p1.id, p1.rev, shareDir);
  await assert.rejects(() => a.share.sync(p1.id, p1.rev), /invalid sync decision/i);
  assert.throws(() => createShare({}), /invalid store/i);
});
