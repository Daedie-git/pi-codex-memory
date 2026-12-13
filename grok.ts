// Local Pi entrypoint for sibling checkouts of this fork and grok-style-pi.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { inChildContext } from '../grok-style-pi/packages/subagent-engine/src/child-context.ts';
import { fetchMemoryQuota } from '../grok-style-pi/src/extension/subscription.ts';
import { installMemories } from './index.ts';
import { checkCodexQuota } from './src/quota.ts';

export default function (pi: ExtensionAPI) {
  if (inChildContext() || /^(1|true|yes|on)$/i.test(process.env.PI_DISABLE_AUTO_MEMORY?.trim() ?? '')) return;
  installMemories(pi, (llm, config, signal) => checkCodexQuota(llm, config, signal, fetchMemoryQuota));
}
