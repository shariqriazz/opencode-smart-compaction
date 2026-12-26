/**
 * Keeps the cached compaction request's prefix identical to the session's last agent request.
 *
 * `session.generate` runs the `generate` hook, not `context`. A plugin that changes tools or system text only in
 * `context` (Paseo's bridge filters tools there) makes the two requests differ at the very start, which loses the
 * whole prompt cache. The tools and system text actually sent with the last agent request are remembered here and
 * put back into the plugin's own summary request just before it is sent.
 */

type Body = Record<string, unknown>;

/** Where the provider formats keep tools and system text outside the conversation. */
const PREFIX_FIELDS = ["tools", "system", "instructions", "systemInstruction", "system_instruction"] as const;
/** Where OpenAI-style formats keep the conversation, which can start with system or developer messages. */
const CONVERSATION_FIELDS = ["messages", "input"] as const;
const MAX_SESSIONS = 32;

interface Prefix {
  model: string;
  fields: Body;
  leading: Partial<Record<(typeof CONVERSATION_FIELDS)[number], unknown[]>>;
}

function parseBody(text: string): Body | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Body) : undefined;
  } catch {
    return undefined;
  }
}

function leadingSystem(items: unknown[]): unknown[] {
  const end = items.findIndex((item) => !["system", "developer"].includes((item as { role?: string } | null)?.role ?? ""));
  return end === -1 ? [...items] : items.slice(0, end);
}

export function createPrefixStore() {
  const prefixes = new Map<string, Prefix>();
  return {
    /** Remembers the prefix of an agent request, given its JSON body or WebSocket frame. */
    remember(sessionID: string, model: string, text: string): void {
      prefixes.delete(sessionID);
      const body = parseBody(text);
      if (!body) return;
      const prefix: Prefix = { model, fields: {}, leading: {} };
      for (const key of PREFIX_FIELDS) if (key in body) prefix.fields[key] = body[key];
      for (const key of CONVERSATION_FIELDS) if (Array.isArray(body[key])) prefix.leading[key] = leadingSystem(body[key]);
      prefixes.set(sessionID, prefix);
      if (prefixes.size > MAX_SESSIONS) prefixes.delete(prefixes.keys().next().value!);
    },
    /** The summary request with the remembered prefix, or undefined when it needs no change or isn't the plugin's own. */
    restore(sessionID: string, model: string, text: string, prompt: string): string | undefined {
      const prefix = prefixes.get(sessionID);
      if (!prefix || prefix.model !== model || !text.includes(JSON.stringify(prompt).slice(1, -1))) return undefined;
      const body = parseBody(text);
      if (!body) return undefined;
      const next: Body = { ...body };
      for (const key of PREFIX_FIELDS) {
        if (key in prefix.fields) next[key] = prefix.fields[key];
        else delete next[key];
      }
      for (const key of CONVERSATION_FIELDS) {
        const items = body[key];
        const leading = prefix.leading[key];
        if (Array.isArray(items) && leading) next[key] = [...leading, ...items.slice(leadingSystem(items).length)];
      }
      const restored = JSON.stringify(next);
      return restored === JSON.stringify(body) ? undefined : restored;
    },
    delete: (sessionID: string) => void prefixes.delete(sessionID),
  };
}
