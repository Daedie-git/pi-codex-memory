import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-guard-'));
process.env.PI_CODEX_MEMORY_HOME = home;
process.env.PI_CODEX_MEMORY_SESSIONS = path.join(home, 'sessions');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const { checkCodexQuota } = await import('../src/quota.ts');
const { installMemories } = await import('../index.ts');
const { saveConfig, DEFAULTS, memoryRootFor } = await import('../src/config.ts');
const llm = {
  registry: {
    find: (provider, id) => ({provider, id}), hasConfiguredAuth: () => true,
    getApiKeyForProvider: async provider => provider,
  },
  sessionModel: {provider: 'openai-codex', id: 'fixture'},
};

test('quota admission requires all selected accounts, deduplicates equal providers, and includes the 25% boundary', async () => {
  const calls = [];
  const check = (windows, config = {}) => checkCodexQuota(llm, {...DEFAULTS, ...config}, new AbortController().signal, async id => {
    calls.push(id);
    return windows;
  });
  assert.equal(await check([{usedPercent: 70}, {usedPercent: 75}]), undefined);
  assert.deepEqual(calls, ['openai-codex']);
  calls.length = 0;
  assert.equal(await check([{usedPercent: 10}], {consolidation_model: 'openai-codex-2/fixture'}), undefined);
  assert.deepEqual(calls, ['openai-codex', 'openai-codex-2']);
  assert.match(await check([{usedPercent: 30}, {usedPercent: 75.01}]), /25%/);
  assert.match(await check([]), /unavailable/);
  assert.match(await check([{usedPercent: 0, resetsAt: 1}]), /unavailable/);
  assert.match(await check([], {extract_model: 'codex-auto/fixture'}), /physical/);
});

test('startup, run and force cannot bypass quota; stored V2 recall stays on and errors stay private', async () => {
  saveConfig({version: 'v2', dual_write: true});
  const root = memoryRootFor('v2');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'memory_summary.md'), 'v1\nFixture: violet');
  const events = {}, notices = [], commands = {}, status = new Map();
  let checks = 0;
  installMemories({ on(n,h) {events[n]=h;}, registerCommand(n,c) {commands[n]=c;} }, async () => {
    checks++;
    throw new Error('private upstream detail');
  });
  const ctx = {hasUI:true, ui:{notify: msg => notices.push(msg), setStatus:(k,v) => status.set(k,v)}, model: llm.sessionModel,
    sessionManager:{getSessionFile: () => path.join(home, 'current.jsonl'), getSessionId: () => 'current'}, modelRegistry: llm.registry};
  try {
    await events.session_start({},ctx);
    assert.equal(status.get('codex-memory'), 'on');
    const result = await events.before_agent_start({systemPrompt:'system'},ctx);
    assert.match(result.systemPrompt, /Fixture: violet/);
    await new Promise(resolve => setTimeout(resolve, 20));
    for (const command of ['run','force','status']) await commands.memories.handler(command,ctx);
    assert.equal(checks,3);
    assert.match(notices.join('\n'), /version=v2  generation quota: quota unavailable/);
    assert.doesNotMatch(notices.join('\n'), /private upstream detail/);
    assert.equal(fs.existsSync(path.join(root, 'rollout_summaries')), false);
    await commands.memories.handler('use off',ctx);
    assert.equal(status.get('codex-memory'), 'off');
  } finally { await events.session_shutdown({},ctx); }
});
