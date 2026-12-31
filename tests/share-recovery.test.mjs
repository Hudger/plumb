import { test, onTestFinished } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { engine } from '../platform/engine.mjs';

const require = createRequire(import.meta.url);
const nodeFs = require('node:fs');
const { openStore } = require('../desktop/store.cjs');
const { createShare } = require('../desktop/share.cjs');

const PNG_1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGklEQVR4nGM4d+kaVsQAxG8+fEFDg0ECKwIAekaqKaP7DM0AAAAASUVORK5CYII=';
const PNG_2 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAGklEQVR4nGM4dukUVsQAxE8+vEBDg0ECKwIAhyilKRJx0bgAAAAASUVORK5CYII=';

const wasmPath = new URL('../target/plumb.wasm', import.meta.url);
const hasWasm = fs.existsSync(wasmPath);
const runEngine = hasWasm ? engine(fs.readFileSync(wasmPath)) : null;
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const isPosix = process.platform !== 'win32';
const skipReadOnlyRoot = isRoot ? 'running as root bypasses read-only directory permissions' : false;

function decide(localChanged, remoteChanged) {
  if (!runEngine) throw new Error('target/plumb.wasm is required for share recovery tests');
  return runEngine({
    action: { op: 'sync-choice', id: Number(localChanged), sheet: Number(remoteChanged) },
  }).body;
}

async function realValidate(project) {
  if (!runEngine) throw new Error('target/plumb.wasm is required for share recovery tests');
  const output = runEngine({ project, action: { op: 'validate' } });
  if (!output || (typeof output.error === 'string' && output.error.length > 0)) {
    throw new Error(output?.error || 'Document validation failed');
  }
  if (!output.project || typeof output.project !== 'object') {
    throw new Error('Document validation failed');
  }
  return output.project;
}

