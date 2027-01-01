import { afterAll, test, expect } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createDialogs, dialogInvocations, FIXED_DIALOG_SCRIPTS } from '../desktop/dialogs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = path.join(ROOT, 'desktop', 'host.mjs');
const FIXTURE_PDF = path.join(ROOT, 'tests', 'fixtures', 'pages.pdf');
const SAMPLE_PNG = path.join(ROOT, 'target', 'sample-ground.png');
const MAX_REQUEST = 64 * 1024 * 1024;
const scratchDirs = [];
const scratchFiles = new Set();

function makeScratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumb-host-test-'));
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  scratchDirs.push(dir);
  return dir;
}

function trackFile(filePath) {
  scratchFiles.add(path.resolve(filePath));
  return filePath;
}

function trackDir(dirPath) {
  scratchDirs.push(path.resolve(dirPath));
}

function writeTracked(filePath, data, options) {
  trackFile(filePath);
  fs.writeFileSync(filePath, data, options);
}

afterAll(() => {
  for (const file of scratchFiles) {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
  scratchFiles.clear();
  for (let i = scratchDirs.length - 1; i >= 0; i -= 1) {
    try { fs.rmdirSync(scratchDirs[i]); } catch { /* ignore */ }
  }
  scratchDirs.length = 0;
});

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!Object.hasOwn(extra, 'PLUMB_GUIDE')) delete env.PLUMB_GUIDE;
  if (!Object.hasOwn(extra, 'PLUMB_CHAT')) delete env.PLUMB_CHAT;
  return env;
}

