/**
 * Bounds the recent context OpenCode keeps verbatim beside a checkpoint.
 *
 * OpenCode keeps the newest `compaction.keep.tokens` of the session, but moves the boundary back to the latest user
 * message, so after a long autonomous run the kept turns can be most of the window. The compaction hook summarizes
 * those turns too (`keptMessages`, `adaptKeptMessages`) and marks the checkpoint; the `context` hook then keeps
 * only the newest part of a marked checkpoint's recent context in each request (`trimRecentContext`). Stored
 * messages are never changed, so the next compaction still reads the whole recent context.
 */

import type { SessionCompaction } from "@opencode/plugin/promise/session";
import { appendedBlock, CHECKPOINT_OPEN, parseCheckpoint, RECENT_CLOSE, RECENT_OPEN, coveredChars, recentDigest, storedRecent, truncateHeadAndTail } from "./session.ts";
import type { RecentCoverage } from "./prompt.ts";
import type { ContextMessage } from "./subagents.ts";
import { USER_MESSAGES_TAG } from "./user-messages.ts";

type Message = SessionCompaction["messages"][number];

export const DEFAULT_MAX_RECENT_TOKENS = 20_000;
/** OpenCode estimates tokens as characters divided by four; the bound uses the same measure. */
const CHARS_PER_TOKEN = 4;
export const RECENT_OMITTED_NOTE = "[Earlier turns of this recent context are omitted here; the summary above covers them.]";
// The labels that start a turn in OpenCode's serialized recent context. A cut never starts on a tool result.
const TURN_START = /\n(?=\[(?:User|Assistant|Assistant reasoning|Assistant tool call|Synthetic context|Shell)\]: |\[Skill activated: [^\]\n]*\]\n)/g;

// Sections of the serialized recent context whose text is tool traffic. The summary covers it and the agent can
// re-read a file or rerun a command, so long sections are shortened before whole turns are dropped.
const SECTION_START = /^(?=\[(?:User|Assistant|Assistant reasoning|Assistant tool call|Tool result|Tool error|Synthetic context|Shell|Skill activated: [^\]\n]*|Attached [^\]\n]*)\])/m;
const TOOL_SECTION = /^\[(?:Assistant tool call|Tool result|Tool error|Shell)\]: /;
/** The newest tool sections keep more text, because the next step usually depends on them. */
const NEWEST_TOOL_SECTIONS = 6;
const NEWEST_SECTION_CHARS = 6_000;
const OLDER_SECTION_CHARS = 1_200;

/** Plugin option `maxRecentTokens`: the recent-context bound in tokens, or 0 to keep it whole and skip the summary of it. */
export function readMaxRecentTokens(options: Readonly<Record<string, unknown>>): number {
  const value = options.maxRecentTokens;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_MAX_RECENT_TOKENS;
}

/**
 * The stored messages OpenCode will keep verbatim: those after the last message being summarized, matched by ID,
 * or after a completed compaction whose summary exactly matches a request checkpoint. Undefined without a match,
 * so the caller doesn't claim coverage it lacks.
 */
export function keptMessages(summarized: readonly Message[], context: readonly ContextMessage[]): ContextMessage[] | undefined {
  const ids = new Set(summarized.flatMap((message) => (message.id ? [message.id] : [])));
  for (let index = context.length - 1; index >= 0; index--) {
    if (ids.has(context[index]!.id)) return context.slice(index + 1);
  }
  const summaries = new Set(summarized.flatMap((message) => {
    if (message.role !== "user") return [];
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text.trim()] : [])).join("\n");
    const summary = parseCheckpoint(text)?.summary;
    return summary ? [summary.trim()] : [];
  }));
  for (let index = context.length - 1; index >= 0; index--) {
    const message = context[index]!;
    if (message.type === "compaction" && message.status === "completed" && summaries.has(message.summary.trim())) {
      return context.slice(index + 1);
    }
  }
  return undefined;
}

/** OpenCode's own limit on a tool or shell result in the recent context, in code points. */
const STORED_RESULT_CHARS = 1_250;
const storedResult = (text: string) => {
  const points = Array.from(text.slice(0, STORED_RESULT_CHARS * 2 + 2));
  return points.length <= STORED_RESULT_CHARS ? text : `${points.slice(0, STORED_RESULT_CHARS).join("")}\n[truncated]`;
};
const attached = (mime: string, name: string | null | undefined) => `[Attached ${mime}${name === undefined ? "" : `: ${name}`}]`;

