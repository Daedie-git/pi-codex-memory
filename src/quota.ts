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

// Check the actual providers selected for both stages, not whichever account is
// shown in the footer. A virtual route may change accounts after admission.
export async function checkCodexQuota(llm: Llm, config: MemoriesConfig, signal: AbortSignal, usage: Usage): Promise<Llm | string> {
  const models = [config.extract_model, config.consolidation_model].map(spec => resolveModel(llm, spec));
  if (!models.every(physical)) return 'choose a physical Codex account for both memory models';
  const admitted = new Map<string, string>();
  for (const {provider} of models) {
    if (admitted.has(provider)) continue;
    const token = await lookup(llm, provider, signal);
    if (!token) return `${provider}: login required`;
    signal.throwIfAborted();
    const windows = await usage(token, signal);
    if (!windows.length || windows.some(w => !Number.isFinite(w.usedPercent) || w.usedPercent < 0 ||
      (w.resetsAt !== undefined && w.resetsAt * 1000 <= Date.now()))) return `${provider}: quota unavailable`;
    if (windows.some(w => 100 - w.usedPercent < MIN_REMAINING)) return `${provider}: less than ${MIN_REMAINING}% remaining`;
    admitted.set(provider, fingerprint(token));
  }
  // Retain only fingerprints. Pin the verified current login on every request;
  // a switch or refresh requires a new admission, never an unchecked retry.
  return { ...llm, async requestKey(model, requestSignal) {
    const provider = model.provider;
    if (!physical(model) || !admitted.has(provider)) throw new Error('Memory model was not admitted');
    const key = await lookup(llm, provider, requestSignal ? AbortSignal.any([signal, requestSignal]) : signal);
    if (!key || admitted.get(provider) !== fingerprint(key)) throw new Error('Codex login changed; rerun memory quota check');
    return key;
  }};
}
