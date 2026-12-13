import type { MemoriesConfig } from './config.ts';
import { resolveModel, type Llm } from './llm.ts';

type Usage = (token: string, signal: AbortSignal) => Promise<{ usedPercent: number; resetsAt?: number }[]>;
const MIN_REMAINING = 25;

// Check the actual providers selected for both stages, not whichever account is
// shown in the footer. A virtual route may change accounts after admission.
export async function checkCodexQuota(llm: Llm, config: MemoriesConfig, signal: AbortSignal, usage: Usage) {
  const providers = new Set([config.extract_model, config.consolidation_model].map(spec => resolveModel(llm, spec).provider));
  for (const provider of providers) {
    if (provider !== 'openai-codex' && provider !== 'openai-codex-2') return 'choose a physical Codex account for both memory models';
    signal.throwIfAborted();
    const token = await llm.registry.getApiKeyForProvider(provider);
    if (!token) return `${provider}: login required`;
    signal.throwIfAborted();
    const windows = await usage(token, signal);
    if (!windows.length || windows.some(w => !Number.isFinite(w.usedPercent) || w.usedPercent < 0 ||
      (w.resetsAt !== undefined && w.resetsAt * 1000 <= Date.now()))) return `${provider}: quota unavailable`;
    if (windows.some(w => 100 - w.usedPercent < MIN_REMAINING)) return `${provider}: less than ${MIN_REMAINING}% remaining`;
  }
}
