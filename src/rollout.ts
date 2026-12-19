// Session (.jsonl) indexing and stage-1 input rendering.
// Mirrors codex memories/write/src/rollout_input.rs sanitize_response_item_for_memories (V1 path):
// drop developer/system-injected content, keep user/assistant/tool items, redact, truncate to token budget.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { redact } from "../safety.js";
import { truncateTokens } from "./codex-truncate.ts";
import { SESSIONS_DIR, STAGE1 } from "./config.ts";
import type { ThreadRow } from "./store.ts";

export type SessionMeta = { id: string; cwd: string; file: string; mtimeMs: number; parentSession?: string };

export function listSessionFiles(): { file: string; mtimeMs: number }[] {
  const out: { file: string; mtimeMs: number }[] = [];
  if (!fs.existsSync(SESSIONS_DIR)) return out;
  for (const d of fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
    if (!d.isDirectory() || d.isSymbolicLink()) continue;
    const dir = path.join(SESSIONS_DIR, d.name);
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const p = path.join(dir, f.name);
      try { out.push({ file: p, mtimeMs: fs.statSync(p).mtimeMs }); } catch { /* vanished */ }
    }
  }
  return out;
}

const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_HISTORY_BYTES = 8 * MAX_RECORD_BYTES;

// Read from the same descriptor as the history. Grow only for unusual headers so
// the common case (indexing many files at startup) still takes one small read.
function readHeader(fd: number): { id: string; cwd: string; parentSession?: string; end: number } {
  let buf = Buffer.allocUnsafe(8192), used = 0;
  for (;;) {
    if (used === buf.length) {
      const larger = Buffer.allocUnsafe(MAX_RECORD_BYTES + 1);
      buf.copy(larger);
      buf = larger;
    }
    const n = fs.readSync(fd, buf, used, buf.length - used, used);
    const lf = buf.subarray(0, used + n).indexOf(10, used);
    used += n;
    if (lf < 0 && used > MAX_RECORD_BYTES) break;
    if (lf < 0 && n) continue;
    let h;
    try { h = JSON.parse(buf.toString("utf8", 0, lf < 0 ? used : lf)); }
    catch { break; }
    if (h?.type !== "session" || typeof h.id !== "string" || !h.id) break;
    return { id: h.id, cwd: String(h.cwd ?? ""), parentSession: h.parentSession, end: lf < 0 ? used : lf + 1 };
  }
  throw new Error("invalid or oversized session header");
}

export function readSessionHeader(file: string, mtimeMs: number): SessionMeta | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const { id, cwd, parentSession } = readHeader(fd);
    return { id, cwd, file, mtimeMs, parentSession };
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function indexSessions(upsert: (t: ThreadRow) => void): number {
  let n = 0;
  for (const s of listSessionFiles()) {
    const meta = readSessionHeader(s.file, s.mtimeMs);
    if (!meta) continue;
    upsert({ id: meta.id, rolloutPath: meta.file, cwd: meta.cwd, updatedAtMs: meta.mtimeMs, memoryMode: "enabled", gitBranch: null });
    n++;
  }
  return n;
}

// ---- rendering ----
type Part = { type?: string; text?: string; name?: string; arguments?: unknown; thinking?: string };

/** pi custom entries injected by extensions (memory summaries, plan contracts, AGENTS.md) are not user evidence. */
export function isInjectedUserText(text: string): boolean {
  const t = text.trim();
  return t.startsWith("# Memories (local recall layer)") || t.startsWith("## Memory\n")
    || t.startsWith("[PI PLAN MODE CONTRACT")
    || (/^# AGENTS\.md instructions/i.test(t) && /<\/INSTRUCTIONS>$/i.test(t))
    || (/^<skill>/i.test(t) && /<\/skill>$/i.test(t));
}

function textOf(content: unknown, opts: { toolCalls: boolean; user?: boolean }): string {
  if (typeof content === "string") return opts.user && isInjectedUserText(content) ? "" : content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const p of content as Part[]) {
    if (!p || typeof p !== "object") continue;
    if (p.type === "text" && typeof p.text === "string" && !(opts.user && isInjectedUserText(p.text))) parts.push(p.text);
    else if (p.type === "image") parts.push("[image omitted]");
    else if (p.type === "audio") parts.push("[audio omitted]");
    else if (p.type === "toolCall" && opts.toolCalls) parts.push(`[tool_call ${p.name}] ${JSON.stringify(p.arguments ?? {})}`);
    // thinking blocks are never persisted into memory input
  }
  return parts.join("\n");
}