function makeTempDir(prefix = 'plumb-share-rec-') {
  const root = os.tmpdir();
  const dir = fs.mkdtempSync(path.join(root, prefix));
  onTestFinished(() => {
    try {
      if (fs.existsSync(dir)) {
        fs.chmodSync(dir, 0o700);
        for (const entry of fs.readdirSync(dir)) {
          const full = path.join(dir, entry);
          const st = fs.lstatSync(full);
          if (st.isDirectory() && !st.isSymbolicLink()) {
            try {
              fs.chmodSync(full, 0o700);
            } catch {
              // Ignore best-effort cleanup chmod failure.
            }
          }
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  });
  return dir;
}

function setupReplica(label, options = {}) {
  const base = makeTempDir(`plumb-${label}-`);
  const dbPath = path.join(base, 'plumb.sqlite');
  const userData = path.join(base, 'userData');
  fs.mkdirSync(userData, { mode: 0o700 });
  const store = openStore(dbPath, options.storeOptions);
  onTestFinished(() => {
    try {
      fs.chmodSync(userData, 0o700);
    } catch {
      // Best-effort restore.
    }
    store.close();
  });
  const share = createShare({
    store: options.wrapStore ? options.wrapStore(store) : store,
    userData,
    validate: options.validate || realValidate,
    decide: options.decide || decide,
  });
  return { base, dbPath, userData, store, share };
}

function makeShareFor(replica) {
  return createShare({
    store: replica.store,
    userData: replica.userData,
    validate: realValidate,
    decide,
  });
}

function makeProject(overrides = {}) {
  return {
    version: 1,
    next: 2,
    name: 'Cedar Takeoff',
    client: 'North Builders',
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

function listSnapshots(dir) {
  return fs.readdirSync(dir).filter((n) => n.startsWith('snap-')).sort();
}

function listStageFiles(dir) {
  return fs.readdirSync(dir).filter((n) => n.startsWith('.stage-') || n.startsWith('.share-bindings-stage-')).sort();
}

function makeErrno(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function withPatchedFs(patches, fn) {
  const originals = {};
  for (const [name, replacement] of Object.entries(patches)) {
    originals[name] = nodeFs[name];
    nodeFs[name] = replacement(originals[name]);
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [name, orig] of Object.entries(originals)) {
        nodeFs[name] = orig;
      }
    });
}

function supportsDefaultAcl(dir) {
  if (!isPosix) return false;
  const check = spawnSync('setfacl', ['-m', 'd:u::rwx,d:g::r-x,d:m::rwx,d:o::---', dir], {
    encoding: 'utf8',
  });
  return check.status === 0;
}

test('real read-only userData prevents linking snapshots on publish/push and allows clean retry', { skip: skipReadOnlyRoot }, async () => {
  const shareDir = makeTempDir('plumb-ro-ud-share-');
  const a = setupReplica('ro-ud-a');
  const p1 = a.store.create(makeProject({ name: 'RO Publish' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });

  // Read-only userData during publish: no snapshot linked, no orphaned binding or stage files.
  fs.chmodSync(a.userData, 0o555);
  try {
    await assert.rejects(() => a.share.publish(p1.id, p1.rev, shareDir), /EACCES|EROFS|permission/i);
    assert.deepEqual(listSnapshots(shareDir), []);
    assert.deepEqual(listStageFiles(shareDir), []);
    assert.deepEqual(fs.readdirSync(a.userData), []);
  } finally {
    fs.chmodSync(a.userData, 0o700);
  }

  // Retrying publish succeeds cleanly.
  const pub = await a.share.publish(p1.id, p1.rev, shareDir);
  assert.equal(pub.rev, 1);
  assert.deepEqual(listSnapshots(shareDir), ['snap-0000000001.json']);
  assert.deepEqual(listStageFiles(a.userData), []);
  assert.equal(fs.existsSync(path.join(a.userData, 'share-bindings.pending.json')), false);

  // Edit locally and make userData read-only during push: no snap-2 linked, binding stays at rev 1.
  const p2 = a.store.save(p1.id, p1.rev, { ...p1.project, name: 'RO Push Edit' });
  fs.chmodSync(a.userData, 0o555);
  try {
    await assert.rejects(() => a.share.sync(p2.id, p2.rev), /EACCES|EROFS|permission/i);
    assert.deepEqual(listSnapshots(shareDir), ['snap-0000000001.json']);
    assert.deepEqual(listStageFiles(shareDir), []);
    assert.equal((await a.share.info(p2.id)).rev, 1);
    assert.equal(fs.existsSync(path.join(a.userData, 'share-bindings.pending.json')), false);
  } finally {
    fs.chmodSync(a.userData, 0o700);
  }

  // Retrying push succeeds cleanly and subsequent sync is current.
  const pushed = await a.share.sync(p2.id, p2.rev);
  assert.equal(pushed.status, 'push');
  assert.deepEqual(listSnapshots(shareDir), ['snap-0000000001.json', 'snap-0000000002.json']);
  const cur = await a.share.sync(p2.id, p2.rev);
  assert.equal(cur.status, 'current');
});

test('real read-only userData prevents orphaned local projects on join and pull', { skip: skipReadOnlyRoot }, async () => {
  const shareDir = makeTempDir('plumb-ro-ud-jp-');
  const a = setupReplica('ro-jp-a');
  const b = setupReplica('ro-jp-b');
  const pA1 = a.store.create(makeProject({ name: 'JP Base' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });
  await a.share.publish(pA1.id, pA1.rev, shareDir);

  // Read-only userData on join fails before store.create creates an orphan.
  fs.chmodSync(b.userData, 0o555);
  try {
    await assert.rejects(() => b.share.join(shareDir), /EACCES|EROFS|permission/i);
    assert.equal(b.store.list().length, 0);
    assert.deepEqual(fs.readdirSync(b.userData), []);
  } finally {
    fs.chmodSync(b.userData, 0o700);
  }

  const pB = await b.share.join(shareDir);
  assert.equal(b.store.list().length, 1);
  assert.equal((await b.share.info(pB.id)).rev, 1);

  // A pushes rev 2; read-only userData on B prevents store.save on pull.
  const pA2 = a.store.save(pA1.id, pA1.rev, { ...pA1.project, name: 'JP Rev 2' });
  assert.equal((await a.share.sync(pA2.id, pA2.rev)).status, 'push');

  fs.chmodSync(b.userData, 0o555);
  try {
    await assert.rejects(() => b.share.sync(pB.id, pB.rev), /EACCES|EROFS|permission/i);
    assert.equal(b.store.read(pB.id).rev, pB.rev);
    assert.equal(b.store.read(pB.id).project.name, 'JP Base');
    assert.equal((await b.share.info(pB.id)).rev, 1);
    assert.equal(fs.existsSync(path.join(b.userData, 'share-bindings.pending.json')), false);
  } finally {
    fs.chmodSync(b.userData, 0o700);
  }

  const pulled = await b.share.sync(pB.id, pB.rev);
  assert.equal(pulled.status, 'pull');
  assert.equal(pulled.record.project.name, 'JP Rev 2');
  assert.equal((await b.share.sync(pulled.record.id, pulled.record.rev)).status, 'current');
});

test('injected ENOSPC while staging bindings or pending journal links no snapshot and leaves no orphan', async () => {
  const shareDir = makeTempDir('plumb-enospc-share-');
  const a = setupReplica('enospc-a');
  const p1 = a.store.create(makeProject({ name: 'Disk Full Test' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });

  // Fail while opening staged bindings file on publish.
  await withPatchedFs(
    {
      openSync: (orig) => (filePath, flags, mode) => {
        if (typeof filePath === 'string' && filePath.includes('.share-bindings-stage-')) {
          throw makeErrno('ENOSPC', 'No space left on device (staged bindings)');
        }
        return orig(filePath, flags, mode);
      },
    },
    async () => {
      await assert.rejects(() => a.share.publish(p1.id, p1.rev, shareDir), /ENOSPC|No space/i);
    },
  );
  assert.deepEqual(listSnapshots(shareDir), []);
  assert.deepEqual(listStageFiles(shareDir), []);
  assert.deepEqual(fs.readdirSync(a.userData), []);

  // Fail while renaming pending journal into place on publish.
  await withPatchedFs(
    {
      renameSync: (orig) => (from, to) => {
        if (typeof to === 'string' && to.endsWith('share-bindings.pending.json')) {
          throw makeErrno('ENOSPC', 'No space left on device (pending)');
        }
        return orig(from, to);
      },
    },
    async () => {
      await assert.rejects(() => a.share.publish(p1.id, p1.rev, shareDir), /ENOSPC|No space/i);
    },
  );
  assert.deepEqual(listSnapshots(shareDir), []);
  assert.deepEqual(listStageFiles(shareDir), []);
  assert.deepEqual(fs.readdirSync(a.userData), []);

  // Retry publish succeeds.
  await a.share.publish(p1.id, p1.rev, shareDir);
  const p2 = a.store.save(p1.id, p1.rev, { ...p1.project, name: 'Disk Full Push' });

  // Fail while writing pending journal during push.
  await withPatchedFs(
    {
      renameSync: (orig) => (from, to) => {
        if (typeof to === 'string' && to.endsWith('share-bindings.pending.json')) {
          throw makeErrno('ENOSPC', 'No space left on device (push pending)');
        }
        return orig(from, to);
      },
    },
    async () => {
      await assert.rejects(() => a.share.sync(p2.id, p2.rev), /ENOSPC|No space/i);
    },
  );
  assert.deepEqual(listSnapshots(shareDir), ['snap-0000000001.json']);
  assert.deepEqual(listStageFiles(a.userData), []);
  assert.equal(fs.existsSync(path.join(a.userData, 'share-bindings.pending.json')), false);
  assert.equal((await a.share.info(p2.id)).rev, 1);

  // Retry push succeeds cleanly.
  assert.equal((await a.share.sync(p2.id, p2.rev)).status, 'push');
  assert.deepEqual(listSnapshots(shareDir), ['snap-0000000001.json', 'snap-0000000002.json']);
  assert.equal((await a.share.sync(p2.id, p2.rev)).status, 'current');
});

test('recovers cleanly from crash after publish link and before bindings commit', async () => {
  const shareDir = makeTempDir('plumb-crash-pub-');
  const a = setupReplica('crash-pub');
  const p1 = a.store.create(makeProject({ name: 'Crash Publish' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });

  await withPatchedFs(
    {
      renameSync: (orig) => (from, to) => {
        if (typeof to === 'string' && to.endsWith('share-bindings.json')) {
          throw makeErrno('EIO', 'Simulated crash before bindings commit');
        }
        return orig(from, to);
      },
    },
    async () => {
      await assert.rejects(() => a.share.publish(p1.id, p1.rev, shareDir), /Simulated crash/i);
    },
  );

  // Snapshot 1 is linked, pending + staged remain on disk privately, share-bindings.json not yet written.
  assert.deepEqual(listSnapshots(shareDir), ['snap-0000000001.json']);
  const pendingPath = path.join(a.userData, 'share-bindings.pending.json');
  assert.equal(fs.existsSync(pendingPath), true);
  assert.equal(fs.existsSync(path.join(a.userData, 'share-bindings.json')), false);
  if (isPosix) {
    assert.equal(fs.statSync(pendingPath).mode & 0o777, 0o600);
  }
  const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  const stagedPath = path.join(a.userData, pending.stagedFile);
  assert.equal(fs.existsSync(stagedPath), true);
  if (isPosix) {
    assert.equal(fs.statSync(stagedPath).mode & 0o777, 0o600);
  }

  // Fresh instance simulates process restart.
  const restarted = makeShareFor(a);
  const info = await restarted.info(p1.id);
  assert.deepEqual(info, { directory: fs.realpathSync(shareDir), rev: 1, localRev: 1 });

  // Retrying publish recognizes recovered binding rather than failing as occupied folder.
  await assert.rejects(() => restarted.publish(p1.id, p1.rev, shareDir), /already shared/i);
  assert.equal(fs.existsSync(pendingPath), false);
  assert.deepEqual(listStageFiles(a.userData), []);
  assert.equal(fs.existsSync(path.join(a.userData, 'share-bindings.json')), true);

  // Subsequent sync is current (no false conflict).
  const cur = await restarted.sync(p1.id, p1.rev);
  assert.equal(cur.status, 'current');
});

test('recovers cleanly from crash after push link (including post-link throw, remote advance, and local advance)', async () => {
  const shareDir = makeTempDir('plumb-crash-push-');
  const a = setupReplica('crash-push-a');
  const b = setupReplica('crash-push-b');
  const p1 = a.store.create(makeProject({ name: 'Crash Push v1' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });
  await a.share.publish(p1.id, p1.rev, shareDir);
  const pB1 = await b.share.join(shareDir);

  // Case 1: throw right after kernel linkSync succeeded (simulates unexpected post-link error).
  const p2 = a.store.save(p1.id, p1.rev, { ...p1.project, name: 'Crash Push v2' });
  await withPatchedFs(
    {
      linkSync: (orig) => (src, dst) => {
        orig(src, dst);
        throw makeErrno('EIO', 'Post-link I/O error');
      },
    },
    async () => {
      await assert.rejects(() => a.share.sync(p2.id, p2.rev), /Post-link I\/O error/i);
    },
  );
  assert.deepEqual(listSnapshots(shareDir), ['snap-0000000001.json', 'snap-0000000002.json']);
  assert.equal(fs.existsSync(path.join(a.userData, 'share-bindings.pending.json')), true);

  // Restarted instance recovers and sees current instead of false conflict.
  const restartedA1 = makeShareFor(a);
  assert.equal((await restartedA1.info(p2.id)).rev, 2);
  assert.equal((await restartedA1.sync(p2.id, p2.rev)).status, 'current');
  assert.equal(fs.existsSync(path.join(a.userData, 'share-bindings.pending.json')), false);

  // Case 2: crash before bindings rename on push v3, then B pulls v3 and pushes v4 while A is down.
  const p3 = a.store.save(p2.id, p2.rev, { ...p2.project, name: 'Crash Push v3' });
  await withPatchedFs(
    {
      renameSync: (orig) => (from, to) => {
        if (typeof to === 'string' && to.endsWith('share-bindings.json')) {
          throw makeErrno('EIO', 'Crash before push bindings rename');
        }
        return orig(from, to);
      },
    },
    async () => {
      await assert.rejects(() => restartedA1.sync(p3.id, p3.rev), /Crash before push/i);
    },
  );
  const pB3 = (await b.share.sync(pB1.id, pB1.rev)).record;
  assert.equal(pB3.project.name, 'Crash Push v3');
  const pB4 = b.store.save(pB3.id, pB3.rev, { ...pB3.project, name: 'B Push v4' });
  assert.equal((await b.share.sync(pB4.id, pB4.rev)).status, 'push');

  // Restarted A recovers v3 and pulls v4 cleanly (no false conflict).
  const restartedA2 = makeShareFor(a);
  const pulled4 = await restartedA2.sync(p3.id, p3.rev);
  assert.equal(pulled4.status, 'pull');
  assert.equal(pulled4.record.project.name, 'B Push v4');
  assert.equal((await restartedA2.info(p3.id)).rev, 4);
  assert.equal(fs.existsSync(path.join(a.userData, 'share-bindings.pending.json')), false);

  // Case 3: crash before bindings rename on push v5, then A edits locally to v6 before recovery.
  const p5 = a.store.save(pulled4.record.id, pulled4.record.rev, { ...pulled4.record.project, name: 'A Push v5' });
  await withPatchedFs(
    {
      renameSync: (orig) => (from, to) => {
        if (typeof to === 'string' && to.endsWith('share-bindings.json')) {
          throw makeErrno('EIO', 'Crash on v5 rename');
        }
        return orig(from, to);
      },
    },
    async () => {
      await assert.rejects(() => restartedA2.sync(p5.id, p5.rev), /Crash on v5 rename/i);
    },
  );
  const p6 = a.store.save(p5.id, p5.rev, { ...p5.project, name: 'A Push v6' });
  const restartedA3 = makeShareFor(a);
  const pushed6 = await restartedA3.sync(p6.id, p6.rev);
  assert.equal(pushed6.status, 'push');
  assert.equal((await restartedA3.info(p6.id)).rev, 6);
  assert.equal(listSnapshots(shareDir).length, 6);
});

test('rolls back pre-link pending commit and stays conservative on competing, corrupt, or missing snapshots', async () => {
  const shareDir = makeTempDir('plumb-cons-share-');
  const a = setupReplica('cons-a');
  const b = setupReplica('cons-b');
  const p1 = a.store.create(makeProject({ name: 'Conservative Base' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });
  await a.share.publish(p1.id, p1.rev, shareDir);
  const pB1 = await b.share.join(shareDir);

  // Simulate crash right AFTER staging pending/staged and BEFORE snap-2 link.
  const bindingsPath = path.join(a.userData, 'share-bindings.json');
  const pendingPath = path.join(a.userData, 'share-bindings.pending.json');
  const origBindingsBytes = fs.readFileSync(bindingsPath);
  const origBindings = JSON.parse(origBindingsBytes.toString('utf8'));
  const prevBinding = origBindings.bindings[p1.id];
  const p2 = a.store.save(p1.id, p1.rev, { ...p1.project, name: 'A Pre-Link Edit' });

  const stagedFile = `.share-bindings-stage-${crypto.randomUUID()}.json`;
  const fakeNextBinding = {
    ...prevBinding,
    rev: 2,
    hash: 'a'.repeat(64),
    localRev: p2.rev,
    contentHash: 'b'.repeat(64),
  };
  const stagedBytes = Buffer.from(
    JSON.stringify({ version: 1, bindings: { [p1.id]: fakeNextBinding } }),
    'utf8',
  );
  fs.writeFileSync(path.join(a.userData, stagedFile), stagedBytes, { mode: 0o600 });
  const pendingPayload = {
    version: 1,
    op: 'push',
    projectId: p1.id,
    stagedFile,
    stagedHash: sha256(stagedBytes),
    previousBindingsHash: sha256(origBindingsBytes),
    previousBinding: prevBinding,
    nextBinding: fakeNextBinding,
  };
  fs.writeFileSync(pendingPath, JSON.stringify(pendingPayload), { mode: 0o600 });

  // Subcase A: share directory temporarily missing -> preserves pending and throws.
  const movedDir = `${shareDir}-moved`;
  fs.renameSync(shareDir, movedDir);
  try {
    await assert.rejects(() => a.share.info(p1.id), /does not exist/i);
    assert.equal(fs.existsSync(pendingPath), true);
  } finally {
    fs.renameSync(movedDir, shareDir);
  }

  // Subcase B: unrelated project info still works even when another project has a pending commit on a missing dir.
  const otherDir = makeTempDir('plumb-other-share-');
  const aOther = setupReplica('cons-other');
  const other1 = aOther.store.create(makeProject({ name: 'Other Job' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });
  await aOther.share.publish(other1.id, other1.rev, otherDir);
  const otherBindingsPath = path.join(aOther.userData, 'share-bindings.json');
  const otherBindingsBytes = fs.readFileSync(otherBindingsPath);
  const otherBindings = JSON.parse(otherBindingsBytes.toString('utf8'));
  const otherPrev = otherBindings.bindings[other1.id];
  const ghostId = crypto.randomUUID();
  const ghostStage = `.share-bindings-stage-${crypto.randomUUID()}.json`;
  const ghostNext = {
    shareId: crypto.randomUUID(),
    directory: path.join(aOther.base, 'unmounted-drive'),
    rev: 1,
    hash: 'c'.repeat(64),
    localRev: 1,
    contentHash: 'd'.repeat(64),
    sharedToLocal: {},
    localToShared: {},
  };
  const ghostStageBytes = Buffer.from(
    JSON.stringify({ version: 1, bindings: { ...otherBindings.bindings, [ghostId]: ghostNext } }),
    'utf8',
  );
  fs.writeFileSync(path.join(aOther.userData, ghostStage), ghostStageBytes, { mode: 0o600 });
  fs.writeFileSync(
    path.join(aOther.userData, 'share-bindings.pending.json'),
    JSON.stringify({
      version: 1,
      op: 'publish',
      projectId: ghostId,
      stagedFile: ghostStage,
      stagedHash: sha256(ghostStageBytes),
      previousBindingsHash: sha256(otherBindingsBytes),
      previousBinding: null,
      nextBinding: ghostNext,
    }),
    { mode: 0o600 },
  );
  assert.deepEqual(await aOther.share.info(other1.id), {
    directory: otherPrev.directory,
    rev: 1,
    localRev: 1,
  });

  // Subcase C: snap-2 is corrupt -> preserves pending and throws.
  const snap2Path = path.join(shareDir, 'snap-0000000002.json');
  fs.writeFileSync(snap2Path, '{corrupt');
  await assert.rejects(() => a.share.sync(p2.id, p2.rev), /malformed/i);
  assert.equal(fs.existsSync(pendingPath), true);
  fs.unlinkSync(snap2Path);

  // Subcase D: snap-2 missing -> rolls back pending/staged and allows clean retry push.
  assert.equal((await a.share.info(p1.id)).rev, 1);
  assert.equal((await a.share.sync(p2.id, p2.rev)).status, 'push');
  assert.equal(fs.existsSync(pendingPath), false);
  assert.deepEqual(listStageFiles(a.userData), []);
  assert.deepEqual(listSnapshots(shareDir), ['snap-0000000001.json', 'snap-0000000002.json']);

  // Subcase E: competing writer won snap-3 while A had pending push for snap-3 -> rolls back & reports conflict.
  const pB2 = (await b.share.sync(pB1.id, pB1.rev)).record;
  const pB3 = b.store.save(pB2.id, pB2.rev, { ...pB2.project, name: 'B Won Rev 3' });
  assert.equal((await b.share.sync(pB3.id, pB3.rev)).status, 'push');

  const p3 = a.store.save(p2.id, p2.rev, { ...p2.project, name: 'A Lost Rev 3' });
  const aBindingsBytes2 = fs.readFileSync(bindingsPath);
  const aPrev2 = JSON.parse(aBindingsBytes2.toString('utf8')).bindings[p1.id];
  const stagedFile2 = `.share-bindings-stage-${crypto.randomUUID()}.json`;
  const fakeNext2 = {
    ...aPrev2,
    rev: 3,
    hash: 'e'.repeat(64),
    localRev: p3.rev,
    contentHash: 'f'.repeat(64),
  };
  const stagedBytes2 = Buffer.from(
    JSON.stringify({ version: 1, bindings: { [p1.id]: fakeNext2 } }),
    'utf8',
  );
  fs.writeFileSync(path.join(a.userData, stagedFile2), stagedBytes2, { mode: 0o600 });
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      version: 1,
      op: 'push',
      projectId: p1.id,
      stagedFile: stagedFile2,
      stagedHash: sha256(stagedBytes2),
      previousBindingsHash: sha256(aBindingsBytes2),
      previousBinding: aPrev2,
      nextBinding: fakeNext2,
    }),
    { mode: 0o600 },
  );
  const conflictRes = await a.share.sync(p3.id, p3.rev);
  assert.equal(conflictRes.status, 'conflict');
  assert.equal(fs.existsSync(pendingPath), false);
  assert.equal((await a.share.info(p3.id)).rev, 2);
});

test('recovery merges unrelated project bindings, handles corrupt staged file, and cleans already-committed pending', async () => {
  const dir1 = makeTempDir('plumb-merge-1-');
  const dir2 = makeTempDir('plumb-merge-2-');
  const a = setupReplica('merge-a');
  const p1 = a.store.create(makeProject({ name: 'Job One' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });
  await a.share.publish(p1.id, p1.rev, dir1);

  const p1v2 = a.store.save(p1.id, p1.rev, { ...p1.project, name: 'Job One v2' });
  await withPatchedFs(
    {
      renameSync: (orig) => (from, to) => {
        if (typeof to === 'string' && to.endsWith('share-bindings.json')) {
          throw makeErrno('EIO', 'Simulated rename crash');
        }
        return orig(from, to);
      },
    },
    async () => {
      await assert.rejects(() => a.share.sync(p1v2.id, p1v2.rev), /Simulated rename crash/i);
    },
  );

  // Corrupt the staged file AND add an unrelated second project binding to share-bindings.json.
  const bindingsPath = path.join(a.userData, 'share-bindings.json');
  const pendingPath = path.join(a.userData, 'share-bindings.pending.json');
  const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  fs.writeFileSync(path.join(a.userData, pending.stagedFile), 'corrupted!');

  const p2 = a.store.create(
    makeProject({
      name: 'Job Two',
      sheets: [{ id: 1, name: 'A101', asset: 'plan-b', width: 1000, height: 800 }],
    }),
    { 'plan-b': { src: PNG_2, words: [], text: '' } },
  );
  const currentBindings = JSON.parse(fs.readFileSync(bindingsPath, 'utf8'));
  currentBindings.bindings[p2.id] = {
    shareId: crypto.randomUUID(),
    directory: fs.realpathSync(dir2),
    rev: 1,
    hash: '1'.repeat(64),
    localRev: p2.rev,
    contentHash: '2'.repeat(64),
    sharedToLocal: {},
    localToShared: {},
  };
  fs.writeFileSync(bindingsPath, JSON.stringify(currentBindings), { mode: 0o600 });

  // Recovery merges Job One rev 2 from pending.nextBinding while preserving Job Two!
  assert.equal((await a.share.sync(p1v2.id, p1v2.rev)).status, 'current');
  assert.equal((await a.share.info(p1v2.id)).rev, 2);
  assert.equal((await a.share.info(p2.id)).rev, 1);
  assert.equal(fs.existsSync(pendingPath), false);
  assert.deepEqual(listStageFiles(a.userData), []);

  // Leftover pending file when share-bindings.json already contains nextBinding is simply cleaned up.
  const alreadyBytes = fs.readFileSync(bindingsPath);
  const alreadyBinding = JSON.parse(alreadyBytes.toString('utf8')).bindings[p1v2.id];
  const fakeStage = `.share-bindings-stage-${crypto.randomUUID()}.json`;
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      version: 1,
      op: 'push',
      projectId: p1v2.id,
      stagedFile: fakeStage,
      stagedHash: sha256(alreadyBytes),
      previousBindingsHash: sha256(alreadyBytes),
      previousBinding: { ...alreadyBinding, rev: 1 },
      nextBinding: alreadyBinding,
    }),
    { mode: 0o600 },
  );
  assert.equal((await a.share.sync(p1v2.id, p1v2.rev)).status, 'current');
  assert.equal(fs.existsSync(pendingPath), false);

  // Conflicting binding for the SAME project refuses to clobber and preserves pending.
  const tampered = JSON.parse(fs.readFileSync(bindingsPath, 'utf8'));
  tampered.bindings[p1v2.id] = { ...alreadyBinding, rev: 9, hash: '9'.repeat(64) };
  fs.writeFileSync(bindingsPath, JSON.stringify(tampered), { mode: 0o600 });
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      version: 1,
      op: 'push',
      projectId: p1v2.id,
      stagedFile: fakeStage,
      stagedHash: '0'.repeat(64),
      previousBindingsHash: sha256(alreadyBytes),
      previousBinding: { ...alreadyBinding, rev: 1 },
      nextBinding: { ...alreadyBinding, rev: 2 },
    }),
    { mode: 0o600 },
  );
  await assert.rejects(() => a.share.sync(p1v2.id, p1v2.rev), /conflicts with current bindings/i);
  assert.equal(fs.existsSync(pendingPath), true);
});

test('recovers pull crashes using local store content verification and rolls back when store was unchanged or diverged', async () => {
  const shareDir = makeTempDir('plumb-crash-pull-');
  const a = setupReplica('pull-a');
  const b = setupReplica('pull-b');
  const pA1 = a.store.create(makeProject({ name: 'Pull Base' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });
  await a.share.publish(pA1.id, pA1.rev, shareDir);
  const pB1 = await b.share.join(shareDir);

  const pA2 = a.store.save(pA1.id, pA1.rev, { ...pA1.project, name: 'Pull Rev 2' });
  assert.equal((await a.share.sync(pA2.id, pA2.rev)).status, 'push');

  // Crash right after store.save during pull, before bindings rename.
  await withPatchedFs(
    {
      renameSync: (orig) => (from, to) => {
        if (typeof to === 'string' && to.endsWith('share-bindings.json')) {
          throw makeErrno('EIO', 'Simulated pull rename crash');
        }
        return orig(from, to);
      },
    },
    async () => {
      await assert.rejects(() => b.share.sync(pB1.id, pB1.rev), /Simulated pull rename crash/i);
    },
  );

  // Store is at rev 2 with pulled content; pending exists; bindings still at rev 1.
  assert.equal(b.store.read(pB1.id).rev, 2);
  assert.equal(b.store.read(pB1.id).project.name, 'Pull Rev 2');
  const pendingPath = path.join(b.userData, 'share-bindings.pending.json');
  assert.equal(fs.existsSync(pendingPath), true);

  // Restarted instance verifies content hash and rolls forward bindings cleanly.
  const restartedB = makeShareFor(b);
  assert.equal((await restartedB.info(pB1.id)).rev, 2);
  const cur = await restartedB.sync(pB1.id, 2);
  assert.equal(cur.status, 'current');
  assert.equal(fs.existsSync(pendingPath), false);

  // Simulated pull pending where store.save did NOT run -> rolls back and allows retry pull.
  const pA3 = a.store.save(pA2.id, pA2.rev, { ...pA2.project, name: 'Pull Rev 3' });
  assert.equal((await a.share.sync(pA3.id, pA3.rev)).status, 'push');
  const bBindingsBytes = fs.readFileSync(path.join(b.userData, 'share-bindings.json'));
  const bPrev = JSON.parse(bBindingsBytes.toString('utf8')).bindings[pB1.id];
  const fakePullStage = `.share-bindings-stage-${crypto.randomUUID()}.json`;
  const fakePullNext = { ...bPrev, rev: 3, hash: '3'.repeat(64), localRev: 3, contentHash: '4'.repeat(64) };
  const fakePullStageBytes = Buffer.from(
    JSON.stringify({ version: 1, bindings: { [pB1.id]: fakePullNext } }),
    'utf8',
  );
  fs.writeFileSync(path.join(b.userData, fakePullStage), fakePullStageBytes, { mode: 0o600 });
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      version: 1,
      op: 'pull',
      projectId: pB1.id,
      stagedFile: fakePullStage,
      stagedHash: sha256(fakePullStageBytes),
      previousBindingsHash: sha256(bBindingsBytes),
      previousBinding: bPrev,
      nextBinding: fakePullNext,
    }),
    { mode: 0o600 },
  );
  const pulled3 = await restartedB.sync(pB1.id, 2);
  assert.equal(pulled3.status, 'pull');
  assert.equal(pulled3.record.project.name, 'Pull Rev 3');
  assert.equal(fs.existsSync(pendingPath), false);

  // Simulated pull pending where another writer saved different content at localRev+1 -> rolls back conservatively.
  const pA4 = a.store.save(pA3.id, pA3.rev, { ...pA3.project, name: 'Pull Rev 4' });
  assert.equal((await a.share.sync(pA4.id, pA4.rev)).status, 'push');
  const b4 = b.store.save(pB1.id, pulled3.record.rev, { ...pulled3.record.project, name: 'Local Diverged' });
  const bBindingsBytes2 = fs.readFileSync(path.join(b.userData, 'share-bindings.json'));
  const bPrev2 = JSON.parse(bBindingsBytes2.toString('utf8')).bindings[pB1.id];
  const fakePullStage2 = `.share-bindings-stage-${crypto.randomUUID()}.json`;
  const fakePullNext2 = { ...bPrev2, rev: 4, hash: '5'.repeat(64), localRev: b4.rev, contentHash: '6'.repeat(64) };
  const fakePullStageBytes2 = Buffer.from(
    JSON.stringify({ version: 1, bindings: { [pB1.id]: fakePullNext2 } }),
    'utf8',
  );
  fs.writeFileSync(path.join(b.userData, fakePullStage2), fakePullStageBytes2, { mode: 0o600 });
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      version: 1,
      op: 'pull',
      projectId: pB1.id,
      stagedFile: fakePullStage2,
      stagedHash: sha256(fakePullStageBytes2),
      previousBindingsHash: sha256(bBindingsBytes2),
      previousBinding: bPrev2,
      nextBinding: fakePullNext2,
    }),
    { mode: 0o600 },
  );
  const conflict = await restartedB.sync(pB1.id, b4.rev);
  assert.equal(conflict.status, 'conflict');
  assert.equal(fs.existsSync(pendingPath), false);
});

