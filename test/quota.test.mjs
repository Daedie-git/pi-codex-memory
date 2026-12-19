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
const { resolveMemoryModel, requestCompletion } = await import('../src/llm.ts');
const { installMemories } = await import('../index.ts');
const { saveConfig, DEFAULTS, memoryRootFor } = await import('../src/config.ts');
const llm = {
  registry: {
    find: (provider, id) => ({provider, id, api: provider === 'codex-auto' ? 'pi-virtual' : 'openai-codex-responses'}), hasConfiguredAuth: () => true,
    getApiKeyForProvider: async provider => provider,
  },
  sessionModel: {provider: 'openai-codex', id: 'fixture', api: 'openai-codex-responses'},
};

test('quota admission requires all selected accounts, deduplicates equal providers, and includes the 25% boundary', async () => {
  const calls = [];
  const check = (windows, config = {}) => checkCodexQuota(llm, {...DEFAULTS, ...config}, new AbortController().signal, async id => {
    calls.push(id);
    return windows;
  });
  assert.equal(typeof (await check([{usedPercent: 70}, {usedPercent: 75}])).requestKey, 'function');
  assert.deepEqual(calls, ['openai-codex']);
  calls.length = 0;
  assert.equal(typeof (await check([{usedPercent: 10}], {consolidation_model: 'openai-codex-2/fixture'})).requestKey, 'function');
  assert.deepEqual(calls, ['openai-codex', 'openai-codex-2']);
  assert.match(await check([{usedPercent: 30}, {usedPercent: 75.01}]), /25%/);
  assert.match(await check([]), /unavailable/);
  assert.match(await check([{usedPercent: 0, resetsAt: 1}]), /unavailable/);
  assert.match(await check([], {extract_model: 'codex-auto/fixture'}), /unavailable/);
});

test('auto selects one eligible physical login for both stages, rechecks before every call and never routes to credits', async () => {
  const cfg = {...DEFAULTS, extract_model: 'codex-auto/extractor', consolidation_model: 'codex-auto/consolidator'};
  const calls = [], sent = [];
  const registry = {...llm.registry, complete: async (model, _, opts) => sent.push([model.provider, model.id, opts.apiKey])};
  let first = 100, second = 75;
  const run = () => checkCodexQuota({...llm, registry}, cfg, new AbortController().signal, async key => {
    calls.push(key);
    if (key === 'openai-codex' && first === 100) throw Error('private upstream error');
    return [{usedPercent: 5}, {usedPercent: key === 'openai-codex' ? first : second}];
  });
  const job = await run();
  assert.deepEqual(calls, ['openai-codex', 'openai-codex-2']);
  for (const spec of [cfg.extract_model, cfg.consolidation_model]) {
    await requestCompletion(job, resolveMemoryModel(job, spec).model, {}, {});
  }
  assert.deepEqual(sent, ['extractor', 'consolidator'].map(id => ['openai-codex-2', id, 'openai-codex-2']));
  assert.deepEqual(calls.slice(2), ['openai-codex-2', 'openai-codex-2']);
  second = 76;
  await assert.rejects(requestCompletion(job, resolveMemoryModel(job, cfg.extract_model).model, {}, {}), /25%/);
  assert.equal(sent.length, 2);
  const denied = await run();
  assert.match(denied, /openai-codex: quota unavailable or exhausted; openai-codex-2: less than 25%/);
  assert.doesNotMatch(denied, /private/);
  first = 0;
  assert.equal(resolveMemoryModel(await run(), cfg.extract_model).model.provider, 'openai-codex');
  assert.equal(cfg.extract_model, 'codex-auto/extractor');
});

test('a single auto stage follows the explicitly pinned login', async () => {
  const cfg = {...DEFAULTS, extract_model: 'openai-codex-2/x', consolidation_model: 'codex-auto/y'};
  const job = await checkCodexQuota(llm, cfg, new AbortController().signal, async key => {
    assert.equal(key, 'openai-codex-2');
    return [{usedPercent: 0}];
  });
  assert.equal(resolveMemoryModel(job, cfg.consolidation_model).model.provider, 'openai-codex-2');
});