function startHost(args = ['--qa'], env = {}) {
  const child = spawn(process.execPath, [HOST, ...args], {
    cwd: ROOT,
    env: cleanEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const replies = [];
  const waiters = [];
  let stderr = '';
  let stdoutError = null;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    let reply;
    try { reply = JSON.parse(line); } catch (err) {
      stdoutError = new Error(`Non-JSON stdout line: ${line.slice(0, 120)}`);
      return;
    }
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(reply);
    else replies.push(reply);
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  child.on('error', (err) => { stdoutError = stdoutError || err; });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  let closedPromise = null;

  function waitReply(timeoutMs = 90_000) {
    if (stdoutError) return Promise.reject(stdoutError);
    if (replies.length > 0) return Promise.resolve(replies.shift());
    return new Promise((resolve, reject) => {
      const entry = { resolve: null, reject: null };
      const timer = setTimeout(() => {
        const index = waiters.indexOf(entry);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`Helper reply timed out. stderr: ${stderr}`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      entry.resolve = (value) => { clearTimeout(timer); resolve(value); };
      entry.reject = (err) => { clearTimeout(timer); reject(err); };
      waiters.push(entry);
    });
  }

  function request(req, timeoutMs = 90_000) {
    const pending = waitReply(timeoutMs);
    try {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    } catch (err) {
      return Promise.reject(err);
    }
    return pending;
  }

  function writeRaw(buffer) {
    return new Promise((resolve, reject) => {
      try {
        child.stdin.write(buffer, (err) => (err ? reject(err) : resolve()));
      } catch (err) {
        reject(err);
      }
    });
  }

  function close() {
    if (!closedPromise) {
      closedPromise = (async () => {
        try { child.stdin.end(); } catch { /* ignore */ }
        const result = await exited;
        rl.close();
        return { ...result, stderr, stdoutError };
      })();
    }
    return closedPromise;
  }

  return { child, request, readReply: waitReply, writeRaw, close, getStderr: () => stderr };
}

function assertNoNulls(reply) {
  const scan = (value, where) => {
    if (value === null) throw new Error(`Reply contains null at ${where}`);
    if (Array.isArray(value)) value.forEach((item, index) => scan(item, `${where}[${index}]`));
    else if (value && typeof value === 'object') {
      for (const [key, nested] of Object.entries(value)) scan(nested, `${where}.${key}`);
    }
  };
  scan(reply, 'reply');
}

async function req(client, request) {
  const reply = await client.request(request);
  assertNoNulls(reply);
  return reply;
}

test('startup seeds the real sample, lists it, exposes info and survives protocol errors', async () => {
  const client = startHost();
  try {
    const info = await req(client, { op: 'info' });
    expect(info.status).toBe('no-guide');
    expect(info.path.endsWith('/plumb.sqlite')).toBe(true);
    expect(info.path.startsWith(os.tmpdir())).toBe(true);

    const start = await req(client, { op: 'startup' });
    expect(start.project.name).toBe('Juniper House');
    expect(start.project.sheets.length).toBe(3);
    expect(start.project.marks.length).toBe(14);
    expect(start.rev).toBe(1);
    expect(typeof start.id).toBe('string');

    const again = await req(client, { op: 'startup' });
    expect(again.id).toBe(start.id);
    expect(again.rev).toBe(1);

    const list = await req(client, { op: 'list' });
    expect(list.items).toEqual([{ id: start.id, name: 'Juniper House', rev: 1, archived: false }]);
    const archived = await req(client, { op: 'archive', id: start.id, rev: start.rev });
    expect(archived.status).toBe('archived');
    const row = (await req(client, { op: 'list' })).items[0];
    expect(row.archived).toBe(true);
    expect(row.rev).toBe(archived.rev);
    const restored = await req(client, { op: 'unarchive', id: row.id, rev: row.rev });
    expect(restored.status).toBe('active');
    expect((await req(client, { op: 'list' })).items[0].archived).toBe(false);

    const unknown = await req(client, { op: 'not-a-real-op' });
    expect(typeof unknown.error).toBe('string');

    await client.writeRaw(Buffer.from('{bad json\n', 'utf8'));
    const bad = await req(client, { op: 'list' });
    expect(bad.error).toBe('Invalid JSON request');
    const recovered = await req(client, { op: 'list' });
    expect(recovered.items[0].id).toBe(start.id);

    const profileDir = path.dirname(info.path);
    const closeResult = await client.close();
    expect(closeResult.code).toBe(0);
    expect(closeResult.stderr).toBe('');
    expect(fs.existsSync(profileDir)).toBe(false);
  } finally {
    await client.close().catch(() => {});
  }
});

test('save, undo, redo, history, revision, restore-revision, new and open roundtrip', async () => {
  const client = startHost();
  try {
    const start = await req(client, { op: 'startup' });
    const id = start.id;
    const renamed = { ...start.project, name: 'Renamed Job' };
    const saved = await req(client, { op: 'save', id, rev: start.rev, project: renamed });
    expect(saved.rev).toBe(2);
    expect(saved.project.name).toBe('Renamed Job');

    const stale = await req(client, { op: 'save', id, rev: 1, project: { ...renamed, name: 'Stale' } });
    expect(stale.error).toContain('Stale revision');

    const undo = await req(client, { op: 'undo', id, rev: saved.rev });
    expect(undo.rev).toBe(3);
    expect(undo.project.name).toBe('Juniper House');

    const redo = await req(client, { op: 'redo', id, rev: undo.rev });
    expect(redo.rev).toBe(4);
    expect(redo.project.name).toBe('Renamed Job');

    const history = await req(client, { op: 'history', id });
    expect(history.items.length).toBeGreaterThanOrEqual(4);
    expect(history.items.some((item) => item.id === '2' && item.name.includes('Renamed Job'))).toBe(true);

    const old = await req(client, { op: 'revision', id, argument: '1' });
    expect(old.rev).toBe(1);
    expect(old.project.name).toBe('Juniper House');

    const restored = await req(client, { op: 'restore-revision', id, rev: redo.rev, argument: '1' });
    expect(restored.rev).toBe(5);
    expect(restored.project.name).toBe('Juniper House');

    const fresh = await req(client, { op: 'new', project: { name: 'Fresh Job', unit: 'm' } });
    expect(fresh.rev).toBe(1);
    expect(fresh.project.name).toBe('Fresh Job');
    expect(fresh.id).not.toBe(id);

    const emptyUndo = await req(client, { op: 'undo', id: fresh.id, rev: fresh.rev });
    expect(emptyUndo.error).toBe('Nothing to undo');

    const opened = await req(client, { op: 'open', id });
    expect(opened.rev).toBe(5);
    expect(opened.project.name).toBe('Juniper House');

    const badProject = await req(client, { op: 'save', id, rev: opened.rev, project: { name: 'Broken', sheets: 'nope' } });
    expect(typeof badProject.error).toBe('string');
    const unchanged = await req(client, { op: 'open', id });
    expect(unchanged.rev).toBe(5);
  } finally {
    await client.close();
  }
});

test('grants can be issued, listed and revoked without exposing secrets in errors', async () => {
  const client = startHost();
  try {
    const start = await req(client, { op: 'startup' });
    const issued = await req(client, { op: 'issue-grant', id: start.id, fields: { write: 'yes' } });
    expect(issued.status).toBe('issued');
    expect(issued.token).toMatch(/^plumb_[A-Za-z0-9_-]{43}$/);
    expect(typeof issued.expires).toBe('number');
    expect(issued.items.length).toBe(1);
    const grantId = issued.items[0].id;

    const list = await req(client, { op: 'grants', id: start.id });
    expect(list.items.some((item) => item.id === grantId && item.name.includes('Editor'))).toBe(true);

    // The pending token is only present in the explicit issue reply.
    for (const other of [
      await req(client, { op: 'list' }),
      await req(client, { op: 'startup' }),
      await req(client, { op: 'history', id: start.id }),
      await req(client, { op: 'chat', id: start.id, rev: start.rev, argument: 'init', chat: {} }),
    ]) {
      expect(JSON.stringify(other)).not.toContain(issued.token);
    }

    const rejected = await req(client, { op: 'issue-grant', id: start.id, fields: { ttlMinutes: '0' } });
    expect(rejected.error).toContain('Invalid grant TTL');
    expect(JSON.stringify(rejected)).not.toContain('plumb_');

    const revoked = await req(client, { op: 'revoke-grant', id: start.id, argument: grantId });
    expect(revoked.status).toBe('revoked');
    const after = await req(client, { op: 'grants', id: start.id });
    expect(after.items.length).toBe(0);
  } finally {
    await client.close();
  }
});

test('CSV export writes argument contents and computes the real estimate CSV', async () => {
  const dir = makeScratch();
  const client = startHost();
  try {
    const start = await req(client, { op: 'startup' });
    const literal = trackFile(path.join(dir, 'literal.csv'));
    const literalText = 'column,value\n"quoted",1\n';
    const fromArgument = await req(client, {
      op: 'export-csv', id: start.id, argument: literalText, fields: { path: literal },
    });
    expect(fromArgument.path).toBe(literal);
    expect(fs.readFileSync(literal, 'utf8')).toBe(literalText);

    const computed = trackFile(path.join(dir, 'estimate.csv'));
    const fromProject = await req(client, {
      op: 'export-csv', id: start.id, rev:start.rev, project:{}, sheet: 0, bid: 0, fields: { path: computed },
    });
    expect(fromProject.path).toBe(computed);
    const csv = fs.readFileSync(computed, 'utf8');
    expect(csv).toContain('condition,code,name');
    expect(csv).toContain('White oak');
    expect(csv).toContain('$18,670.59');
  } finally {
    await client.close();
  }
});

test('bundle backup, restore, duplicate and rendering of restored assets', async () => {
  const dir = makeScratch();
  const client = startHost();
  try {
    const start = await req(client, { op: 'startup' });
    const bundlePath = trackFile(path.join(dir, 'job.plumb'));
    const backup = await req(client, { op: 'backup', id: start.id, fields: { path: bundlePath } });
    expect(backup.path).toBe(bundlePath);
    const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    expect(bundle.format).toBe('plumb/1');
    expect(bundle.project.marks.length).toBe(14);
    expect(Object.keys(bundle.assets).sort()).toEqual(['sample-elevation', 'sample-floor-plan', 'sample-site-plan']);

    const restored = await req(client, { op: 'restore', fields: { path: bundlePath } });
    expect(restored.rev).toBe(1);
    expect(restored.project.name).toBe('Juniper House');
    expect(restored.project.marks.length).toBe(14);
    expect(restored.id).not.toBe(start.id);
    for (const sheet of restored.project.sheets) {
      expect(sheet.asset).not.toBe('sample-floor-plan');
      expect(sheet.asset).not.toBe('sample-site-plan');
      expect(sheet.asset).not.toBe('sample-elevation');
    }
    const restoredRender = await req(client, { op: 'render', id: restored.id, sheet: 1, project: restored.project });
    expect(fs.existsSync(restoredRender.path)).toBe(true);
    expect(fs.readFileSync(restoredRender.path).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const duplicate = await req(client, { op: 'duplicate-project', id: start.id });
    expect(duplicate.id).not.toBe(start.id);
    expect(duplicate.project.name).toBe('Juniper House · Copy');
    expect(duplicate.project.marks.length).toBe(14);
    const dupRender = await req(client, { op: 'render', id: duplicate.id, sheet: 1, project: duplicate.project });
    expect(fs.statSync(dupRender.path).size).toBeGreaterThan(1000);

    const notBundle = trackFile(path.join(dir, 'bad.plumb'));
    fs.writeFileSync(notBundle, '{"format":"nope"}', { mode: 0o600 });
    const rejected = await req(client, { op: 'restore', fields: { path: notBundle } });
    expect(rejected.error).toBe('Not a Plumb document.');
  } finally {
    await client.close();
  }
});

test('render and export-png/export-pdf use raster.mjs and private temp files', async () => {
  const dir = makeScratch();
  const client = startHost();
  try {
    const start = await req(client, { op: 'startup' });
    const rendered = await req(client, { op: 'render', id: start.id, sheet: 1, project: start.project, overlay: '', argument: 'base' });
    expect(fs.existsSync(rendered.path)).toBe(true);
    const pngBytes = fs.readFileSync(rendered.path);
    expect(pngBytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(fs.statSync(rendered.path).mode & 0o777).toBe(0o600);
    const renderDir = path.dirname(rendered.path);
    expect(fs.statSync(renderDir).mode & 0o777).toBe(0o700);
    expect(renderDir.startsWith(os.tmpdir())).toBe(true);

    const defaultMode = await req(client, { op: 'render', id: start.id, sheet: 2, project: start.project });
    expect(fs.existsSync(defaultMode.path)).toBe(true);
    // The previous render file is recycled when the next request arrives.
    expect(fs.existsSync(rendered.path)).toBe(false);

    const badMode = await req(client, { op: 'render', id: start.id, sheet: 1, project: start.project, argument: 'bogus' });
    expect(badMode.error).toBe('Invalid render mode');

    const overlayProject = {
      ...start.project,
      sheets: start.project.sheets.map((sheet) => sheet.id === 1 ? { ...sheet, overlay: 2 } : sheet),
    };
    const both = await req(client, { op: 'render', id: start.id, sheet: 1, project: overlayProject, overlay: '', argument: 'both' });
    expect(fs.statSync(both.path).size).toBeGreaterThan(1000);

    const unsafeOverlay = await req(client, { op: 'render', id: start.id, sheet: 1, project: start.project, overlay: '<script>alert(1)</script>', argument: 'base' });
    expect(typeof unsafeOverlay.error).toBe('string');

    const outPng = trackFile(path.join(dir, 'sheet.png'));
    const exportedPng = await req(client, { op: 'export-png', id: start.id, sheet: 1, project: start.project, fields: { path: outPng } });
    expect(exportedPng.path).toBe(outPng);
    expect(fs.readFileSync(outPng).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const outPdf = trackFile(path.join(dir, 'sheet.pdf'));
    const exportedPdf = await req(client, { op: 'export-pdf', id: start.id, sheet: 1, project: start.project, fields: { path: outPdf } });
    expect(exportedPdf.path).toBe(outPdf);
    const pdf = fs.readFileSync(outPdf);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(10000);
  } finally {
    await client.close();
  }
});

test('import decodes the fixture PDF via raster.mjs, adds sheets atomically and replace works', async () => {
  const client = startHost();
  try {
    const start = await req(client, { op: 'startup' });
    const imported = await req(client, { op: 'import', id: start.id, rev: start.rev, argument: FIXTURE_PDF });
    expect(imported.rev).toBe(2);
    expect(imported.project.sheets.length).toBe(6);
    expect(imported.project.marks.length).toBe(14);
    const newSheet = imported.project.sheets[3];
    expect(newSheet.width).toBeGreaterThan(0);
    expect(newSheet.ppi).toBeGreaterThan(0);
    expect(newSheet.asset).toMatch(/^[0-9a-f-]{36}$/);
    const rendered = await req(client, { op: 'render', id: start.id, sheet: newSheet.id, project: imported.project });
    expect(fs.statSync(rendered.path).size).toBeGreaterThan(1000);

    const failedImport = await req(client, {
      op: 'import', id: start.id, rev: imported.rev,
      fields: { paths: JSON.stringify([FIXTURE_PDF, path.join(path.dirname(FIXTURE_PDF), 'missing.pdf')]) },
    });
    expect(typeof failedImport.error).toBe('string');
    const unchanged = await req(client, { op: 'open', id: start.id });
    expect(unchanged.rev).toBe(2);
    expect(unchanged.project.sheets.length).toBe(6);

    const failedReplace = await req(client, { op: 'replace', id: start.id, rev: unchanged.rev, sheet: newSheet.id, argument: FIXTURE_PDF });
    expect(failedReplace.error).toContain('exactly one replacement page');
    const stillUnchanged = await req(client, { op: 'open', id: start.id });
    expect(stillUnchanged.rev).toBe(2);

    const replaced = await req(client, {
      op: 'replace', id: start.id, rev: stillUnchanged.rev, sheet: newSheet.id, argument: SAMPLE_PNG,
    });
    expect(replaced.rev).toBe(3);
    expect(replaced.project.sheets.length).toBe(6);
    const changed = replaced.project.sheets.find((sheet) => sheet.id === newSheet.id);
    expect(changed.asset).not.toBe(newSheet.asset);
    expect(changed.verified).toBe(false);
    const replacedRender = await req(client, { op: 'render', id: start.id, sheet: newSheet.id, project: replaced.project });
    expect(fs.statSync(replacedRender.path).size).toBeGreaterThan(1000);

    const missingQa = await req(client, { op: 'import', id: start.id, rev: replaced.rev });
    expect(missingQa.error).toContain('QA import requires');
  } finally {
    await client.close();
  }
});

test('only the requested PDF pages are persisted, once and in source order', async () => {
  const client = startHost();
  try {
    const start = await req(client,{op:'startup'});
    const batch = {op:'import', id:start.id, rev:start.rev, argument:FIXTURE_PDF};
    const invalid = await req(client,{...batch,fields:{range:'1,4'}});
    expect(invalid.error).toBeTruthy();
    expect((await req(client,{op:'open',id:start.id})).rev).toBe(start.rev);
    const selected = await req(client,{...batch,fields:{range:'3, 1, 3'}});
    expect(selected.rev).toBe(start.rev+1);
    expect(selected.project.sheets).toHaveLength(5);
    expect(selected.project.sheets[3].name).toMatch(/1$/);
    expect(selected.project.sheets[4].name).toMatch(/3$/);
    const undo = await req(client,{op:'undo',id:start.id,rev:selected.rev});
    expect(undo.project.sheets).toHaveLength(3);
  } finally { await client.close(); }
});

test('estimate files use the stored revision and requested scope, not caller-supplied prices', async () => {
  const client = startHost();
  try {
    const {id,rev} = await req(client,{op:'startup'});
    const root=makeScratch();
    const xml=trackFile(path.join(root,'bid.xml'));
    const pdf=trackFile(path.join(root,'bid.pdf'));
    const data={id,rev,project:{name:'Untrusted draft',tax:91},sheet:0,bid:0};
    const stale=await req(client,{...data,op:'workbook',rev:rev+1,fields:{path:xml}});
    expect(stale.error).toMatch(/revision/);
    expect(fs.existsSync(xml)).toBe(false);
    const bad=await req(client,{...data,op:'estimate-pdf',bid:999,fields:{path:pdf}});
    expect(bad.error).toMatch(/existing sheet and bid/);
    expect(fs.existsSync(pdf)).toBe(false);
    for (const op of ['workbook','csv','estimate-pdf']) {
      const missing=await req(client,{...data,op,fields:{path:xml,area:'Dinign'}});
      expect(missing.error).toMatch(/No measured items/);
      expect(fs.existsSync(xml)).toBe(false);
    }
    const book=await req(client,{...data,op:'workbook',sheet:1,fields:{path:xml,area:'Dining'}});
    expect(book.path).toBe(xml);
    const contents=fs.readFileSync(xml,'utf8');
    expect(contents).toContain('Juniper House');
    expect(contents).toContain('A101');
    expect(contents).toContain('Dining');
    expect(contents).toContain('>1587.44</Data>');
    expect(contents).not.toContain('Porcelain tile');
    expect(contents).not.toContain('Interior doors');
    expect(contents).toContain('ss:Formula=');
    expect(contents).not.toContain('Untrusted draft');
    const report=await req(client,{...data,op:'estimate-pdf',fields:{path:pdf}});
    expect(report.path).toBe(pdf);
    expect(fs.readFileSync(pdf).subarray(0,5).toString()).toBe('%PDF-');
    expect((await req(client,{op:'open',id})).rev).toBe(rev);
  } finally { await client.close(); }
});

test('chat requests are routed to desktop/chat-host.mjs', async () => {
  const client = startHost();
  try {
    const start = await req(client, { op: 'startup' });
    const initialized = await req(client, { op: 'chat', id: start.id, rev: start.rev, argument: 'init', chat: {}, fields: {} });
    expect(typeof initialized.chat).toBe('object');
    expect(Array.isArray(initialized.chat.profiles)).toBe(true);
    expect(Array.isArray(initialized.chat.threads)).toBe(true);
    const bad = await req(client, { op: 'chat', id: start.id, rev: start.rev, argument: 'unknown-verb', chat: {} });
    expect(bad.error).toContain('Unknown chat action');
  } finally {
    await client.close();
  }
});

test('find, symbols and suggest-sheet are forwarded to desktop/search.mjs', async () => {
  const client = startHost();
  try {
    const start = await req(client, { op: 'startup' });
    const found = await req(client, { op: 'find', id: start.id, rev: start.rev, sheet: 0, argument: 'Kitchen' });
    expect(Array.isArray(found.hits)).toBe(true);
    expect(typeof found.status).toBe('string');

    const symbols = await req(client, {
      op: 'symbols', id: start.id, rev: start.rev, sheet: 1,
      action: { op: 'find-symbols', points: [{ x: 10, y: 10 }, { x: 40, y: 40 }] },
    });
    expect(Array.isArray(symbols.hits)).toBe(true);
    expect(typeof symbols.status).toBe('string');

    const suggested = await req(client, { op: 'suggest-sheet', id: start.id, rev: start.rev, sheet: 1 });
    expect(suggested.error).toContain('No searchable text');

    const stale = await req(client, { op: 'find', id: start.id, rev: 99, sheet: 0, argument: 'Kitchen' });
    expect(stale.error).toContain('Stale revision');
  } finally {
    await client.close();
  }
});

test('action applies and persists plan mutations with undo, and rate-template stays read-only', async () => {
  const client = startHost();
  try {
    const start = await req(client, { op: 'startup' });
    const updated = await req(client, {
      op: 'action', id: start.id, rev: start.rev,
      action: { op: 'project', fields: { name: 'Action Rename' } },
    });
    expect(updated.rev).toBe(2);
    expect(updated.project.name).toBe('Action Rename');
    const undo = await req(client, { op: 'undo', id: start.id, rev: updated.rev });
    expect(undo.project.name).toBe('Juniper House');

    const preview = await req(client, {
      op: 'action', id: start.id, rev: undo.rev,
      action: { op: 'read' }, fields: { persist: 'no' },
    });
    expect(preview.rev).toBe(3);
    expect(preview.project.name).toBe('Juniper House');

    const template = await req(client, { op: 'rate-template', id: start.id });
    expect(template.project.conditions.length).toBe(5);
    expect(template.project.marks.length).toBe(0);
  } finally {
    await client.close();
  }
});

test('PLUMB_GUIDE is exposed and assist runs a confirmed fixed helper', async () => {
  if (process.platform === 'win32') return;
  const dir = makeScratch();
  const helper = trackFile(path.join(dir, 'guide-helper'));
  writeTracked(helper, `#!/usr/bin/env bun\nconst req = JSON.parse(await Bun.stdin.text());\nconst reply = req.task === 'classify' ? { ok: true, kind: 'line', review: '', error: '' } : { ok: true, kind: '', review: 'Quoted scope review.', error: '' };\nprocess.stdout.write(JSON.stringify(reply));\n`, { mode: 0o755 });
  try { fs.chmodSync(helper, 0o755); } catch { /* best effort */ }
  const client = startHost(['--qa'], { PLUMB_GUIDE: helper });
  try {
    const info = await req(client, { op: 'info' });
    expect(info.status).toBe('guide');
    const start = await req(client, { op: 'startup' });
    const classified = await req(client, { op: 'assist', id: start.id, fields: { task: 'classify' }, argument: 'Handrail along the west stairs' });
    expect(classified.guide).toEqual({ ok: true, kind: 'line', review: '', error: '' });
    const reviewed = await req(client, { op: 'assist', id: start.id, fields: { task: 'review' }, argument: 'Review this scope.' });
    expect(reviewed.guide).toEqual({ ok: true, kind: '', review: 'Quoted scope review.', error: '' });
    const rejected = await req(client, { op: 'assist', id: start.id, fields: { task: 'classify' }, argument: '   ' });
    expect(rejected.guide.error).toBe('text_required');
  } finally {
    await client.close();
  }
});

test('confirm and dialog invocations use fixed OS scripts without user-controlled code', async () => {
  const sentinel = 'SENTINEL;"; $(touch /tmp/plumb-should-not-run)';
  const mac = dialogInvocations('darwin', 'confirm', { message: sentinel, detail: 'DETAIL', label: 'OK' });
  expect(mac[0].command).toBe('/usr/bin/osascript');
  expect(mac[0].args[0]).toBe('-e');
  expect(mac[0].args[1]).toBe(FIXED_DIALOG_SCRIPTS.darwin.confirm);
  expect(mac[0].args[1].match(/default button 1 cancel button 1/g)).toHaveLength(2);
  expect(mac[0].args[1]).not.toContain(sentinel);
  expect(mac[0].args).toContain(sentinel);

  const win = dialogInvocations('win32', 'confirm', { message: sentinel, detail: 'DETAIL', label: 'OK' });
  const workbook = dialogInvocations('win32', 'saveFile', { defaultName: 'My bid.xml' });
  expect(workbook[0].env.PLUMB_DLG_FILTER).toContain('*.xml');
  const linuxCsv = dialogInvocations('linux', 'saveFile', {defaultName: 'Bid.csv'});
  expect(linuxCsv[1].args.at(-1)).toContain('*.csv');
  expect(win[0].args).toContain(FIXED_DIALOG_SCRIPTS.win32.confirm);
  expect(FIXED_DIALOG_SCRIPTS.win32.confirm).toContain('Button2');
  expect(!win[0].args.some((arg) => String(arg).includes(sentinel))).toBe(true);
  expect(win[0].env.PLUMB_DLG_TEXT).toBe(sentinel);

  const linux = dialogInvocations('linux', 'confirm', { message: sentinel, detail: 'DETAIL', label: 'OK' });
  expect(linux.some((inv) => inv.command === 'zenity')).toBe(true);
  expect(linux[0].args).toContain('--default-cancel');
  expect(linux[1].args.slice(2,5)).toEqual(['--default', 'cancel', '--menu']);
  expect(linux.every((inv) => inv.command === 'zenity' || inv.command === 'kdialog')).toBe(true);
  expect(linux.some((inv) => inv.args.some((arg) => String(arg).includes(sentinel)))).toBe(true);

  const qaDialogs = createDialogs({ qa: true });
  expect(await qaDialogs.confirm({ message: 'x' })).toBe(true);
  let failed = false;
  try { await qaDialogs.openFiles({}); } catch { failed = true; }
  expect(failed).toBe(true);

  const client = startHost();
  try {
    const confirmed = await req(client, { op: 'confirm', argument: 'Proceed?' });
    expect(confirmed.status).toBe('ok');
  } finally {
    await client.close();
  }
});

test('requests over the 64 MiB line cap return an error and the helper recovers', async () => {
  const client = startHost();
  try {
    await req(client, { op: 'info' });
    const oversized = Buffer.concat([Buffer.alloc(MAX_REQUEST + 64, 0x61), Buffer.from('\n')]);
    await client.writeRaw(oversized);
    const reply = await client.readReply(30_000);
    assertNoNulls(reply);
    expect(reply.error).toContain('64 MiB');
    const info = await req(client, { op: 'info' });
    expect(typeof info.path).toBe('string');
  } finally {
    await client.close();
  }
});

test('shutdown replies, removes tracked temp files and exits cleanly', async () => {
  const client = startHost();
  try {
    const info = await req(client, { op: 'info' });
    const profileDir = path.dirname(info.path);
    const start = await req(client, { op: 'startup' });
    const rendered = await req(client, { op: 'render', id: start.id, sheet: 1, project: start.project });
    const renderDir = path.dirname(rendered.path);
    expect(fs.existsSync(rendered.path)).toBe(true);
    const shutdown = await req(client, { op: 'shutdown' });
    expect(shutdown).toEqual({ status: 'ok' });
    const result = await client.close();
    expect(result.code).toBe(0);
    expect(fs.existsSync(rendered.path)).toBe(false);
    expect(fs.existsSync(renderDir)).toBe(false);
    expect(fs.existsSync(profileDir)).toBe(false);
  } finally {
    await client.close().catch(() => {});
  }
});

if (process.platform === 'linux') {
  test('persistent mode uses the previous app XDG user data profile and reopens projects', async () => {
    const dir = makeScratch();
    const plumbDir = path.join(dir, 'Plumb');
    const dbFiles = ['plumb.sqlite', 'plumb.sqlite-wal', 'plumb.sqlite-shm'].map((name) => trackFile(path.join(plumbDir, name)));
    trackDir(plumbDir);
    const env = { XDG_CONFIG_HOME: dir, HOME: dir };
    const first = startHost([], env);
    let id;
    try {
      const info = await req(first, { op: 'info' });
      expect(info.path).toBe(dbFiles[0]);
      const start = await req(first, { op: 'startup' });
      id = start.id;
      expect(start.project.name).toBe('Juniper House');
      const saved = await req(first, { op: 'save', id, rev: start.rev, project: { ...start.project, name: 'Persistent Job' } });
      expect(saved.rev).toBe(2);
    } finally {
      await first.close();
    }
    const second = startHost([], env);
    try {
      const reopened = await req(second, { op: 'startup' });
      expect(reopened.id).toBe(id);
      expect(reopened.rev).toBe(2);
      expect(reopened.project.name).toBe('Persistent Job');
    } finally {
      await second.close();
    }
  });
}