test('preserves store.publishAtRevision contract and cleans up pending when commit fence rejects stale rev', async () => {
  const shareDir = makeTempDir('plumb-fence-');
  const calls = [];
  let beforeCommit = null;
  const a = setupReplica('fence-a', {
    validate: async (project) => {
      const out = await realValidate(project);
      if (beforeCommit) beforeCommit();
      return out;
    },
    wrapStore: (store) => ({
      ...store,
      publishAtRevision(id, rev, commit) {
        calls.push({ id, rev, commitType: typeof commit });
        return store.publishAtRevision(id, rev, commit);
      },
    }),
  });
  const writer = openStore(a.dbPath);
  onTestFinished(() => writer.close());

  const p1 = a.store.create(makeProject({ name: 'Fence Test' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });
  beforeCommit = () => {
    const cur = writer.read(p1.id);
    writer.save(p1.id, cur.rev, { ...cur.project, name: 'Concurrent Writer' });
  };
  await assert.rejects(() => a.share.publish(p1.id, p1.rev, shareDir), /stale revision/i);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, p1.id);
  assert.equal(calls[0].rev, p1.rev);
  assert.equal(calls[0].commitType, 'function');
  assert.deepEqual(listSnapshots(shareDir), []);
  assert.deepEqual(listStageFiles(shareDir), []);
  assert.deepEqual(fs.readdirSync(a.userData), []);
});