export type Evidence = { id:string; parentId:string|null; branchHead:string|null; role:string; source:string; phase:string|null; message:any };

// Pi puts custom data and custom_message content *before* the tree links.
// Scan delimiters without decoding the payload; only inspect short top-level
// fields. An unfinished outer object at EOF is a torn append, not a new leaf.
function oversizedLink(line: Buffer) {
  const link: Record<string, string | null> = {};
  let depth = 0, quoted = false, start = 0;
  for (let i = 0; i < line.length; i++) {
    const byte = line[i];
    if (quoted && byte === 92) { i++; continue; } // escaped byte
    if (byte === 34) quoted = !quoted;
    if (quoted) continue;
    if (byte === 123 || byte === 91) { // { or [
      if (depth++ === 0) {
        if (byte !== 123 || start) return null;
        start = i + 1;
      }
      continue;
    }
    if (depth === 1 && (byte === 44 || byte === 125)) { // , or }
      if (i - start <= 1024) {
        const field = /^\s*"(type|id|parentId)"\s*:\s*(?:"([\w-]+)"|null)\s*$/.exec(line.toString("utf8", start, i));
        if (field) {
          if (field[1] in link) return null;
          link[field[1]] = field[2] ?? null;
        }
      }
      start = i + 1;
    }
    if (byte === 125 || byte === 93) { // } or ]
      if (--depth < 0 || (depth === 0 && byte !== 125)) return null;
    } else if (depth === 0 && byte !== 32 && byte !== 9 && byte !== 13) return null;
  }
  if (depth > 0) return undefined;
  return link.type && link.id && "parentId" in link ? link : null;
}

// Known non-message entries can legitimately form a branch without evidence.
// A future entry type can still supply an explicit link, but not prove emptiness.
const METADATA_TYPES = new Set([
  "custom", "custom_message", "model_change", "thinking_level_change", "compaction",
  "branch_summary", "label", "session_info", "usage", "context_edit",
]);

