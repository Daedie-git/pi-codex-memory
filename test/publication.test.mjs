import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';
import { DEFAULTS } from '../src/config.ts';
import { MemoryStore } from '../src/store.ts';
import { run } from '../src/phase2.ts';
import { buildDeveloperInstructions } from '../src/read-path.ts';
import { memoryWorkspaceDiff, prepareMemoryWorkspace } from '../src/workspace.ts';
import { listMemories, searchMemories } from '../src/memory-backend.ts';

const cfg = { ...DEFAULTS, version: 'v2' };
const header = "v1\n## User Profile\n## User preferences\n## General Tips\n## What's in Memory\n";
const good = header + 'Last approved summary\n';
const replacement = header + 'New approved summary\n';
const oversized = header + 'PRIVATE DRAFT\n' + 'x'.repeat(5300) + 'preview only' + 'y'.repeat(6000);
const write = content => ({ name: 'write', arguments: { path: 'memory_summary.md', content } });

function fixture(t, previous = good) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-publication-'));
  const root = path.join(dir, 'memories_v2'), db = path.join(dir, 'state.sqlite');
  const store = new MemoryStore(db);
  t.after(() => { store.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  fs.mkdirSync(root);
  const file = path.join(root, 'memory_summary.md');
  if (previous !== null) fs.writeFileSync(file, previous);
  const recall = () => buildDeveloperInstructions(root, 'v2');
  async function consolidate(steps, options = {}) {
    let calls = 0;
    const llm = {sessionModel: {id: 'fixture', provider: 'fake'}, registry: {async complete() {
      const step = steps[calls++];
      if (step instanceof Error) throw step;
      if (!step) return {role:'assistant', content:[], stopReason:'stop'};
      return {role:'assistant', content:[{type:'toolCall', id:'step'+calls, ...step}], stopReason:'toolUse'};
    }}};
    const result = await run(store, cfg, llm, root, 'worker', () => {}, {force:true, ...options});
    assert.deepEqual(fs.readdirSync(root).filter(n => n.startsWith('.memory-draft-')), []);
    return result;
  }
  return {root, db, file, store, recall, consolidate};
}

test('V2 recall rejects invalid raw bytes before trimming, including legacy oversized files', t => {
  const {file, recall} = fixture(t);
  const atLimit = header + 'é'.repeat(Math.floor((10000 - Buffer.byteLength(header)) / 2));
  const padded = atLimit + ' '.repeat(10000 - Buffer.byteLength(atLimit));
  for (const bad of [oversized, padded, good.padEnd(10000), ' ' + good, 'v1\nmissing headings', Buffer.concat([Buffer.from(good), Buffer.of(0xff)])]) {
    fs.writeFileSync(file, bad);
    assert.equal(recall(), undefined);
  }
  fs.writeFileSync(file, good.padEnd(9999, 't'));
  assert.match(recall(), /Last approved summary/);
});

for (const previous of [null, good]) {
  test(`invalid final draft never reaches recall (${previous ? 'update' : 'first run'})`, async t => {
    const {root, file, store, recall, consolidate} = fixture(t, previous);
    const before = recall(), snapshots = [];
    const result = await consolidate([write(oversized)], {onProgress: () => snapshots.push(recall())});
    assert.match(result, /^failed_invalid_artifacts:/);
    assert.equal(store.phase2Status().status, 'error');
    assert.deepEqual(snapshots, [before]);
    assert.equal(recall(), before);
    assert.equal(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null, previous);
    assert.deepEqual(memoryWorkspaceDiff(root).changes, []);
  });
}

test('V2 worker can repair a draft privately; only the final summary is published and baselined', async t => {
  const {root, file, recall, consolidate} = fixture(t);
  const snapshots = [];
  const result = await consolidate([write(oversized), {name:'edit', arguments:{path:'./memory_summary.md', old:oversized, new:replacement}}], {
    onProgress: () => snapshots.push({text:fs.readFileSync(file, 'utf8'), recall:recall(), files:listMemories(root,{}).entries,
      hits:searchMemories(root,{queries:['PRIVATE DRAFT','New approved summary']}).matches}),
  });
  assert.equal(result, 'succeeded');
  assert.equal(snapshots.length, 2);
  for (const s of snapshots) {
    assert.equal(s.text, good);
    assert.match(s.recall, /Last approved summary/);
    assert.ok(!s.files.some(f => f.path.includes('.memory-draft-')));
    assert.deepEqual(s.hits, []);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), replacement);
  assert.match(recall(), /New approved summary/);
  assert.deepEqual(memoryWorkspaceDiff(root).changes, []);
});

