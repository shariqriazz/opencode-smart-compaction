import type { Plugin } from "@opencode/plugin";
import { cacheHitRatio, cacheReusePlan, createCacheTracker, type GenerationTokenStats } from "./cache.ts";
import { buildCheckpoint, completeSummary, isCompleteSummary, stripAppendedState } from "./checkpoint.ts";
import { subscribe } from "./events.ts";
import { getSessionGitState } from "./git-state.ts";
import { createModelLimits, modelKey, modelLabel, type ModelRef } from "./model-limits.ts";
import { createPrefixStore } from "./prefix.ts";
import { adaptKeptMessages, coveredRecent, keptMessages, readMaxRecentTokens, trimRecentContext } from "./recent.ts";
import { parseCheckpoint, readSessionFacts } from "./session.ts";
import { createShellTracker } from "./shells.ts";
import { carriedUserMessages, formatUserMessages, mergeUserMessages, readMaxUserMessageTokens } from "./user-messages.ts";
import {
  carriedSubagents,
  carriedSubagentsVerified,
  formatSubagent,
  isSessionFinished,
  runningSubagents,
  type ContextMessage,
} from "./subagents.ts";
import { createThresholdWatcher, readThresholdConfig } from "./threshold.ts";

const PLUGIN_ID = "opencode-smart-compaction";
const warn = (message: string) => console.warn(`[${PLUGIN_ID}] ${message}`);

/** The session's stored messages since the last compaction, or undefined when they can't be read. */
async function readContext(ctx: Pick<Plugin.Context, "session">, sessionID: string): Promise<ContextMessage[] | undefined> {
  try {
    return await ctx.session.context({ sessionID });
  } catch (error) {
    warn(`session context unavailable: new subagent launches unavailable, previously recorded children unverified, recent context left untrimmed: ${String(error)}`);
    return undefined;
  }
}

type Mode = "cached" | "stateless";
interface Attempt {
  mode: Mode;
  model: string;
  ms: number;
  outcome: string;
}
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);
const attemptList = (attempts: Attempt[]) => attempts.map(({ mode, model, outcome }) => `${mode}/${model}: ${outcome}`).join("; ");

/**
 * The models to try, in order: the compaction model with its variant, the same model with its default settings,
 * then the session's model with its default settings when it differs.
 */