// Bound physical scanning too: unrelated branches and oversized rows count
// against the raw tail window. One lookbehind byte identifies a clean boundary.
function readBranch(fd: number, headerEnd: number) {
  const size = fs.fstatSync(fd).size;
  const start = Math.max(headerEnd, size - MAX_HISTORY_BYTES - 1);
  const tail = Buffer.allocUnsafe(size - start);
  for (let offset = 0; offset < tail.length;) {
    const n = fs.readSync(fd, tail, offset, tail.length - offset, start + offset);
    if (!n) throw new Error("session truncated during read");
    offset += n;
  }

  // Parents precede children in Pi JSONL. Walk backwards, retaining only
  // confirmed ancestors. A missing link leaves the verified suffix intact.
  const evidence: Evidence[] = [], seen = new Set<string>();
  let head: string | null = null, wanted: string | null = null;
  let incomplete = false;
  for (let end = tail.length; end > 0;) {
    const lf = tail.lastIndexOf(10, end - 1);
    if (lf < 0 && tail.length > MAX_HISTORY_BYTES) { incomplete = true; break; }
    const unterminated = end === tail.length;
    const line = tail.subarray(lf + 1, end);
    end = lf;
    if (!line.length || (line.length === 1 && line[0] === 13)) continue;
    let entry: any;
    if (line.length > MAX_RECORD_BYTES) {
      entry = oversizedLink(line);
      if (unterminated && entry === undefined) { incomplete = true; continue; }
    } else {
      const text = line.toString("utf8");
      if (!text.trim()) continue;
      try { entry = JSON.parse(text); }
      catch {
        if (head) continue;
        incomplete = true;
        if (unterminated && text.trimStart().startsWith("{")) continue; // interrupted append
        break;
      }
    }
    if (head && entry?.id !== wanted) continue;
    if (typeof entry?.id !== "string" || !entry.id || typeof entry.type !== "string" || !entry.type || entry.type === "session"
      || (entry.parentId !== null && (typeof entry.parentId !== "string" || !entry.parentId))) {
      incomplete = true;
      break;
    }
    if (line.length > MAX_RECORD_BYTES) incomplete = true;
    head ??= entry.id;
    seen.add(entry.id);
    wanted = entry.parentId;
    if (wanted && seen.has(wanted)) throw new Error("cyclic session branch");
    if (entry.type === "message" && typeof entry.message?.role === "string") {
      const message = entry.message;
      evidence.push({
        id: entry.id, parentId: wanted, branchHead: head, role: message.role,
        source: typeof message.source === "string" ? message.source : typeof entry.source === "string" ? entry.source : "unknown",
        phase: typeof message.phase === "string" ? message.phase : null, message,
      });
    } else if (!METADATA_TYPES.has(entry.type)) incomplete = true;
    if (!wanted) break;
  }
  return { evidence: evidence.reverse(), incomplete: incomplete || wanted !== null };
}

// Do not let an unreadable history become a successful no-output extraction:
// that would remove a previously stored summary.
const UNAVAILABLE = "session history unavailable: scan limit, oversized record or broken branch";

function readSession(file: string) {
  const fd = fs.openSync(file, "r");
  try {
    const { id, cwd, end } = readHeader(fd);
    const { evidence, incomplete } = readBranch(fd, end);
    if (incomplete && !evidence.length) throw new Error(UNAVAILABLE);
    return { id, cwd, evidence, incomplete };
  } finally { fs.closeSync(fd); }
}

export function normalizeSession(file: string): {id:string;cwd:string;evidence:Evidence[]} {
  const { id, cwd, evidence } = readSession(file);
  return { id, cwd, evidence };
}

// Host addition (not upstream): shrink tool results before stage-1 extraction. Tool output is ~70% of a
// rollout and mostly file dumps/command noise; user and assistant text is never touched. Errors keep a
// larger budget because failures are what memory is for. Deterministic, no external tools.
export const ERROR_BUDGET_MULTIPLIER = 3;
export function compactToolResult(text: string, budget: number, isError: boolean, seen: Map<string, number>, index: number): string {
  if (!(budget > 0)) return text;
  if (text.length > 200) {
    const key = createHash('sha256').update(text).digest('hex');
    const first = seen.get(key);
    // Keep a first-line hint: the referenced row may itself be truncated away by the rollout budget.
    if (first !== undefined) {
      const firstLine = (text.split('\n').find(l => l.trim()) ?? '').trim();
      const hint = firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine;
      return `[identical to tool result #${first}: ${hint}]`;
    }
    seen.set(key, index);
  }
  // Fold runs of identical non-blank lines (rtk-style dedup): progress bars, repeated warnings, log spam.
  const lines = text.split('\n'), folded: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let n = 1;
    while (i + n < lines.length && lines[i + n] === lines[i]) n++;
    const foldable = n > 2 && lines[i].trim() !== '';
    folded.push(foldable ? `${lines[i]}\n[… same line ×${n}]` : lines.slice(i, i + n).join('\n'));
    i += n - 1;
  }
  return truncateTokens(folded.join('\n'), isError ? budget * ERROR_BUDGET_MULTIPLIER : budget);
}