test('a concurrent note is not marked consolidated by the earlier snapshot', async t => {
  const {root, consolidate} = fixture(t);
  const notes = path.join(root, 'extensions', 'ad_hoc', 'notes');
  fs.mkdirSync(notes, {recursive:true});
  fs.writeFileSync(path.join(notes, 'first.md'), 'In the snapshot');
  const result = await consolidate([write(replacement)], {onProgress: () => {
    fs.writeFileSync(path.join(notes, 'second.md'), 'Not yet consolidated');
  }});
  assert.equal(result, 'succeeded');
  assert.deepEqual(memoryWorkspaceDiff(root).changes, [{status:'added',path:'extensions/ad_hoc/notes/second.md'}]);
});

test('a summary larger than the normal file read limit can still be replaced', async t => {
  const {file, recall, consolidate} = fixture(t, header + 'z'.repeat(8 * 1024 * 1024));
  assert.equal(recall(), undefined);
  assert.equal(await consolidate([write(replacement)]), 'succeeded');
  assert.equal(fs.readFileSync(file, 'utf8'), replacement);
});

test('concurrent user edits win even when the worker leaves its snapshot unchanged', async t => {
  const {root, file, consolidate} = fixture(t);
  const result = await consolidate([{name:'read', arguments:{path:'memory_summary.md'}}], {
    onProgress: () => fs.writeFileSync(file, replacement),
  });
  assert.match(result, /changed during consolidation/);
  assert.equal(fs.readFileSync(file, 'utf8'), replacement);
  assert.deepEqual(memoryWorkspaceDiff(root).changes, [{status:'modified', path:'memory_summary.md'}]);
});

for (const failure of ['summary rename', 'deferred commit']) {
  test(`${failure} failure restores the live summary and pending diff`, async t => {
    const {root, file, store, db, recall, consolidate} = fixture(t);
    prepareMemoryWorkspace(root);
    fs.mkdirSync(path.join(root, 'extensions'));
    fs.writeFileSync(path.join(root, 'extensions', 'pending.md'), 'new evidence');
    const before = memoryWorkspaceDiff(root).changes;
    assert.equal(before.length, 1);
    if (failure === 'deferred commit') {
      const sql = new DatabaseSync(db);
      try {
        sql.exec(`CREATE TABLE reject(id REFERENCES threads(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER reject_done AFTER UPDATE OF status ON jobs WHEN NEW.status='done'
          BEGIN INSERT INTO reject VALUES ('missing'); END;`);
      } finally { sql.close(); }
      // A full disk can cause the failed commit. Restoring the summary must
      // not allocate a new file beside it at that point.
      const writeFile = fs.writeFileSync;
      const fault = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
        if (String(target).startsWith(file + '.')) throw new Error('ENOSPC');
        return writeFile(target, ...args);
      });
      syncBuiltinESMExports();
      t.after(() => { fault.mock.restore(); syncBuiltinESMExports(); });
    } else {
      const rename = fs.renameSync;
      const fault = t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === file && path.basename(from) === 'memory_summary.md') throw new Error('simulated publish failure');
        return rename(from, to);
      });
      syncBuiltinESMExports();
      t.after(() => { fault.mock.restore(); syncBuiltinESMExports(); });
    }
    const result = await consolidate([write(replacement)]);
    assert.match(result, failure === 'summary rename' ? /simulated publish failure/ : /FOREIGN KEY/);
    assert.equal(store.phase2Status().status, 'error');
    assert.equal(fs.readFileSync(file, 'utf8'), good);
    assert.match(recall(), /Last approved summary/);
    assert.deepEqual(memoryWorkspaceDiff(root).changes, before);
  });
}

for (const failure of ['model', 'abort', 'lost ownership', 'baseline']) {
  test(`no publication after interruption: ${failure}`, async t => {
    const {root, db, file, recall, consolidate} = fixture(t);
    const ac = new AbortController();
    const sql = new DatabaseSync(db);
    t.after(() => sql.close());
    let writes = 0;
    const steps = [write(replacement)];
    if (failure === 'model') steps.push(new Error('synthetic model failure'));
    const result = await consolidate(steps, {signal:ac.signal, onProgress: () => {
      writes++;
      if (failure === 'abort') ac.abort();
      if (failure === 'lost ownership') sql.exec("UPDATE jobs SET ownership_token='other' WHERE status='running'");
      if (failure === 'baseline') fs.appendFileSync(path.join(root,'.git','config'), '\n[unexpected]\nkey = value\n');
    }});
    assert.equal(writes, 1);
    assert.match(result, /^failed_/);
    assert.equal(fs.readFileSync(file,'utf8'),good);
    assert.match(recall(), /Last approved summary/);
  });
}