/** One stored message as OpenCode writes it into the recent context, or undefined while it can still change. */
function storedText(message: ContextMessage): string | undefined {
  switch (message.type) {
    case "user":
      return [
        ...(message.skills ?? []).flatMap((skill) => (skill.text === undefined ? [] : [`[Skill activated: ${skill.name}]\n${skill.text}`])),
        `[User]: ${message.text}`,
        ...(message.files ?? []).map((file) => attached(file.mime, file.name ?? (file.source.type === "uri" ? file.source.uri : "inline attachment"))),
      ].join("\n");
    case "location-switched":
      return `[User]: The working directory has been changed to ${message.location.directory}.`;
    case "assistant": {
      const lines: string[] = [];
      for (const part of message.content) {
        if (part.type === "text") lines.push(`[Assistant]: ${part.text}`);
        if (part.type !== "tool") continue;
        const { state } = part;
        if (state.status !== "completed" && state.status !== "error") return undefined;
        lines.push(`[Assistant tool call]: ${part.name}(${typeof state.input === "string" ? state.input : JSON.stringify(state.input)})`);
        if (state.status === "error") lines.push(`[Tool error]: ${state.error.message}`);
        else lines.push(`[Tool result]: ${storedResult(state.content.map((item) => (item.type === "text" ? item.text : attached(item.mime, item.name))).join("\n"))}`);
      }
      return lines.join("\n");
    }
    case "synthetic":
      return `[Synthetic context]: ${message.text}`;
    case "skill":
      return `[Skill activated: ${message.name}]\n${message.text}`;
    case "shell":
      if ((message as { metadata?: { background?: boolean } }).metadata?.background === true) return "";
      return message.status === "running" ? undefined : `[Shell]: ${message.command}\n${storedResult(message.output?.output ?? "")}`;
    default:
      return "";
  }
}

/**
 * The start of the recent context that a summary written now covers. The digest is checked against OpenCode's own
 * text before anything relies on it, so a change in OpenCode's format only turns trimming off. Zero characters
 * still marks the checkpoint, so the agent is told that the turns after it are newer.
 */
export function coveredRecent(kept: readonly ContextMessage[]): RecentCoverage {
  const texts: string[] = [];
  for (const message of kept) {
    const text = storedText(message);
    if (text === undefined) break;
    if (text) texts.push(text);
  }
  const covered = texts.join("\n\n");
  return { chars: covered.length, digest: recentDigest(covered) };
}

/** Adapt stored turns for `readSessionFacts`, tracking whether every content-bearing part is covered. */
export function adaptKeptMessages(stored: readonly ContextMessage[]): { messages: Message[]; complete: boolean } {
  let complete = true;
  const text = (role: "user" | "assistant", value: string) => ({ role, content: [{ type: "text", text: value }] });
  const messages = stored.flatMap((message): unknown[] => {
    switch (message.type) {
      case "user":
        if (message.files?.length || message.agents?.length || message.skills?.length) complete = false;
        return message.text.trim() ? [text("user", message.text)] : [];
      case "synthetic": {
        const source = typeof message.metadata?.source === "string" ? ` (source: ${message.metadata.source})` : "";
        return message.text.trim() ? [text("assistant", `[Synthetic context]${source}: ${message.text}`)] : [];
      }
      case "skill":
        return [text("assistant", `[Historical skill context: ${message.name} (${message.skill})]: ${message.text}`)];
      case "system":
        return message.text.trim() ? [text("assistant", `[Historical system context]: ${message.text}`)] : [];
      case "compaction":
        // The current empty manual-compaction placeholder isn't conversation. Failed attempts carry an error;
        // completed checkpoints still need a boundary before their content can be covered.
        if (message.status !== "failed" && !(message.status === "running" && !message.summary.trim() && !storedRecent(message).trim())) complete = false;
        return message.status === "failed"
          ? [text("assistant", `[Historical compaction failure]: ${message.error.type}: ${truncateHeadAndTail(message.error.message, 1_500, 1_500)}`)]
          : [];
      case "shell":
        if ((message as { metadata?: { background?: boolean } }).metadata?.background === true) return [];
        return [
          {
            role: "assistant",
            content: [{ type: "tool-call", id: message.id, name: "shell", input: { command: message.command, status: message.status, exit: message.exit } }],
          },
          {
            role: "tool",
            content: [{ type: "tool-result", id: message.id, name: "shell", result: { type: "content", value: [{ type: "text", text: `status=${message.status}, exit=${message.exit ?? "unknown"}\n${message.output?.output ?? ""}` }] } }],
          },
        ];
      case "agent-switched":
      case "model-switched":
        return [];
      case "location-switched":
        return [text("user", `The working directory has been changed to ${message.location.directory}.`)];
      case "assistant": {
        const content: unknown[] = [];
        const results: unknown[] = [];
        for (const part of message.content) {
          if (part.type === "text" || part.type === "reasoning") {
            if (part.text) content.push({ type: part.type, text: part.text });
            continue;
          }
          if (part.type !== "tool" || part.state.status === "streaming") {
            complete = false;
            continue;
          }
          if (part.state.status !== "running") {
            if (part.state.status !== "completed" && part.state.status !== "error") complete = false;
            else if (part.state.content?.some((item) => item.type !== "text")) complete = false;
          }
          content.push({ type: "tool-call", id: part.id, name: part.name, input: part.state.input });
          if (part.state.status === "running") {
            content.push({ type: "text", text: `[Tool status: ${part.name} (${part.id})]: running` });
          }
          const result =
            part.state.status === "completed"
              ? { type: "content", value: part.state.content }
              : part.state.status === "error"
                ? { type: "error", value: [part.state.error.message, ...(part.state.content?.flatMap((item) => item.type === "text" ? [item.text] : []) ?? [])].join("\n") }
                : undefined;
          if (result) results.push({ role: "tool", content: [{ type: "tool-result", id: part.id, name: part.name, result }] });
        }
        return content.length > 0 ? [{ role: "assistant", content }, ...results] : results;
      }
      case "idle":
        return [];
      default:
        complete = false;
        return [];
    }
  }) as Message[];
  return { messages, complete };
}

