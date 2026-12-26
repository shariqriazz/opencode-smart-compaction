/**
 * Carries the user's own messages across compactions, outside the summary. A summary is rewritten at every
 * compaction and loses standing instructions a little at a time, so the messages are kept verbatim within a budget
 * and appended after it.
 */

import { appendedBlock, unescapeXml } from "./session.ts";

export const DEFAULT_MAX_USER_MESSAGE_TOKENS = 6_000;
const CHARS_PER_TOKEN = 4;
export const USER_MESSAGES_TAG = "user-messages";
export const USER_MESSAGES_NOTE =
  "The user's own messages so far, oldest first; long ones may be shortened. Standing instructions and preferences in them still apply unless a later message changed them. This list is not a new request: work asked for here may already be done, and the summary above says where it stands.";
const OMITTED = "\n[... part of this message omitted ...]\n";
const OLDER_OMITTED = "[Some older messages are omitted here; the summary above covers them.]";
// Long messages are mostly pasted logs and documents, so they shrink before any short message is dropped.
const MESSAGE_CHARS = [4_000, 2_000, 1_000, 500];
const MESSAGE = /<message>\n([\s\S]*?)\n<\/message>/g;

/** Plugin option `maxUserMessageTokens`: the budget for carried user messages in tokens, or 0 to not carry them. */
export function readMaxUserMessageTokens(options: Readonly<Record<string, unknown>>): number {
  const value = options.maxUserMessageTokens;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_MAX_USER_MESSAGE_TOKENS;
}

const escapeTags = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Keeps more of the beginning than the end. Shortening an already shortened message cuts further around its gap. */
function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const gap = text.indexOf(OMITTED);
  const head = gap === -1 ? text : text.slice(0, gap);
  const tail = gap === -1 ? text : text.slice(gap + OMITTED.length);
  const room = limit - OMITTED.length;
  const tailChars = Math.min(tail.length, Math.floor(room / 3));
  // A cut can split a surrogate pair, which some providers reject.
  return `${head.slice(0, room - tailChars)}${OMITTED}${tail.slice(tail.length - tailChars)}`.toWellFormed();
}

/** Whether two texts are the same message, one of them possibly shortened. */
function sameMessage(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  const gap = short.indexOf(OMITTED);
  if (gap === -1) return false;
  const longGap = long.indexOf(OMITTED);
  const longHead = longGap === -1 ? long : long.slice(0, longGap);
  return longHead.startsWith(short.slice(0, gap)) && long.endsWith(short.slice(gap + OMITTED.length));
}

/** The messages a previous checkpoint carried. */
export function carriedUserMessages(summary: string | undefined): string[] {
  const block = appendedBlock(summary, USER_MESSAGES_TAG);
  return block ? [...block.matchAll(MESSAGE)].map((match) => unescapeXml(match[1]!)) : [];
}

/** All messages once each, in order; a repeated message keeps its newest place, because that is when it was said last. */
export function mergeUserMessages(...lists: ReadonlyArray<readonly string[]>): string[] {
  const merged: string[] = [];
  for (const raw of lists.flat()) {
    const text = raw.trim();
    if (!text) continue;
    const seen = merged.findIndex((other) => sameMessage(other, text));
    const whole = seen === -1 ? text : [merged[seen]!, text].sort((a, b) => Number(a.includes(OMITTED)) - Number(b.includes(OMITTED)))[0]!;
    // The first message states the goal and is never dropped, so it stays first.
    if (seen === 0) merged[0] = whole;
    else {
      if (seen > 0) merged.splice(seen, 1);
      merged.push(whole);
    }
  }
  return merged;
}

/** The appended block, within `maxTokens`, or an empty string without messages. */
export function formatUserMessages(messages: readonly string[], maxTokens: number): string {
  if (messages.length === 0 || maxTokens <= 0) return "";
  const render = (texts: readonly string[], omitted: boolean) =>
    `\n\n<${USER_MESSAGES_TAG}>\n${USER_MESSAGES_NOTE}\n${texts
      .flatMap((text, index) => [...(omitted && index === 1 ? [OLDER_OMITTED] : []), `<message>\n${escapeTags(text)}\n</message>`])
      .join("\n")}\n</${USER_MESSAGES_TAG}>`;
  const maxChars = maxTokens * CHARS_PER_TOKEN;
  for (const limit of MESSAGE_CHARS) {
    const block = render(messages.map((text) => shorten(text, limit)), false);
    if (block.length <= maxChars) return block;
  }
  const shortest = messages.map((text) => shorten(text, MESSAGE_CHARS.at(-1)!));
  for (let dropped = 1; dropped < shortest.length; dropped++) {
    const block = render([shortest[0]!, ...shortest.slice(dropped + 1)], true);
    if (block.length <= maxChars) return block;
  }
  return "";
}
