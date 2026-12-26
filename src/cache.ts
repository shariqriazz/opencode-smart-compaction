import type { ServerEvent } from "./events.ts";
import { modelLabel, type ModelLimits, type ModelRef } from "./model-limits.ts";
import type { ContextMessage } from "./subagents.ts";
import { contextTokens, type TokenUsage } from "./threshold.ts";

export interface CachedStep {
  /** `provider/id#variant`, the model whose cache the step warmed. */
  model: string;
  /** When the step's request was sent, which is when the provider last used the cache. */
  startedAt: number;
  assistantMessageID: string;
  tokens: TokenUsage;
}

export const CIRCUIT_TTL_MS = 6 * 60 * 60 * 1_000;
export const MIN_CIRCUIT_TOKENS = 10_000;
export const MIN_CACHE_HIT_RATIO = 0.25;

export interface GenerationTokenStats {
  input?: number;
  cache?: {
    read?: number;
    write?: number;
  };
}

export function cacheHitRatio(tokens: GenerationTokenStats | undefined): { totalInput: number; ratio?: number } {
  const input = tokens?.input ?? 0;
  const read = tokens?.cache?.read ?? 0;
  const write = tokens?.cache?.write ?? 0;
  const totalInput = input + read + write;
  return { totalInput, ratio: totalInput > 0 ? read / totalInput : undefined };
}

/** The most recent ended step, not an older warm step hidden by a newer cold one. */
export function createCacheTracker() {
  const started = new Map<string, { model: string; startedAt: number }>();
  const steps = new Map<string, CachedStep>();
  const circuitOpenUntil = new Map<string, number>();
  return {
    get: (sessionID: string) => steps.get(sessionID),
    isCircuitOpen: (model: string, now = Date.now()) => {
      const until = circuitOpenUntil.get(model);
      if (until === undefined) return false;
      if (now >= until) {
        circuitOpenUntil.delete(model);
        return false;
      }
      return true;
    },
    recordGeneration: (model: string, tokens: GenerationTokenStats | undefined, now = Date.now()): number | undefined => {
      const { totalInput, ratio } = cacheHitRatio(tokens);
      if (ratio === undefined) return undefined;
      if (totalInput >= MIN_CIRCUIT_TOKENS && ratio < MIN_CACHE_HIT_RATIO) {
        circuitOpenUntil.set(model, now + CIRCUIT_TTL_MS);
      } else if (ratio >= MIN_CACHE_HIT_RATIO) {
        circuitOpenUntil.delete(model);
      }
      return ratio;
    },
    handle(event: ServerEvent) {
      switch (event.type) {
        case "session.step.started":
          started.set(event.data.sessionID, { model: modelLabel(event.data.model), startedAt: Date.now() });
          break;
        case "session.step.ended": {
          const step = started.get(event.data.sessionID);
          if (step) steps.set(event.data.sessionID, { ...step, assistantMessageID: event.data.assistantMessageID, tokens: event.data.tokens });
          else steps.delete(event.data.sessionID);
          break;
        }
        case "session.compaction.ended":
          steps.delete(event.data.sessionID);
          break;
        case "session.deleted":
          steps.delete(event.data.sessionID);
          started.delete(event.data.sessionID);
          break;
      }
    },
  };
}

/** Pure guard: a full-history request is worthwhile only with a warm, matching prefix and output room. */
export function cacheReusePlan(input: {
  enabled: boolean;
  circuitOpen?: boolean;
  model: ModelRef;
  context: readonly ContextMessage[] | undefined;
  step?: CachedStep;
  limits?: ModelLimits;
  prompt: string;
  now: number;
}): { maxTokens: number } | string {
  const { enabled, circuitOpen, model, context, step, limits, prompt, now } = input;
  if (!enabled) return "disabled";
  if (circuitOpen) return "cache-miss-circuit-open";
  if (!context) return "context-unavailable";
  if (context.some((message) => message.type === "assistant" && message.time?.completed === undefined)) return "incomplete-assistant";
  if (!step) return "no-recent-step";
  // A compaction model other than the one the session just used has no warm cache to reuse.
  if (step.model !== modelLabel(model)) return "model-mismatch";
  if (now - step.startedAt >= 270_000) return "cache-expired";
  if (step.tokens.cache.read + step.tokens.cache.write <= 0) return "cache-cold";
  const window = limits?.context || limits?.input || 0;
  if (window <= 0) return "unknown-model-window";
  const index = context.findIndex((message) => message.id === step.assistantMessageID);
  const assistant = context[index];
  if (!assistant || assistant.type !== "assistant") return "step-not-in-context";
  const chars = (value: unknown) => JSON.stringify(value)?.length ?? 0;
  let pendingChars = 0;
  for (const part of assistant.content) {
    if (part.type !== "tool") continue;
    if (part.state.status === "completed" || part.state.status === "error") pendingChars += chars(part.state.content);
    if (part.state.status === "error") pendingChars += chars(part.state.error);
  }
  for (const message of context.slice(index + 1)) pendingChars += chars(message);
  const projected = contextTokens(step.tokens) + Math.ceil(pendingChars / 4) + Math.ceil(prompt.length / 4);
  if (limits?.input && limits.input > 0 && projected + 8_000 > limits.input) return "insufficient-room";
  const room = window - projected - 8_000;
  if (room < 4_096) return "insufficient-room";
  return { maxTokens: Math.min(32_000, limits?.output && limits.output > 0 ? limits.output : 32_000, room) };
}