test('session auto checks the full model pair, discarding providers missing a stage', async () => {
  const sessionModel = llm.registry.find('codex-auto', 'extractor');
  const registry = {...llm.registry, find: (provider, id) => provider === 'openai-codex' && id === 'other' ? undefined : llm.registry.find(provider, id)};
  const job = await checkCodexQuota({sessionModel, registry}, {...DEFAULTS, consolidation_model:'codex-auto/other'}, new AbortController().signal,
    async key => { assert.equal(key, 'openai-codex-2'); return [{usedPercent: 0}]; });
  assert.equal(resolveMemoryModel(job, null).model.provider, 'openai-codex-2');
  assert.equal(resolveMemoryModel(job, 'codex-auto/other').model.provider, 'openai-codex-2');
});

test('rejects unrelated virtual models and stops waiting for stalled authentication on shutdown', async () => {
  const ac = new AbortController();
  const model = {...llm.sessionModel, api: 'pi-virtual'};
  assert.match(await checkCodexQuota({...llm, sessionModel: model}, DEFAULTS, ac.signal, async () => []), /physical/);
  const stalled = {...llm, registry: {getApiKeyForProvider: () => new Promise(() => {})}};
  const pending = checkCodexQuota(stalled, DEFAULTS, ac.signal, async () => []);
  ac.abort();
  await assert.rejects(pending, {name: 'AbortError'});
});

test('request uses the admitted login and refuses a switch before a later call', async () => {
  let login = 'fixture-a';
  const keys = [];
  const registry = {getApiKeyForProvider: async () => login, complete: async (_m,_ctx,options) => keys.push(options.apiKey)};
  const admitted = await checkCodexQuota({...llm, registry}, DEFAULTS, new AbortController().signal, async () => [{usedPercent:5}]);
  await requestCompletion(admitted, llm.sessionModel, {}, {});
  login = 'fixture-b';
  await assert.rejects(requestCompletion(admitted, llm.sessionModel, {}, {}), /login changed/);
  assert.deepEqual(keys, ['fixture-a']);
});

