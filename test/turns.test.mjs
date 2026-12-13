import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as nextTurn } from 'node:timers/promises';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-turns-'));
delete process.env.PI_CODEX_MEMORY_WAIT_ON_SHUTDOWN;
process.env.PI_CODEX_MEMORY_HOME = home;
process.env.PI_CODEX_MEMORY_SESSIONS = path.join(home, 'sessions');
test.after(() => fs.rmSync(home, {recursive: true, force: true}));
const { installMemories } = await import('../index.ts');
const { saveConfig } = await import('../src/config.ts');

async function session(t, check, persistent = true) {
  saveConfig({version: 'v2', enabled: true});
  const hooks = {}, notices = [];
  let command;
  installMemories({
    on(name, fn) { hooks[name] = fn; },
    registerCommand(name, spec) { command = spec.handler; },
  }, check);
  const ctx = {
    model: {id: 'manual'}, hasUI: true, ui: {notify: message => notices.push(message), confirm: async () => true},
    sessionManager: {getSessionId: () => 'current', getSessionFile: () => persistent ? path.join(home, 'current.jsonl') : undefined},
  };
  const start = () => hooks.session_start({}, ctx);
  const shutdown = () => hooks.session_shutdown({}, ctx);
  t.after(shutdown);
  await start();
  return {notices, start, shutdown, command: arg => command(arg, ctx),
    prepare: () => hooks.before_agent_start({systemPrompt: '', prompt: 'hello', messageType: 'user'}, ctx),
    turn: (message = {role: 'user', content: 'hello'}, id = 'chat') =>
      hooks.message_start({message}, {...ctx, model: {id}})};
}

test('only user input schedules checks; a denied turn retries without repeated notices', async t => {
  let checks = 0;
  const {prepare, turn, notices, command} = await session(t, async () => { checks++; return 'low quota'; });
  await prepare();
  await turn({role: 'custom', content: 'notification'});
  await turn({role: 'assistant', content: [{type: 'text', text: 'answer'}]});
  await turn({role: 'user', content: '  '});
  await nextTurn();
  assert.equal(checks, 0);
  await turn();
  assert.equal(checks, 0, 'admission is deferred');
  await nextTurn();
  // A queued follow-up is delivered without preparing another agent run.
  await turn({role: 'user', content: [{type: 'text', text: 'follow-up'}]});
  await nextTurn();
  await turn({role: 'user', content: [{type: 'image'}]});
  await nextTurn();
  assert.equal(checks, 3);
  assert.equal(notices.filter(m => m.includes('low quota')).length, 1);
  await command('run');
  assert.equal(notices.filter(m => m.includes('low quota')).length, 2);
  saveConfig({enabled: false}); // Another session turned memories off.
  await turn();
  await nextTurn();
  assert.equal(checks, 4);
});

test('an ephemeral session never schedules generation', async t => {
  let checks = 0;
  const {turn} = await session(t, async () => { checks++; return 'skipped'; }, false);
  await turn();
  await nextTurn();
  assert.equal(checks, 0);
});

test('turns overlapping a manual run schedule one fresh check with the latest model', async t => {
  const seen = [];
  const gate = Promise.withResolvers();
  const {turn, command} = await session(t, async llm => {
    seen.push(llm.sessionModel?.id);
    if (seen.length === 1) await gate.promise;
    return 'skipped';
  });
  await turn();
  const run = command('run');
  try {
    await nextTurn();
    await turn(undefined, 'second');
    await turn(undefined, 'third');
    await nextTurn();
    assert.deepEqual(seen, ['manual']);
  } finally { gate.resolve(); await run; }
  await nextTurn();
  await nextTurn();
  assert.deepEqual(seen, ['manual', 'third']);
});

for (const stop of ['off', 'reset', 'replacement', 'shutdown']) {
  test(`${stop} cancels both active and queued checks`, async t => {
    let checks = 0, cancelled = false;
    const s = await session(t, async (_llm, _config, signal) => {
      if (++checks === 1) await new Promise(resolve => signal.addEventListener('abort', () => { cancelled = true; resolve(); }));
      return 'skipped';
    });
    await s.turn();
    await nextTurn();
    await s.turn();
    if (stop === 'replacement') await s.start();
    else if (stop === 'shutdown') await s.shutdown();
    else await s.command(stop);
    if (stop === 'off') await s.command('on');
    await nextTurn();
    assert.equal(cancelled, true);
    assert.equal(checks, 1);
  });
}