/** Keeps the beginning and end of a section within `limit` characters, so shortening it again changes nothing. */
function shortenSection(section: string, limit: number): string {
  if (section.length <= limit) return section;
  const note = `\n[... ${section.length - limit}+ characters omitted ...]\n`;
  const half = Math.floor((limit - note.length) / 2);
  // A cut can split a surrogate pair, which some providers reject.
  return (section.slice(0, half) + note + section.slice(-half)).toWellFormed();
}

/** Shortens long tool calls and outputs in a serialized recent context; user and assistant text is left whole. */
export function shortenToolSections(recent: string): string {
  const sections = recent.split(SECTION_START);
  let newer = 0;
  for (let index = sections.length - 1; index >= 0; index--) {
    if (!TOOL_SECTION.test(sections[index]!)) continue;
    sections[index] = shortenSection(sections[index]!, newer < NEWEST_TOOL_SECTIONS ? NEWEST_SECTION_CHARS : OLDER_SECTION_CHARS);
    newer++;
  }
  return sections.join("");
}

/** The newest part of a serialized recent context that fits `maxChars`, starting at a turn, or undefined if it fits. */
export function boundRecent(recent: string, maxChars: number): string | undefined {
  const budget = Math.max(0, Math.floor(maxChars));
  if (recent.length <= budget) return undefined;
  if (budget <= RECENT_OMITTED_NOTE.length) return RECENT_OMITTED_NOTE.slice(0, budget);
  const earliest = recent.length - (budget - RECENT_OMITTED_NOTE.length - 1);
  let cut: number | undefined;
  for (const match of recent.matchAll(TURN_START)) {
    if (match.index + 1 >= earliest) {
      cut = match.index + 1;
      break;
    }
  }
  if (cut === undefined) {
    const lineBreak = recent.indexOf("\n", earliest);
    cut = lineBreak === -1 ? earliest : lineBreak + 1;
  }
  return `${RECENT_OMITTED_NOTE}\n${recent.slice(cut)}`;
}

/** A copy of a message or part with some fields replaced, keeping its prototype. */
const withFields = <T extends object>(value: T, fields: Partial<T>): T =>
  Object.assign(Object.create(Object.getPrototypeOf(value) as object | null) as T, value, fields);

/**
 * Bounds the summarized part of each marked checkpoint's recent context, in place in the request messages. Turns
 * that finished after the summary was written are kept whole, because nothing else records them. Returns how many checkpoints were shortened.
 */
export function trimRecentContext(messages: Message[], maxTokens: number): number {
  if (maxTokens <= 0) return 0;
  let trimmed = 0;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "user") continue;
    const content = message.content.map((part) => {
      if (part.type !== "text" || !part.text.trimStart().startsWith(CHECKPOINT_OPEN)) return part;
      const recentStart = part.text.indexOf(RECENT_OPEN);
      const recentEnd = part.text.lastIndexOf(RECENT_CLOSE);
      if (recentStart === -1 || recentEnd <= recentStart) return part;
      const parsedSummary = parseCheckpoint(part.text)?.summary;
      // Carried user messages have their own budget and don't take room from the recent context.
      const carriedChars = appendedBlock(parsedSummary, USER_MESSAGES_TAG)?.length ?? 0;
      const summaryTokens = Math.ceil(((parsedSummary?.length ?? 0) - carriedChars) / CHARS_PER_TOKEN);
      const effectiveMaxTokens = Math.min(
        maxTokens,
        Math.max(Math.min(4_000, maxTokens), maxTokens - Math.max(0, summaryTokens - 4_000)),
      );
      const bodyStart = recentStart + RECENT_OPEN.length;
      const body = part.text.slice(bodyStart, recentEnd);
      const maxChars = effectiveMaxTokens * CHARS_PER_TOKEN;
      if (body.length <= maxChars) return part;
      const covered = coveredChars(parsedSummary, body);
      if (covered === 0) return part;
      const newer = body.slice(covered);
      const room = Math.max(RECENT_OMITTED_NOTE.length, maxChars - newer.length);
      const shortened = shortenToolSections(body.slice(0, covered));
      const bounded = (boundRecent(shortened, room) ?? shortened) + newer;
      if (bounded.length >= body.length) return part;
      trimmed++;
      return withFields(part, { text: part.text.slice(0, bodyStart) + bounded + part.text.slice(recentEnd) });
    });
    if (content.some((part, i) => part !== message.content[i])) {
      messages[index] = withFields(message, { content } as Partial<Message>);
    }
  }
  return trimmed;
}