test('snapshot permissions respect POSIX umask/default group ACL while bindings remain private 0600', { skip: !isPosix }, async () => {
  const shareDir = makeTempDir('plumb-perm-share-');
  const hasAcl = supportsDefaultAcl(shareDir);
  const a = setupReplica('perm-a');
  if (hasAcl) {
    // Also apply a default group ACL on userData to prove bindings stay strictly 0600.
    supportsDefaultAcl(a.userData);
  }
  const p1 = a.store.create(makeProject({ name: 'Perm Test' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });

  await a.share.publish(p1.id, p1.rev, shareDir);
  const p2 = a.store.save(p1.id, p1.rev, { ...p1.project, name: 'Perm Test v2' });
  await a.share.sync(p2.id, p2.rev);

  for (const name of ['snap-0000000001.json', 'snap-0000000002.json']) {
    const snapPath = path.join(shareDir, name);
    const mode = fs.statSync(snapPath).mode & 0o777;
    assert.notEqual(mode, 0o600, `${name} should not be forced private 0600`);
    assert.equal((mode & 0o040) !== 0, true, `${name} should remain group-readable`);
    assert.equal(mode & 0o022, 0, `${name} should not be group- or world-writable`);
    if (hasAcl) {
      assert.equal(mode & 0o007, 0, `${name} should respect default other::--- ACL`);
      const aclText = execFileSync('getfacl', ['-p', snapPath], { encoding: 'utf8' });
      assert.match(aclText, /group::r-x\s+#effective:r--/);
    }
  }

  const bindingsPath = path.join(a.userData, 'share-bindings.json');
  const bindingsMode = fs.statSync(bindingsPath).mode & 0o777;
  assert.equal(bindingsMode, 0o600, 'share-bindings.json must remain private 0600');
  if (hasAcl) {
    const aclText = execFileSync('getfacl', ['-p', bindingsPath], { encoding: 'utf8' });
    assert.match(aclText, /mask::---/);
  }
});

test('symlinked share-bindings.json introduced before commit blocks rename and preserves pending recovery', async () => {
  const shareDir = makeTempDir('plumb-sym-commit-');
  const outside = path.join(makeTempDir('plumb-outside-'), 'outside.json');
  fs.writeFileSync(outside, '{}');
  const a = setupReplica('sym-commit');
  const p1 = a.store.create(makeProject({ name: 'Symlink Commit' }), {
    'plan-a': { src: PNG_1, words: [], text: '' },
  });
  await a.share.publish(p1.id, p1.rev, shareDir);
  const bindingsPath = path.join(a.userData, 'share-bindings.json');
  const backupBytes = fs.readFileSync(bindingsPath);
  const p2 = a.store.save(p1.id, p1.rev, { ...p1.project, name: 'Symlink Commit v2' });

  // Swap share-bindings.json with a symlink right after snapshot links and before commit.
  await withPatchedFs(
    {
      linkSync: (orig) => (src, dst) => {
        orig(src, dst);
        fs.unlinkSync(bindingsPath);
        fs.symlinkSync(outside, bindingsPath);
      },
    },
    async () => {
      await assert.rejects(() => a.share.sync(p2.id, p2.rev), /regular file/i);
    },
  );

  // Restore original regular file; recovery completes cleanly.
  fs.unlinkSync(bindingsPath);
  fs.writeFileSync(bindingsPath, backupBytes, { mode: 0o600 });
  assert.equal(fs.readFileSync(outside, 'utf8'), '{}');
  assert.equal(fs.existsSync(path.join(a.userData, 'share-bindings.pending.json')), true);

  const cur = await a.share.sync(p2.id, p2.rev);
  assert.equal(cur.status, 'current');
  assert.equal((await a.share.info(p2.id)).rev, 2);
  assert.equal(fs.existsSync(path.join(a.userData, 'share-bindings.pending.json')), false);
});