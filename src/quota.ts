import { createHash } from 'node:crypto';
import type { MemoriesConfig } from './config.ts';
import { resolveModel, type Llm, type MemoryModel } from './llm.ts';

type Usage = (token: string, signal: AbortSignal) => Promise<{ usedPercent: number; resetsAt?: number }[]>;
const MIN_REMAINING = 25;
const fingerprint = (key: string) => createHash('sha256').update(key).digest('hex');
const physical = (model: MemoryModel) => model.api === 'openai-codex-responses' &&
  (model.provider === 'openai-codex' || model.provider === 'openai-codex-2');

// Pi's provider lookup has no signal parameter. Don't hold shutdown or reload open on it.
async function lookup(llm: Llm, provider: string, parent: AbortSignal) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(10_000)]);
  signal.throwIfAborted();
  let cancel: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([llm.registry.getApiKeyForProvider(provider), cancelled]); }
  finally { signal.removeEventListener('abort', cancel!); }
}

async function quotaProblem(token: string, signal: AbortSignal, usage: Usage) {
  const windows = await usage(token, signal);
  signal.throwIfAborted();
  if (!windows.length || windows.some(w => !Number.isFinite(w.usedPercent) || w.usedPercent < 0 ||
    (w.resetsAt !== undefined && w.resetsAt * 1000 <= Date.now()))) return 'quota unavailable';
  if (windows.some(w => 100 - w.usedPercent < MIN_REMAINING)) return `less than ${MIN_REMAINING}% remaining`;
}

// Resolve auto once per job. Never dispatch a virtual model: the chat router can use credits.
export async function checkCodexQuota(llm: Llm, config: MemoriesConfig, signal: AbortSignal, usage: Usage): Promise<Llm | string> {
  const specs = [...new Set([config.extract_model, config.consolidation_model])];
  const admittedModels = new Map<string | null, MemoryModel>();
  const automatic = new Map<string | null, string>();
  for (const spec of specs) {
    const model = resolveModel(llm, spec);
    if (physical(model)) admittedModels.set(spec, model);
    else if (model.provider === 'codex-auto' && model.api === 'pi-virtual') automatic.set(spec, model.id);
    else return 'choose codex-auto or a physical Codex account for both memory models';
  }

  const admitted = new Map<string, string>();
  async function admit(provider: string) {
    if (admitted.has(provider)) return;
    try {
      const token = await lookup(llm, provider, signal);
      signal.throwIfAborted();
      if (!token) return `${provider}: login required`;
      const problem = await quotaProblem(token, signal, usage);
      if (problem) return `${provider}: ${problem}`;
      admitted.set(provider, fingerprint(token));
    } catch {
      signal.throwIfAborted();
      return `${provider}: quota unavailable or exhausted`;
    }
  }
  for (const model of admittedModels.values()) {
    const problem = await admit(model.provider);
    if (problem) return problem;
  }
  if (automatic.size) {
    const problems: string[] = [];
    const providers = admitted.size ? admitted.keys() : ['openai-codex', 'openai-codex-2'];
    for (const provider of providers) {
      const candidates = new Map<string | null, MemoryModel>();
      for (const [spec, id] of automatic) {
        const model = llm.registry.find(provider, id);
        if (model && physical(model) && llm.registry.hasConfiguredAuth(model)) candidates.set(spec, model);
      }
      if (candidates.size !== automatic.size) { problems.push(`${provider}: model or login unavailable`); continue; }
      const problem = await admit(provider);
      if (problem) { problems.push(problem); continue; }
      for (const [spec, model] of candidates) admittedModels.set(spec, model);
      break;
    }
    if (admittedModels.size !== specs.length) return problems.join('; ');
  }

  return { ...llm, admittedModels, async requestKey(model, requestSignal) {
    const provider = model.provider;
    if (!physical(model) || !admitted.has(provider)) throw new Error('Memory model was not admitted');
    const current = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
    const key = await lookup(llm, provider, current);
    if (!key || admitted.get(provider) !== fingerprint(key)) throw new Error('Codex login changed; rerun memory quota check');
    const problem = await quotaProblem(key, current, usage);
    if (problem) throw new Error(`${provider}: ${problem}`);
    return key;
  }};
}