export function summaryModels(compaction: ModelRef, session?: ModelRef): ModelRef[] {
  const base = ({ providerID, id }: ModelRef): ModelRef => ({ providerID, id });
  const candidates = [compaction, base(compaction), ...(session ? [base(session)] : [])];
  const seen = new Set<string>();
  return candidates.filter((model) => {
    const key = `${model.providerID}/${model.id}#${model.variant ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function isContextOverflowError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /context.*length|too many tokens|maximum context|prompt is too long|input.*exceeds|token limit/i.test(message);
}

/** Errors that another attempt cannot fix: cancellation, authentication, permission, and quota. */
export function isFatalGenerationError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (message.includes("invalid_request") && /reasoning|effort|budget/.test(message)) return false;
  return /aborted|cancell?ed|\b40[123]\b|unauthorized|invalid_api_key|authentication|forbidden|permission denied|insufficient_quota|quota exceeded|exceeded your (?:current )?quota|billing/.test(message);
}

/**
 * OpenCode plugin. The session `compaction` hook writes the checkpoint itself:
 * it builds the Smart Compaction prompt from the messages being summarized,
 * generates the summary with the session's model and variant, checks that it
 * has all six sections, completes it, and returns it as the hook result so
 * OpenCode skips its own summary request. If no attempt yields a complete
 * summary, the result stays unset and OpenCode compacts with its built-in
 * prompt. A warm, matching session request is tried before stateless attempts.
 * An event watcher adds the hybrid threshold and tracks cache usage and running shells;
 * background subagents that have not reported back are read from the session's context.
 * The checkpoint also summarizes the turns OpenCode keeps verbatim, and the
 * session `context` and `generate` hooks bound that recent context in each request.
 */
export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const shells = createShellTracker();
    const maxRecentTokens = readMaxRecentTokens(ctx.options);
    const maxUserMessageTokens = readMaxUserMessageTokens(ctx.options);
    const cacheReuse = ctx.options.cacheReuse !== false;
    const cache = createCacheTracker();
    const limits = createModelLimits(ctx);
    const prefixes = createPrefixStore();
    const inFlight = new Map<string, { maxTokens: number; prompt: string; model: string; prefixRestored?: boolean }>();

    await ctx.session.hook("compaction", async (event) => {
      if (event.result) return;
      const started = Date.now();
      const attempts: Attempt[] = [];
      try {
        const context = await readContext(ctx, event.sessionID);
        // The turns OpenCode keeps verbatim are summarized too, so requests can carry only the newest of them.
        const kept = context && maxRecentTokens > 0 ? keptMessages(event.messages, context) : undefined;
        const adapted = kept === undefined ? undefined : adaptKeptMessages(kept);
        const sourceMessages = adapted ? [...event.messages, ...adapted.messages] : event.messages;
        const coverage = kept && coveredRecent(kept);
        const session = await ctx.session.get({ sessionID: event.sessionID });
        const rootDir = session.location.directory || ctx.location.directory;
        const facts = readSessionFacts(sourceMessages, { rootDir });
        if (!facts.transcript.trim()) return;
        const git = await getSessionGitState(rootDir, facts.workDirs);
        const carriedVerified = carriedSubagentsVerified(facts.previousSummary);
        const messageTexts = event.messages.flatMap((message) =>
          message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
        );
        const carried = carriedSubagents(facts.previousSummary);
        const carriedIDs = new Set(carried.map((s) => s.sessionID));
        const liveLaunchedIDs = new Set(
          (context ?? []).flatMap((m) =>
            m.type === "assistant"
              ? m.content.flatMap((p) =>
                  p.type === "tool" && p.name === "subagent" && p.state.status === "completed" && typeof p.state.metadata?.sessionID === "string"
                    ? [p.state.metadata.sessionID]
                    : [],
                )
              : [],
          ),
        );
        let activeSubagents = runningSubagents(
          context ?? [],
          carried,
          carriedVerified ? [] : [facts.transcript, ...messageTexts],
          carriedVerified,
        );
        // Verify carried-only subagent IDs against live session state when available.
        if (activeSubagents.length > 0) {
          const checked = await Promise.all(
            activeSubagents.map(async (sub) => {
              if (!carriedIDs.has(sub.sessionID) || liveLaunchedIDs.has(sub.sessionID)) return sub;
              try {
                const info = await ctx.session.get({ sessionID: sub.sessionID });
                return isSessionFinished(info as { time?: { busy?: number; idle?: number } }) ? undefined : sub;
              } catch {
                return sub;
              }
            }),
          );
          activeSubagents = checked.filter((s): s is NonNullable<typeof s> => s !== undefined);
        }
        const subagentLines = activeSubagents.map(formatSubagent);
        // Stored messages tell the user's own words from injected ones, which share the user role in the request.
        const uninjected = facts.userTexts.filter((text) => !text.startsWith("<"));
        const typed = context ? context.flatMap((message) => (message.type === "user" ? [message.text] : [])) : uninjected;
        const userMessages = mergeUserMessages(carriedUserMessages(facts.previousSummary), facts.recentUserTexts, typed);
        const stateArgs = {
          userMessages: formatUserMessages(userMessages, maxUserMessageTokens),
          userTexts: [...userMessages, ...uninjected],
          backgroundProcesses: shells.running(event.sessionID),
          runningSubagents: subagentLines,
          subagentsVerified: context !== undefined,
          // The cached path sees every stored message; the stateless path only what could be adapted.
          recentCoverage: adapted?.complete ? coverage : undefined,
          cachedRecentCoverage: coverage,
          rootDir: git.rootDir || rootDir,
        };
        const checkpoint = buildCheckpoint(facts, git, stateArgs);
        const currentModelKey = modelKey(event.model);
        const modelLimits = cacheReuse ? await limits.get(currentModelKey).catch(() => undefined) : undefined;
        const plan = cacheReusePlan({
          enabled: cacheReuse,
          circuitOpen: cache.isCircuitOpen(currentModelKey),
          model: event.model,
          context,
          step: cache.get(event.sessionID),
          limits: modelLimits,
          prompt: checkpoint.cachedPrompt,
          now: Date.now(),
        });
        const skipped = typeof plan === "string" ? ` cache-reuse-skipped=${plan}` : "";
        type GenerateResult = { text: string; tokens?: GenerationTokenStats & { output?: number }; cost?: number };
        let prefixRestored = false;
        const attempt = async (
          mode: Mode,
          model: ModelRef,
          prompt: string,
          activeCheckpoint: Pick<typeof checkpoint, "protectedFacts" | "appendix" | "cachedAppendix">,
          generate: () => Promise<GenerateResult>,
        ): Promise<"ok" | "overflow" | "fail"> => {
          const start = Date.now();
          const label = modelLabel(model);
          try {
            const result = await generate();
            const { text, tokens, cost } = result;
            const ratio = mode === "cached" ? cache.recordGeneration(modelKey(model), tokens) : cacheHitRatio(tokens).ratio;
            const outcome = isCompleteSummary(stripAppendedState(text)) ? "ok" : text.trim() ? "incomplete" : "empty";
            attempts.push({ mode, model: label, ms: Date.now() - start, outcome });
            if (outcome !== "ok") return "fail";
            const summary = completeSummary(text, {
              protectedFacts: activeCheckpoint.protectedFacts,
              appendix: mode === "cached" ? activeCheckpoint.cachedAppendix : activeCheckpoint.appendix,
            });
            const durationMs = Date.now() - started;
            const tokenMeta = tokens
              ? {
                  input: tokens.input ?? 0,
                  output: tokens.output ?? 0,
                  cacheRead: tokens.cache?.read ?? 0,
                  cacheWrite: tokens.cache?.write ?? 0,
                  ...(ratio !== undefined ? { cacheHitRatio: Number(ratio.toFixed(3)) } : {}),
                  ...(typeof cost === "number" ? { cost } : {}),
                }
              : undefined;
            event.result = {
              summary,
              metadata: {
                smartCompaction: {
                  mode,
                  model: label,
                  durationMs,
                  summaryChars: summary.length,
                  promptChars: prompt.length,
                  ...(tokenMeta ? { tokens: tokenMeta } : {}),
                  ...(mode === "cached" && prefixRestored ? { prefixRestored } : {}),
                  ...(typeof plan === "string" ? { cacheSkipped: plan } : {}),
                  attempts,
                },
              },
            };
            const hitInfo = ratio !== undefined ? ` cacheHit=${Math.round(ratio * 100)}%` : "";
            console.info(
              `[${PLUGIN_ID}] checkpoint: mode=${mode} model=${label} attempts=${attempts.length} ${(durationMs / 1_000).toFixed(1)}s summary=${summary.length} chars${hitInfo}${skipped}`,
            );
            return "ok";
          } catch (error) {
            attempts.push({ mode, model: label, ms: Date.now() - start, outcome: errorMessage(error) });
            if (isFatalGenerationError(error)) throw error;
            return isContextOverflowError(error) ? "overflow" : "fail";
          }
        };
        if (typeof plan !== "string") {
          const cachedOutcome = await attempt("cached", event.model, checkpoint.cachedPrompt, checkpoint, async () => {
            const request: { maxTokens: number; prompt: string; model: string; prefixRestored?: boolean } = {
              maxTokens: plan.maxTokens,
              prompt: checkpoint.cachedPrompt,
              model: modelLabel(event.model),
            };
            inFlight.set(event.sessionID, request);
            try {
              return (await ctx.session.generate({ sessionID: event.sessionID, prompt: checkpoint.cachedPrompt })) as GenerateResult;
            } finally {
              prefixRestored = request.prefixRestored === true;
              if (inFlight.get(event.sessionID) === request) inFlight.delete(event.sessionID);
            }
          });
          if (cachedOutcome === "ok") return;
        }
        const generateText =
          (ctx as { experimental?: { generate?: { text: typeof ctx.generate.text } } }).experimental?.generate?.text ??
          ctx.generate.text;
        let compactCheckpoint: typeof checkpoint | undefined;
        for (const model of summaryModels(event.model, session.model)) {
          const res = await attempt("stateless", model, checkpoint.prompt, checkpoint, () =>
            generateText({ prompt: checkpoint.prompt, model }),
          );
          if (res === "ok") return;
          if (res === "overflow") {
            compactCheckpoint ??= buildCheckpoint(readSessionFacts(sourceMessages, { compact: true, rootDir }), git, stateArgs);
            if ((await attempt("stateless", model, compactCheckpoint.prompt, compactCheckpoint, () =>
              generateText({ prompt: compactCheckpoint!.prompt, model }),
            )) === "ok") {
              return;
            }
          }
        }
        warn(`using OpenCode's compaction: ${attemptList(attempts)}${skipped}`);
      } catch (error) {
        warn(`using OpenCode's compaction: ${attemptList(attempts) || errorMessage(error)}`);
      }
    });

    if (maxRecentTokens > 0) {
      await ctx.session.hook("context", (event) => {
        trimRecentContext(event.messages, maxRecentTokens);
      });
    }
    if (maxRecentTokens > 0 || cacheReuse) {
      await ctx.session.hook("generate", (event) => {
        if (maxRecentTokens > 0) trimRecentContext(event.messages, maxRecentTokens);
        const request = inFlight.get(event.sessionID);
        const last = event.messages.at(-1);
        const part = last?.content[0];
        if (!request || last?.role !== "user" || last.content.length !== 1 || part?.type !== "text" || part.text !== request.prompt) return;
        if (modelLabel(event.model) !== request.model) throw new Error("session model changed since the cached-path check");
        event.options.maxTokens = Math.min(event.options.maxTokens ?? request.maxTokens, request.maxTokens);
      });
    }

    if (cacheReuse) {
      // Runs on the finished request, after every plugin's `context` and `generate` changes.
      const matchPrefix = (event: { sessionID: string; model: ModelRef; kind: string }, text: string): string | undefined => {
        if (event.kind === "primary") prefixes.remember(event.sessionID, modelLabel(event.model), text);
        const request = event.kind === "generate" ? inFlight.get(event.sessionID) : undefined;
        if (!request) return undefined;
        const restored = prefixes.restore(event.sessionID, modelLabel(event.model), text, request.prompt);
        if (restored !== undefined) request.prefixRestored = true;
        return restored;
      };
      await ctx.session.hook("http.request", async (event) => {
        if (event.kind !== "primary" && !(event.kind === "generate" && inFlight.has(event.sessionID))) return;
        try {
          const restored = matchPrefix(event, await event.request.clone().text());
          if (restored === undefined) return;
          const headers = new Headers(event.request.headers);
          headers.delete("content-length");
          event.request = new Request(event.request, { headers, body: restored });
        } catch (error) {
          warn(`request prefix left as is: ${errorMessage(error)}`);
        }
      });
      await ctx.session.hook("experimental.ws.send", (event) => {
        event.frame = matchPrefix(event, event.frame) ?? event.frame;
      });
    }

    const threshold = readThresholdConfig(ctx.options);
    return subscribe(
      ctx,
      [
        shells.handle,
        cache.handle,
        (event) => {
          if (event.type === "session.deleted") prefixes.delete(event.data.sessionID);
        },
        threshold ? createThresholdWatcher(ctx, threshold, warn, limits) : limits.handle,
      ],
      warn,
    );
  },
} satisfies Plugin.Plugin;