export function renderSession(file: string, toolResultTokenBudget = 0): { id: string; cwd: string; text: string; rows: string[]; evidence:Evidence[] } {
  const { id, cwd, evidence, incomplete } = readSession(file);

  const out: string[] = [], rows: string[] = [];
  const questions=new Map<string,string>();
  const seenResults = new Map<string, number>(); let resultIndex = 0;
  for (const e of evidence) {
    const m = e.message;
    const kinds=m.internal_chat_message_metadata_passthrough?.content_item_kinds;
    const agentKinds=Array.isArray(kinds)&&kinds.some((k:any)=>typeof k==="string"&&k.startsWith("multi_agent."));
    if (m.role === "user") {
      const t = textOf(m.content, { toolCalls: false, user: true });
      if (!t.trim()) continue;
      const agent = agentKinds || t.trimStart().startsWith("<subagent_notification>") || /^Message Type:.*\nTask name:.*\nSender:.*\nPayload:\s*(?:\n|$)/.test(t.trimStart());
      const context = (Array.isArray(kinds)&&kinds.length>0&&kinds.every((k:any)=>typeof k==="string"&&!k.startsWith("user."))) || (Array.isArray(m.content)?m.content:[{text:t}]).some((p:any)=>p && typeof p.text==="string"&&/^<environment_context>[\s\S]*<\/environment_context>$/i.test(p.text.trim()));
      const row = `[${agent ? "other agent" : context ? "harness context" : "human user"}]\n${t}`;
      out.push(row); rows.push(row);
    } else if (m.role === "assistant") {
      const t = textOf(m.content, { toolCalls: true });
      if (t.trim()) out.push(`[assistant]\n${t}`);
      const prose = textOf(m.content, { toolCalls: false });
      // Missing phase stays unknown; upstream assigns non-commentary messages to Final.
      if (prose.trim()) rows.push(`[${agentKinds?"other agent":e.phase === "commentary" ? "assistant commentary" : "assistant final"}]\n${prose}`);
      if (Array.isArray(m.content)) for (const part of m.content) {
        if (part?.type === "toolCall") {
          if(part.name==="request_user_input"&&(!part.namespace||part.namespace==="functions"))questions.set(part.id,JSON.stringify(part.arguments??{}));
          rows.push(`[tool call]\n${JSON.stringify({ name: part.name, arguments: part.arguments ?? {} })}`);
        }
      }
    } else if (m.role === "toolResult") {
      // Human replies to request_user_input are user evidence: never compacted, checked on the raw text.
      const rawText = textOf(m.content, { toolCalls: false });
      const index = ++resultIndex;
      const t = questions.has(m.toolCallId) ? rawText : compactToolResult(rawText, toolResultTokenBudget, !!m.isError, seenResults, index);
      const row = `[tool ${m.toolName}${toolResultTokenBudget > 0 ? ` #${index}` : ""}${m.isError ? " (error)" : ""}]\n${t}`;
      out.push(row);
      let human=false;
      try {const value=JSON.parse(t);human=questions.has(m.toolCallId)&&Object.values(value.answers??{}).some((a:any)=>Array.isArray(a.answers)&&a.answers.some((s:any)=>typeof s==="string"&&s.trim()));}catch{/* ordinary tool output */}
      if(human){rows.push(`[human user]\nAssistant question: ${questions.get(m.toolCallId)}\nHuman reply: ${t}`);questions.delete(m.toolCallId);}else rows.push(row);
    }
  }
  if (incomplete && !rows.length) throw new Error(UNAVAILABLE);
  return { id, cwd, text: redact(out.join("\n\n")), rows: rows.map(redact), evidence };
}

export { truncateTokens as truncateToTokens } from "./codex-truncate.ts";

export function rolloutTokenLimit(contextWindow: number | undefined): number {
  if (!contextWindow || contextWindow <= 0) return STAGE1.DEFAULT_ROLLOUT_TOKEN_LIMIT;
  return Math.max(1, Math.floor(contextWindow * STAGE1.CONTEXT_WINDOW_PERCENT / 100));
}