test('startup, run and force cannot bypass quota; stored V2 recall stays on and errors stay private', async () => {
  saveConfig({version: 'v2', dual_write: true});
  const root = memoryRootFor('v2');
  fs.mkdirSync(root);
  const summary = "v1\n## User Profile\n## User preferences\n## General Tips\nFixture: violet\n## What's in Memory\n";
  fs.writeFileSync(path.join(root, 'memory_summary.md'), summary);
  const events = {}, notices = [], commands = {}, status = new Map();
  let checks = 0;
  installMemories({ events: {on(n,h) {events[n]=h;}}, on(n,h) {events[n]=h;}, registerCommand(n,c) {commands[n]=c;} }, async () => {
    if (++checks > 3) return {...llm, registry: {...llm.registry, complete: async () => ({role: 'assistant', content: [], stopReason: 'stop'})}};
    throw new Error('private upstream detail');
  });
  const ctx = {hasUI:true, ui:{notify: msg => notices.push(msg), setStatus:(k,v) => status.set(k,v)}, model: llm.sessionModel,
    sessionManager:{getSessionFile: () => path.join(home, 'current.jsonl'), getSessionId: () => 'current'}, modelRegistry: llm.registry};
  try {
    await events.session_start({},ctx);
    assert.equal(status.get('codex-memory'), 'on');
    const result = await events.before_agent_start({systemPrompt:'system',prompt:'hello'},ctx);
    assert.match(result.systemPrompt, /Fixture: violet/);
    const codex = {...ctx, model: {api:'openai-codex-responses'}};
    const options = {sections:{}};
    assert.equal(await events.before_agent_start({systemPrompt:'system',systemPromptOptions:options},codex), undefined);
    assert.deepEqual(options.sections, {});
    const payload = {input:[{role:'user', content:'task'}]};
    const sent = events.before_provider_request({payload},codex);
    assert.match(sent.input[0].content, /Fixture: violet/);
    assert.deepEqual(sent.input.slice(1), payload.input);
    let recall;
    events['codex-compaction:recall']({accept(text) {recall=text;}});
    assert.equal(recall, sent.input[0].content);
    assert.equal(events.before_provider_request({payload:{input:[]}},codex), undefined);
    const auto = {...ctx, model: {api:'pi-virtual', provider:'codex-auto'}};
    assert.equal(await events.before_agent_start({systemPrompt:'system',systemPromptOptions:options},auto), undefined);
    assert.deepEqual(events.before_provider_request({payload},auto), sent);
    assert.equal(events.before_provider_request({payload},{...auto,model:{api:'pi-virtual',provider:'other'}}), undefined);
    await events.message_start({message: {role: 'user', content: 'hello'}}, ctx);
    await new Promise(resolve => setTimeout(resolve, 20));
    for (const command of ['run','force','status']) await commands.memories.handler(command,ctx);
    assert.equal(checks,3);
    assert.match(notices.join('\n'), /version=v2  generation quota: quota unavailable/);
    assert.doesNotMatch(notices.join('\n'), /private upstream detail/);
    assert.equal(fs.existsSync(path.join(root, 'rollout_summaries')), false);
    await commands.memories.handler('force',ctx);
    assert.match(notices.join('\n'), /phase2 succeeded/);
    assert.equal(fs.existsSync(path.join(root, 'rollout_summaries')), true);
    assert.equal(fs.existsSync(memoryRootFor('v1')), false);
    ctx.ui.confirm = async () => true;
    await commands.memories.handler('reset',ctx);
    assert.match(notices.join('\n'), /reset complete/);
    events['codex-compaction:recall']({accept() {assert.fail('deleted memory sent to compaction');}});
    assert.equal(events.before_provider_request({payload},codex), undefined);
    saveConfig({use_memories: false});
    await commands.memories.handler('status',ctx);
    assert.equal(status.get('codex-memory'), 'off');
  } finally { await events.session_shutdown({},ctx); }
});

test('quota loss stops generation and releases the same rollout for immediate retry', async () => {
  saveConfig({...DEFAULTS, dual_write: false, extract_model: 'codex-auto/x', consolidation_model: 'codex-auto/y'});
  const dir = path.join(home, 'sessions', 'workspace');
  fs.mkdirSync(dir, {recursive:true});
  const file = path.join(dir, 'history.jsonl');
  fs.writeFileSync(file, [
    {type:'session', id:'history', cwd:home},
    {type:'message', id:'user', parentId:null, message:{role:'user', content:'remember this workflow'}},
  ].map(JSON.stringify).join('\n'));
  const old = new Date(Date.now() - 86400e3);
  fs.utimesSync(file, old, old);
  const events = {}, commands = {}, notices = [];
  let checks = 0, sent = 0;
  installMemories({on(n,h) {events[n]=h;}, registerCommand(n,c) {commands[n]=c;}}, (l,cfg,signal) =>
    checkCodexQuota(l, cfg, signal, async () => [{usedPercent: ++checks % 2 ? 0 : 76}]));
  const ctx = {hasUI:true, ui:{notify: msg => notices.push(msg)}, model: llm.sessionModel,
    sessionManager:{getSessionFile: () => path.join(home, 'current.jsonl'), getSessionId: () => 'current'},
    modelRegistry: {...llm.registry, complete() { sent++; throw Error('unexpected model call'); }}};
  try {
    await events.session_start({},ctx);
    for (let i=0; i<4; i++) await commands.memories.handler('run',ctx);
    assert.equal(notices.filter(m => m.includes('generation stopped')).length, 4, notices.join('\n'));
    assert.equal(checks, 8);
    assert.equal(sent, 0);
    assert.doesNotMatch(notices.join('\n'), /phase2/);
  } finally { await events.session_shutdown({},ctx); }
});
