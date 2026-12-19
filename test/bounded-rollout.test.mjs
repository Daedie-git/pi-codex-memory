import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { normalizeSession, readSessionHeader, renderSession } from '../src/rollout.ts';

const MiB = 1024 * 1024;
const header = JSON.stringify({ type: 'session', version: 3, id: 's', cwd: '/synthetic' });
const msg = (id, parentId, content = id) => JSON.stringify({ type: 'message', id, parentId, message: { role: 'user', content } });
const ids = file => normalizeSession(file).evidence.map(e => e.id);
function fixture(t, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bounded-rollout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

test('oversized Pi links preserve ancestry, including a non-renderable leaf', t => {
  const file = fixture(t, [header, msg('root', null), msg('dead', 'root'), msg('big', 'root', '界'.repeat(400000)),
    JSON.stringify({ type: 'custom', id: 'custom', parentId: 'big' }), msg('answer', 'custom'),
    msg('other', 'dead'), msg('leaf', 'answer', 'x'.repeat(MiB)), '']);
  const { rows, evidence } = renderSession(file);
  assert.deepEqual(rows, ['[human user]\nroot', '[human user]\nanswer']);
  assert.deepEqual(evidence.map(e => e.branchHead), ['leaf', 'leaf']);
});

test('record cap counts UTF-8 bytes, accepting exactly 1 MiB', t => {
  const fit = msg('fit', null, '界'), over = msg('over', 'fit', '界');
  const file = fixture(t, [header, fit.padEnd(MiB - 2), over.padEnd(MiB - 1), msg('end', 'over')]);
  assert.deepEqual(ids(file), ['fit', 'end']);
});

test('missing parents and unrecognizable oversized leaves never fall back to adjacent siblings', t => {
  const file = fixture(t, [header, msg('dead', null), msg('child', 'missing'), msg('leaf', 'child')]);
  assert.deepEqual(ids(file), ['child', 'leaf']);
  fs.appendFileSync(file, '\n' + JSON.stringify({ data: { type: 'message', id: 'fake', parentId: 'dead' }, padding: 'x'.repeat(MiB), id: 'unknown', parentId: null }));
  assert.throws(() => ids(file), /session history unavailable/);
});

test('a complete final line needs no newline, but a truncated append is not a new leaf', t => {
  const file = fixture(t, [header, msg('dead', null), msg('live', null)]);
  assert.deepEqual(ids(file), ['live']);
  fs.appendFileSync(file, '\n' + msg('partial', 'dead').slice(0, -3));
  assert.deepEqual(ids(file), ['live']);
  fs.appendFileSync(file, 'x'.repeat(MiB) + '"}');
  assert.deepEqual(ids(file), ['live']);
});

test('index and normalization validate only the bounded first header', t => {
  const large = header.padEnd(MiB);
  const file = fixture(t, [large, msg('ok', null)]);
  assert.equal(readSessionHeader(file, 0).id, 's');
  assert.equal(normalizeSession(file).id, 's');
  for (const bad of [large + ' ', '{}', 'not json']) {
    fs.writeFileSync(file, [bad, header, msg('wrong', null)].join('\n'));
    assert.equal(readSessionHeader(file, 0), null);
    assert.throws(() => normalizeSession(file), /header/);
  }
});

test('physical reads stay bounded on a sparse session; a cut first row is never parsed', t => {
  const file = fixture(t, [header, msg('old', null), '']);
  fs.truncateSync(file, 64 * MiB);
  const first = msg('fake', 'old') + '\n';
  const last = '\n' + msg('leaf', 'fake');
  fs.appendFileSync(file, first.padEnd(8 * MiB - last.length, 'x') + last);
  let bytes = 0;
  const read = fs.readSync;
  const mock = t.mock.method(fs, 'readSync', (...args) => {
    const n = read(...args);
    bytes += n;
    return n;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(ids(file), ['leaf']);
    assert.ok(bytes > 0 && bytes <= 8 * MiB + 1 + 8192, `read ${bytes} bytes`);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  const fd = fs.openSync(file, 'r+');
  try { fs.writeSync(fd, '\n', 64 * MiB - 1); } finally { fs.closeSync(fd); }
  assert.deepEqual(ids(file), ['fake', 'leaf']);
});

test('real SessionManager payload-first custom entries bridge to the active branch, not nested IDs', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bounded-pi-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const session = SessionManager.create(dir, dir);
  const root = session.appendMessage({ role: 'user', content: 'keep', timestamp: 1 });
  const dead = session.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'drop' }], timestamp: 2 });
  session.branch(root);
  const data = { nested: [{ id: 'fake', parentId: dead }], padding: 'x'.repeat(MiB), text: '\\"},"id":"fake"' };
  const custom = session.appendCustomEntry('fixture', data);
  const file = session.getSessionFile();
  assert.deepEqual(normalizeSession(file).evidence.map(e => [e.id, e.branchHead]), [[root, custom]]);
  const leaf = session.appendCustomMessageEntry('fixture', 'payload', false, data);
  const { evidence, rows } = renderSession(file);
  assert.deepEqual(evidence.map(e => [e.id, e.branchHead]), [[root, leaf]]);
  assert.deepEqual(rows, ['[human user]\nkeep']);
});

test('unavailable branch history throws rather than returning a successful empty transcript', t => {
  const file = fixture(t, [header]);
  assert.deepEqual(renderSession(file).rows, []);
  for (const leaf of [
    'broken JSON\n', '{}', JSON.stringify({ type: 'unknown', id: 'mystery', parentId: null }),
    msg('only', null, 'x'.repeat(MiB)),
    JSON.stringify({ type: 'custom', id: 'tail', parentId: 'missing' }),
    JSON.stringify({ type: 'custom', data: { id: 'fake', parentId: 'dead', text: 'x'.repeat(MiB) } }),
    JSON.stringify({ type: 'message', id: 'huge', parentId: 'dead', message: { role: 'toolResult', content: 'x'.repeat(8 * MiB) } }) + '\n',
  ]) {
    fs.writeFileSync(file, [header, msg('dead', null), leaf].join('\n'));
    assert.throws(() => normalizeSession(file), /session history unavailable/);
    assert.throws(() => renderSession(file), /session history unavailable/);
  }
  fs.appendFileSync(file, JSON.stringify({ type: 'message', id: 'system', parentId: 'huge', message: { role: 'system', content: 'not evidence' } }));
  assert.deepEqual(ids(file), ['system']);
  assert.throws(() => renderSession(file), /session history unavailable/);
});
