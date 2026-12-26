import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { buildCheckpoint, completeSummary, isCompleteSummary, RETAINED_IDENTIFIERS_HEADING, semanticSummary, stripAppendedState } from "../src/checkpoint.ts";
import { cacheReusePlan, createCacheTracker } from "../src/cache.ts";
import { createModelLimits } from "../src/model-limits.ts";
import { getGitEngineeringState, getSessionGitState } from "../src/git-state.ts";
import { commandDirectories, coveredChars, markedCoverage, parseCheckpoint, readSessionFacts, recentDigest } from "../src/session.ts";
import { extractProtectedFacts, formatFileOperationsXml, LONG_SUMMARY_NUDGE } from "../src/prompt.ts";
import { createPrefixStore } from "../src/prefix.ts";
import { adaptKeptMessages, boundRecent, coveredRecent, DEFAULT_MAX_RECENT_TOKENS, keptMessages, RECENT_OMITTED_NOTE, shortenToolSections, trimRecentContext } from "../src/recent.ts";
import { carriedSubagents, carriedSubagentsVerified, extractCompletedSubagentIDs, formatSubagent, isSessionFinished, runningSubagents } from "../src/subagents.ts";
import plugin, { isFatalGenerationError } from "../src/index.ts";
import { carriedUserMessages, formatUserMessages, mergeUserMessages } from "../src/user-messages.ts";
import { createThresholdWatcher } from "../src/threshold.ts";

const SHA = "1234567890abcdef1234567890abcdef12345678";
const noGit = { available: false, files: [], patch: "", lockfilesAndGeneratedAssets: [] };
const open = (name: string) => `<${name}>`;
const close = (name: string) => `</${name}>`;
const TOUCHED = "touched-files";
/** Coverage of a whole recent context. */
const covers = (recent: string) => ({ chars: recent.length, digest: recentDigest(recent) });
const summarizesRecent = (summary: string | undefined) => markedCoverage(summary) !== undefined;

type Messages = Parameters<typeof readSessionFacts>[0];
type Message = Messages[number];
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const call = (id: string, name: string, input: Record<string, unknown>) => ({
  role: "assistant",
  content: [{ type: "tool-call", id, name, input }],
});
const result = (id: string, name: string, value: string, type = "text") => ({
  role: "tool",
  content: [{ type: "tool-result", id, name, result: { type, value } }],
});
const checkpointMessage = (summary: string, recent?: string) =>
  user(
    [
      open("conversation-checkpoint"),
      "The following is a summary and serialized record of earlier conversation.",
      "",
      `${open("summary")}\n${summary}\n${close("summary")}`,
      ...(recent ? ["", `${open("recent-context")}\n${recent}\n${close("recent-context")}`] : []),
      close("conversation-checkpoint"),
    ].join("\n"),
  );

test("session facts keep user words, the previous checkpoint, files touched by tools, and a bounded transcript", () => {
  const previous = `latest checkpoint\n\n${open("read-files")}\n/repo/old-read.ts\n${close("read-files")}\n\n${open(TOUCHED)}\n/repo/old &amp; edited.ts\n${close(TOUCHED)}`;
  const recent = [
    "[User]: Keep 10.0.0.9 reachable",
    '[Assistant tool call]: edit({"path":"/repo/recent.ts","oldString":"a","newString":"b"})',
    "[Tool result]: ok",
    '[Assistant tool call]: write({"path":"/repo/denied.ts","content":"x"})',
    "[Tool error]: denied",
    "[Assistant]: Checked 10.0.0.10",
  ].join("\n");
  const failure = `${"setup\n".repeat(1_000)}FATAL: the real error`;
  const facts = readSessionFacts([
    checkpointMessage(previous, recent),
    user(`Deploy ${SHA} to https://example.com/api`),
    call("1", "read", { path: "/repo/src/a.ts" }),
    result("1", "read", "x".repeat(5_000)),
    call("2", "read", { path: "/repo/src/b.ts" }),
    call("3", "edit", { path: "/repo/src/b.ts", newString: "y".repeat(5_000) }),
    call("4", "write", { path: "/repo/src/c.ts" }),
    result("4", "write", "denied", "error"),
    call("5", "patch", { patchText: "*** Begin Patch\n*** Add File: src/new.ts\n+x\n*** Update File: src/old.ts\n*** Move to: src/moved.ts\n*** End Patch" }),
    result("6", "shell", `\x1b[31m${failure}\x1b[0m`, "error"),
  ] as unknown as Messages);
  assert.deepEqual(facts.userTexts, ["Keep 10.0.0.9 reachable", `Deploy ${SHA} to https://example.com/api`]);
  assert.ok(facts.previousSummary?.startsWith("latest checkpoint"));
  assert.deepEqual(facts.readFiles, ["/repo/old-read.ts", "/repo/src/a.ts"], "read files accumulate across compactions");
  assert.deepEqual(
    facts.modifiedFiles,
    ["/repo/old & edited.ts", "/repo/recent.ts", "/repo/src/b.ts", "src/new.ts", "src/old.ts", "src/moved.ts"],
    "changed files are listed in the order they were last used",
  );
  assert.ok(facts.transcript.startsWith("[User]: Keep 10.0.0.9 reachable\n"), "the verbatim recent context is summarized first");
  assert.match(facts.transcript, /\[User\]: Deploy/);
  assert.match(facts.transcript, /\[Assistant tool call\]: read\(path="\/repo\/src\/a\.ts"\)/);
  assert.match(facts.transcript, /\[Tool result: read\]: x+\n\n\[\.\.\. \d+ characters omitted/);
  assert.ok(!facts.transcript.includes("y".repeat(1_000)), "large tool arguments are bounded");
  assert.match(facts.transcript, /\[Tool error: write\]: denied/);
  assert.match(facts.transcript, /FATAL: the real error/, "the end of a failed command survives truncation");
  assert.ok(!facts.transcript.includes("\x1b["), "terminal escape sequences are stripped");
  assert.ok(!facts.transcript.includes("latest checkpoint"), "the previous checkpoint is carried separately");
});

test("carried-over file lists keep only the most recently used paths", () => {
  const oldReads = Array.from({ length: 50 }, (_, i) => `/repo/old-${String(i).padStart(2, "0")}.ts`);
  const previous = `latest checkpoint\n\n${open("read-files")}\n${oldReads.join("\n")}\n${close("read-files")}`;
  const facts = readSessionFacts([
    checkpointMessage(previous),
    call("1", "read", { path: "/repo/new.ts" }),
    call("2", "read", { path: "/repo/old-00.ts" }),
  ] as unknown as Messages);
  assert.equal(facts.readFiles.length, 20);
  assert.ok(facts.readFiles.includes("/repo/new.ts"), "a newly read file is kept");
  assert.ok(facts.readFiles.includes("/repo/old-00.ts"), "re-reading a file makes it recent again");
  assert.ok(!facts.readFiles.includes("/repo/old-01.ts"), "the oldest carried-over paths are dropped");

  // A second compaction evicts by recency, not by name: old-00.ts was used last before it, so it outlives new.ts.
  const appendix = buildCheckpoint(facts, noGit).appendix;
  const next = readSessionFacts([
    checkpointMessage(`latest checkpoint${appendix}`),
    ...Array.from({ length: 19 }, (_, i) => call(`n${i}`, "read", { path: `/repo/a-${String(i).padStart(2, "0")}.ts` })),
  ] as unknown as Messages);
  assert.deepEqual(next.readFiles.slice(0, 1), ["/repo/old-00.ts"], "the most recently used carried path survives");
  assert.ok(!next.readFiles.includes("/repo/new.ts"), "an older path is evicted even though it sorts first");

  const touched = readSessionFacts([
    call("r", "read", { path: "/repo/kept-read.ts" }),
    call("e", "edit", { path: "/repo/kept-read.ts" }),
    ...Array.from({ length: 60 }, (_, i) => call(`w${i}`, "write", { path: `/repo/w-${i}.ts` })),
    call("r2", "read", { path: "/repo/kept-read.ts" }),
  ] as unknown as Messages);
  assert.equal(touched.modifiedFiles.length, 60);
  assert.ok(!touched.modifiedFiles.includes("/repo/kept-read.ts"));
  assert.ok(touched.readFiles.includes("/repo/kept-read.ts"), "a file evicted from the changed list still shows as read");
});

test("the prompt carries the conversation, previous checkpoint, and protected facts, without regenerated state", () => {
  const previous = `## 1. Primary Goal & Nuanced Intent\n- keep ${SHA}\n\n${open(TOUCHED)}\nold.ts\n${close(TOUCHED)}`;
  const checkpoint = buildCheckpoint(
    {
      userTexts: ["Use https://example.com/v1 and 10.0.0.5"],
      previousSummary: previous,
      readFiles: [],
      modifiedFiles: ["src/x.ts"],
      transcript: "[User]: Use https://example.com/v1 and 10.0.0.5",
    },
    noGit,
  );
  assert.match(checkpoint.prompt, /high-fidelity context continuity synthesizer/);
  assert.ok(checkpoint.prompt.includes(`${open("conversation")}\n[User]: Use https://example.com/v1`));
  assert.ok(checkpoint.prompt.includes(`${open("previous-summary")}\n## 1. Primary Goal`));
  assert.doesNotMatch(checkpoint.prompt, /old\.ts/, "regenerated state is not fed back");
  assert.ok(checkpoint.prompt.includes(`The ${open("conversation")} tags above contain NEW conversation turns`));
  assert.deepEqual(checkpoint.protectedFacts.sort(), ["10.0.0.5", SHA, "https://example.com/v1"].sort());
  assert.ok(checkpoint.appendix.includes(`${open(TOUCHED)}\nsrc/x.ts\n${close(TOUCHED)}`));
  assert.ok(checkpoint.appendix.includes("<uncommitted-state-unavailable"));

  const first = buildCheckpoint({ userTexts: ["start"], readFiles: [], modifiedFiles: [], transcript: "[User]: start" }, noGit);
  assert.ok(first.prompt.includes(`in the ${open("conversation")} tags above`));
  assert.ok(!first.prompt.includes(open("previous-summary")));
  const unavailable = buildCheckpoint({
    userTexts: [], readFiles: [], modifiedFiles: [], transcript: "[User]: Next",
    previousSummary: `Keep https://goal.example.com\n\n<uncommitted-state-unavailable />\nhttps://state-only.example.com`,
  }, noGit);
  assert.deepEqual(unavailable.protectedFacts, ["https://goal.example.com"], "identifier extraction uses the caller's semantic summary");
});

test("a finished summary gets dropped identifiers back verbatim and the exact file state", () => {
  const appendix = `\n\n${open(TOUCHED)}\na.ts\n${close(TOUCHED)}`;
  const done = completeSummary("## 1. Primary Goal\nwork on kept\n", { protectedFacts: [SHA, "kept"], appendix });
  assert.ok(done.includes(`${RETAINED_IDENTIFIERS_HEADING}\n- ${SHA}\n\n${open(TOUCHED)}`));
  assert.ok(!done.includes("- kept"), "facts already present are not repeated");
  assert.equal(semanticSummary(done).includes(open(TOUCHED)), false);
  assert.equal(completeSummary(`has ${SHA}`, { protectedFacts: [SHA], appendix: "" }), `has ${SHA}`);
});

test("completion replaces every reserved state block before restoring protected facts", () => {
  const tags = ["read-files", "touched-files", "uncommitted-dirty-files", "modified-lockfiles-and-assets", "active-background-processes", "running-subagents", "uncommitted-diff", "uncommitted-state-unavailable", "recent-context-summarized"];
  const appendix = formatFileOperationsXml({
    readFiles: ["ours-read.ts"], touchedModifiedFiles: ["ours-touch.ts"], activeDirtyFiles: ["ours-dirty.ts"],
    lockfilesAndGeneratedAssets: ["ours.lock"], activeBackgroundProcesses: ["ours-shell"], runningSubagents: ["ses_ours: ours"],
    dirtyPatch: "ours-diff", dirtyStateAvailable: false, recentCoverage: covers("x"),
  });
  const copied = tags.map((tag, index) => index % 2
    ? `<${tag}>copied ${SHA}</${tag}>`
    : `<${tag}>\ncopied ${SHA}\n  </${tag}>`).join("\n\n\n\n");
  const text = `Summary\n\n${copied}\n\n<uncommitted-state-unavailable reason="copied"/>\n<read-files>copied first line\nmore copied\n</read-files>\n\nStill working.\n\n\n\n`;
  const done = completeSummary(text, { protectedFacts: [SHA], appendix });
  assert.doesNotMatch(done, /copied|\n\n\n/);
  assert.ok(done.includes(`${RETAINED_IDENTIFIERS_HEADING}\n- ${SHA}`), "facts inside discarded blocks are restored after stripping");
  assert.ok(done.endsWith(appendix));
  for (const tag of tags) assert.equal(done.match(new RegExp(`<${tag}(?=[\\s/>])`, "g"))?.length, 1, `${tag} appears only in our appendix`);
  const noCoverage = completeSummary("Summary\n<recent-context-summarized>copied</recent-context-summarized>", { protectedFacts: [], appendix: "" });
  assert.doesNotMatch(noCoverage, /recent-context-summarized/, "a model cannot grant coverage when our appendix does not");
  assert.equal(completeSummary("Summary\r\n<read-files>\r\ncopied\r\n</read-files>\r\nEnd", { protectedFacts: [], appendix: "" }).includes("copied"), false);
});

test("completion preserves fenced examples, inline mentions, and incomplete or unrelated tags", () => {
  for (const fence of ["```xml", "~~~~xml"]) {
    const end = fence.startsWith("`") ? "````" : "~~~~~";
    const example = `${fence}\n<read-files>\nexample.ts\n\n\n\n</read-files>\n<recent-context-summarized>example</recent-context-summarized>\n${end}`;
    const inline = "Mention <touched-files>inline.ts</touched-files> here.";
    const unfinished = "<uncommitted-diff>\nNo closing tag";
    const unrelated = "<read-files-extra>not reserved</read-files-extra>";
    const done = completeSummary(`${example}\n\n${inline}\n${unrelated}\n${unfinished}`, { protectedFacts: [], appendix: "" });
    for (const kept of [example, inline, unfinished, unrelated]) assert.ok(done.includes(kept));
  }
});

test("completion closes unterminated backtick and tilde fences before appending state", () => {
  const marker = formatFileOperationsXml({ recentCoverage: covers("x") });
  for (const fence of ["```", "````", "~~~~"]) {
    const text = `Summary\n\n${fence}xml${marker}`;
    assert.equal(stripAppendedState(text), `${text}\n${fence}`, "the original fence length and character close the example");
    const withoutAppendix = completeSummary(text, { protectedFacts: [], appendix: "" });
    assert.equal(withoutAppendix, `${text}\n${fence}`);
    assert.equal(summarizesRecent(withoutAppendix), false, "a copied marker in an open fence cannot become the final block");
    const withAppendix = completeSummary(text, { protectedFacts: [], appendix: marker });
    assert.equal(withAppendix, `${text}\n${fence}${marker}`, "our appendix is outside the repaired fence");
    assert.equal(summarizesRecent(withAppendix), true);
  }
});

test("completion preserves space- and tab-indented reserved-tag code examples", () => {
  for (const indent of ["    ", "\t"]) {
    const example = `${indent}<read-files>\n${indent}example.ts\n${indent}</read-files>`;
    const text = `Summary\n\n${example}\n\nStill working.`;
    assert.equal(stripAppendedState(text), text);
    assert.equal(completeSummary(text, { protectedFacts: [], appendix: "" }), text);
  }
});

test("cached prompts share retention and format without repeating the session transcript", () => {
  for (const previousSummary of [undefined, "previous semantic text"]) {
    const checkpoint = buildCheckpoint({
      previousSummary, userTexts: [`Ship ${SHA}`], transcript: "unique live transcript text", readFiles: [], modifiedFiles: [],
    }, noGit, { cachedRecentCoverage: covers("x") });
    assert.match(checkpoint.cachedPrompt, /ENTIRE conversation above, including the most recent turns/);
    assert.match(checkpoint.cachedPrompt, /Stop working on the task, do not call tools/);
    assert.match(checkpoint.cachedPrompt, /recent-context-summarized marker.*must not be copied/);
    assert.ok(checkpoint.cachedPrompt.includes(`<protected-facts>\n${SHA}\n</protected-facts>`));
    assert.doesNotMatch(checkpoint.cachedPrompt, /unique live transcript text|previous semantic text|<conversation>|<previous-summary>/);
    assert.ok(isCompleteSummary(checkpoint.cachedPrompt.slice(checkpoint.cachedPrompt.indexOf("## 1."))), "the same six-section format is requested");
    if (previousSummary) {
      assert.match(checkpoint.cachedPrompt, /previous checkpoint is the <conversation-checkpoint> at the start/);
      assert.match(checkpoint.cachedPrompt, /HIERARCHICAL RETENTION RULES/);
      assert.match(checkpoint.cachedPrompt, /length of <conversation-checkpoint>/);
    }
    assert.equal(summarizesRecent(`summary${checkpoint.appendix}`), false);
    assert.equal(summarizesRecent(`summary${checkpoint.cachedAppendix}`), true);
  }
});

test("dirty-file and generated-asset appendices are bounded with explicit omission counts", () => {
  const files = Array.from({ length: 75 }, (_, i) => `dist/file-${String(i).padStart(2, "0")}.js`);
  const block = formatFileOperationsXml({ activeDirtyFiles: [...files].reverse(), lockfilesAndGeneratedAssets: files });
  for (const tag of ["uncommitted-dirty-files", "modified-lockfiles-and-assets"]) {
    assert.ok(block.includes(`${open(tag)}\n${files.slice(0, 60).join("\n")}\n… 15 more omitted\n${close(tag)}`));
  }
  assert.ok(!block.includes(files[60]!));
  const exact = formatFileOperationsXml({ activeDirtyFiles: files.slice(0, 60), lockfilesAndGeneratedAssets: files.slice(0, 60) });
  assert.ok(!exact.includes("omitted"), "a list that fits has no omission note");
});

test("protected URLs retain balanced parentheses through extraction and restoration", () => {
  const url = "https://en.wikipedia.org/wiki/Function_(mathematics)";
  const nested = "https://example.com/a_(b_(c))";
  assert.deepEqual(extractProtectedFacts([`Read [function](${url}), (${url}). Also ${nested}!`]), [url, nested]);
  assert.deepEqual(extractProtectedFacts(["See https://example.com/path)."]), ["https://example.com/path"]);
  const checkpoint = buildCheckpoint({ userTexts: [`Read ${url}`], readFiles: [], modifiedFiles: [], transcript: "[User]: Read it" }, noGit);
  assert.ok(completeSummary("Summary", checkpoint).includes(`- ${url}\n`));
  const carried = buildCheckpoint({ userTexts: [], previousSummary: `Keep ${url}`, readFiles: [], modifiedFiles: [], transcript: "[User]: Next" }, noGit);
  assert.deepEqual(carried.protectedFacts, [url]);
});

test("protected URLs stop at unmatched markdown closers before emphasis", () => {
  const wikipedia = "https://en.wikipedia.org/wiki/Function_(mathematics)";
  for (const [source, expected] of [
    ["**[docs](https://example.com)**", "https://example.com"],
    ["[x](https://a.b/c)", "https://a.b/c"],
    [wikipedia, wikipedia],
    [`See ${wikipedia}).`, wikipedia],
  ]) {
    assert.deepEqual(extractProtectedFacts([source!]), [expected]);
    const checkpoint = buildCheckpoint({ userTexts: [source!], readFiles: [], modifiedFiles: [], transcript: "[User]: Read the docs" }, noGit);
    assert.ok(completeSummary("Summary", checkpoint).includes(`- ${expected}\n`), "restoration keeps only the exact URL");
  }
});

test("git state covers tracked diffs and bounded untracked previews, never following symlinks", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "osc-git-"));
  const outside = path.join(os.tmpdir(), `osc-secret-${process.pid}.txt`);
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "Test");
    fs.writeFileSync(path.join(root, "tracked.ts"), "export const v = 1;\n");
    git("add", "tracked.ts");
    git("commit", "-qm", "init");
    assert.equal((await getGitEngineeringState(root)).patch, "", "a clean worktree gets no empty diff block");
    fs.writeFileSync(path.join(root, "tracked.ts"), "export const v = 2;\n");
    fs.writeFileSync(path.join(root, "fresh.ts"), "export const fresh = true;\n");
    fs.writeFileSync(outside, "OUTSIDE-SECRET\n");
    fs.symlinkSync(outside, path.join(root, "link.txt"));
    const state = await getGitEngineeringState(root);
    assert.equal(state.available, true);
    assert.ok(state.patch.includes("export const v = 2"));
    assert.ok(state.patch.includes("export const fresh = true"));
    assert.ok(!state.patch.includes("OUTSIDE-SECRET"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
  assert.equal((await getGitEngineeringState(os.tmpdir())).available, false);
});

test("an oversized tracked diff keeps the status inventory and generated-file list", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "osc-large-diff-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    fs.writeFileSync(path.join(root, "large.ts"), "before\n");
    fs.writeFileSync(path.join(root, "bun.lock"), "before\n");
    git("add", ".");
    git("-c", "user.email=t@example.com", "-c", "user.name=Test", "commit", "-qm", "init");
    fs.writeFileSync(path.join(root, "large.ts"), "export const large = true;\n".repeat(100_000));
    fs.writeFileSync(path.join(root, "bun.lock"), "after\n");
    fs.writeFileSync(path.join(root, "fresh.ts"), "export const fresh = true;\n");
    assert.throws(() => execFileSync("git", ["diff", "--", "large.ts"], { cwd: root, maxBuffer: 2 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }), /ENOBUFS/, "the fixture actually exceeds the git output limit");
    const state = await getGitEngineeringState(root);
    assert.equal(state.available, true);
    assert.deepEqual(state.files.map((file) => file.path).sort(), ["bun.lock", "fresh.ts", "large.ts"]);
    assert.deepEqual(state.lockfilesAndGeneratedAssets, ["bun.lock"]);
    assert.match(state.patch, /Patch.*(?:unavailable|omitted).*output/i);
    assert.ok(state.patch.includes("export const fresh = true"), "a failed tracked diff does not discard untracked previews");
    assert.ok(state.patch.length <= 16_000, "the failure notice and patch stay bounded");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const launch = (sessionID: string, agent: string, description: string, status = "running") => ({
  type: "assistant",
  content: [
    {
      type: "tool",
      name: "subagent",
      state: { status: "completed", input: { agent, description, prompt: "..." }, content: [{ type: "text", text: "..." }], metadata: { sessionID, status } },
    },
  ],
});
const reported = (childID: string, state = "completed") => ({
  type: "synthetic",
  text: `<subagent sessionID="${childID}" state="${state}">done</subagent>`,
  metadata: { source: "subagent", childID, state },
});

test("running subagents are background launches that have not reported back, carried across compactions", () => {
  const previous = `summary\n\n${open("running-subagents")}\nBackground subagents still running.\nses_old (general): Mine the logs\nses_early: Earlier job\n${close("running-subagents")}`;
  const carried = carriedSubagents(previous);
  assert.equal(carriedSubagentsVerified(previous), true);
  assert.equal(carriedSubagentsVerified(undefined), true);
  assert.deepEqual(carried, [
    { sessionID: "ses_old", agent: "general", description: "Mine the logs" },
    { sessionID: "ses_early", agent: undefined, description: "Earlier job" },
  ]);
  const running = runningSubagents(
    [
      launch("ses_a", "worker", "Write docs"),
      launch("ses_fg", "explore", "Map code", "completed"),
      launch("ses_b", "reviewer", "Review"),
      reported("ses_a"),
      reported("ses_early", "error"),
      { type: "user", text: "keep going" },
    ] as never,
    carried,
  );
  assert.deepEqual(
    running.map((subagent) => subagent.sessionID),
    ["ses_old", "ses_b"],
    "finished, failed, and foreground subagents are left out",
  );
  const awkward = { sessionID: "ses_x1", agent: "worker (fast)", description: "Fix <a> & b\nses_phantom (x): no" };
  const block = formatFileOperationsXml({ runningSubagents: [formatSubagent(awkward)] });
  assert.equal(carriedSubagentsVerified(`summary${block}`), true);
  const unverified = formatFileOperationsXml({ runningSubagents: [formatSubagent(awkward)], subagentsVerified: false });
  assert.equal(carriedSubagentsVerified(`summary${unverified}`), false);
  assert.deepEqual(carriedSubagents(`summary${block}`), [
    { sessionID: "ses_x1", agent: "worker fast", description: "Fix <a> & b ses_phantom (x): no" },
  ], "labels survive the appendix round trip as one line each");
  assert.deepEqual(runningSubagents([launch("ses_a", "worker", "Again"), reported("ses_a"), launch("ses_a", "worker", "Follow-up")] as never), [
    { sessionID: "ses_a", agent: "worker", description: "Follow-up" },
  ], "a resumed subagent is running again until its next report");
});

test("completed foreground results remove carried and running subagents", () => {
  const carried = [{ sessionID: "ses_carried", agent: "worker", description: "Earlier work" }];
  assert.deepEqual(runningSubagents([
    launch("ses_carried", "worker", "Finished", "completed"),
    launch("ses_running", "worker", "Start"),
    launch("ses_running", "worker", "Finished", "completed"),
    launch("ses_untouched", "worker", "Keep running"),
    launch("ses_untouched", "worker", "Unverified status", "cancelled"),
  ] as never, carried), [{ sessionID: "ses_untouched", agent: "worker", description: "Keep running" }]);
});

test("rendered checkpoint completion reports reconcile only unverified carried IDs", () => {
  const carried = [{ sessionID: "ses_carried", agent: "worker", description: "Earlier work" }];
  for (const state of ["completed", "error", "cancelled"]) {
    const report = reported("ses_carried", state).text;
    assert.deepEqual(runningSubagents([], carried, [`Checkpoint\n${report}`], false), []);
    assert.deepEqual(runningSubagents([], carried, [`Checkpoint\n${report}`], true), carried);
    for (const field of ["summary", "recent"]) {
      const checkpoint = [{ type: "compaction", status: "completed", summary: "", recent: "", [field]: report }];
      assert.deepEqual(runningSubagents(checkpoint as never, carried, [], false), []);
      assert.deepEqual(runningSubagents(checkpoint as never, carried, [], true), carried);
    }
    const checkpoint21 = [{ type: "compaction", status: "completed", summary: "", metadata: { keepID: "msg_1", recent: report } }];
    assert.deepEqual(runningSubagents(checkpoint21 as never, carried, [], false), [], "OpenCode 2.1 keeps recent text in metadata");
    assert.deepEqual(runningSubagents([{ type: "compaction", status: "completed", summary: "" }] as never, carried, [], false), carried);
    assert.deepEqual(runningSubagents([{ type: "synthetic", text: report }] as never, carried), [], "newer synthetic text still ends a verified carried entry");
    assert.deepEqual(runningSubagents([launch("ses_carried", "worker", "Resumed")] as never, carried, [report], false), [
      { sessionID: "ses_carried", agent: "worker", description: "Resumed" },
    ], "a newer launch can resume a child after its older report");
  }
  assert.deepEqual(runningSubagents([], carried, ['<subagent sessionID="ses_carried" state="running">'], false), carried);
});

type CompactionHook = (event: Record<string, unknown>) => Promise<void>;
type Generate = (input: { prompt: string; model: unknown }) => Promise<{ text: string }>;

const SIX_SECTIONS = [
  "## 1. Primary Goal & Nuanced Intent\nship it",
  "## 2. Progress Ledger",
  "## 3. Code Changes & In-Progress Snippets",
  "## 4. Errors, Root Causes & Fixes",
  "## 5. Key Decisions & Hypotheses",
  "## 6. Resume Anchor & Immediate Next Action\nContinue the release.",
].join("\n");

test("summary validation requires ordered line headings outside fences and a resume body", () => {
  assert.equal(isCompleteSummary(SIX_SECTIONS), true);
  assert.equal(isCompleteSummary(SIX_SECTIONS.replace("\nContinue the release.", "")), false, "a cut-off resume heading is incomplete");
  assert.equal(isCompleteSummary(`${SIX_SECTIONS.replace("\nContinue the release.", "")}\n \t\n`), false);
  for (const fence of ["```", "~~~~"]) {
    assert.equal(isCompleteSummary(`${fence}markdown\n${SIX_SECTIONS}\n${fence}`), false, "headings in fenced code are not sections");
    assert.equal(isCompleteSummary(`${fence}markdown\n## 6. Resume Anchor\n${fence}\n${SIX_SECTIONS}`), true, "an example before real headings is ignored");
  }
  assert.equal(isCompleteSummary(SIX_SECTIONS.replace(/^## /gm, "inline ## ")), false, "headings are line anchored");
  assert.equal(isCompleteSummary(SIX_SECTIONS.replace("## 2. Progress Ledger", "## 4. Errors").replace("## 4. Errors, Root Causes & Fixes", "## 2. Progress Ledger")), false, "sections must be in order");
});

test("summary validation ignores inline triple-backtick lines as fence openers", () => {
  assert.equal(isCompleteSummary(`\`\`\`const x = 1\`\`\`\n${SIX_SECTIONS}`), true);
});

test("summary validation accepts heading levels two through four with up to three spaces", () => {
  for (const hashes of ["##", "###", "####"]) {
    for (const indent of ["", " ", "  ", "   "]) {
      assert.equal(isCompleteSummary(SIX_SECTIONS.replace(/^## /gm, `${indent}${hashes}\t`)), true);
    }
  }
});

test("threshold checks discard token usage when compaction changes during a model lookup", async () => {
  for (const outcome of ["started", "ended", "failed"] as const) {
    let resolve!: (value: { data: unknown[] }) => void;
    const promise = new Promise<{ data: unknown[] }>((done) => { resolve = done; });
    const compacted: string[] = [];
    const warnings: string[] = [];
    const handle = createThresholdWatcher({
      model: { list: () => promise },
      location: { directory: "/p" },
      session: { get: async () => ({ location: { directory: "/p" } }), compact: async ({ sessionID }: { sessionID: string }) => { compacted.push(sessionID); } },
    } as never, { mode: "percent", percent: 95, hardLimitTokens: 600_000 }, (warning) => warnings.push(warning));
    const tokens = { input: 99, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    handle({ type: "session.step.started", data: { sessionID: "ses_race", model: { providerID: "p", id: "m" } } } as never);
    handle({ type: "session.step.ended", data: { sessionID: "ses_race", tokens } } as never);
    handle({ type: "session.compaction.started", data: { sessionID: "ses_race" } } as never);
    if (outcome !== "started") handle({ type: `session.compaction.${outcome}`, data: { sessionID: "ses_race" } } as never);
    resolve({ data: [{ providerID: "p", id: "m", limit: { input: 100, context: 100 } }] });
    await new Promise((done) => setImmediate(done));
    assert.deepEqual(compacted, [], `a compaction that ${outcome} invalidates the old step`);
    assert.deepEqual(warnings, []);
    if (outcome === "started") handle({ type: "session.compaction.ended", data: { sessionID: "ses_race" } } as never);
    handle({ type: "session.step.ended", data: { sessionID: "ses_race", tokens } } as never);
    await new Promise((done) => setImmediate(done));
    assert.deepEqual(compacted, outcome === "failed" ? [] : ["ses_race"], "fresh steps still compact unless the last compaction failed");
  }
});

test("a rejected compaction request is not retried on every step", async () => {
  let requests = 0;
  const warnings: string[] = [];
  const handle = createThresholdWatcher({
    model: { list: async () => ({ data: [{ providerID: "p", id: "m", limit: { input: 100, context: 100 } }] }) },
    location: { directory: "/p" },
    session: { get: async () => ({ location: { directory: "/p" } }), compact: async () => { requests++; throw new Error("rejected"); } },
  } as never, { mode: "percent", percent: 95, hardLimitTokens: 600_000 }, (warning) => warnings.push(warning));
  const step = async () => {
    handle({ type: "session.step.started", data: { sessionID: "ses_r", model: { providerID: "p", id: "m" } } } as never);
    handle({ type: "session.step.ended", data: { sessionID: "ses_r", tokens: { input: 99, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } } as never);
    await new Promise((done) => setImmediate(done));
  };
  await step();
  await step();
  assert.equal(requests, 1);
  assert.equal(warnings.length, 1);
  handle({ type: "session.compaction.ended", data: { sessionID: "ses_r" } } as never);
  await step();
  assert.equal(requests, 2, "a later successful compaction re-arms the threshold");
});

test("a failed session lookup is retried on the next step", async () => {
  let lookups = 0;
  let requests = 0;
  const warnings: string[] = [];
  const handle = createThresholdWatcher({
    location: { directory: "/p" },
    model: { list: async () => ({ data: [{ providerID: "p", id: "m", limit: { input: 100, context: 100 } }] }) },
    session: { get: async () => { if (++lookups === 1) throw new Error("offline"); return { location: { directory: "/p" } }; }, compact: async () => { requests++; } },
  } as never, { mode: "percent", percent: 95, hardLimitTokens: 600_000 }, (warning) => warnings.push(warning));
  for (let step = 0; step < 2; step++) {
    handle({ type: "session.step.started", data: { sessionID: "ses_l", model: { providerID: "p", id: "m" } } } as never);
    handle({ type: "session.step.ended", data: { sessionID: "ses_l", tokens: { input: 99, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } } as never);
    await new Promise((done) => setImmediate(done));
  }
  assert.equal(warnings.length, 1);
  assert.equal(requests, 1);
});

test("only the plugin copy for the session's own directory requests compaction, even when another loads late", async () => {
  const requests: string[] = [];
  const copy = (directory: string) => createThresholdWatcher({
    location: { directory },
    model: { list: async () => ({ data: [{ providerID: "p", id: "m", limit: { input: 100, context: 100 } }] }) },
    session: { get: async () => ({ location: { directory: "/own" } }), compact: async () => { requests.push(directory); } },
  } as never, { mode: "percent", percent: 95, hardLimitTokens: 600_000 }, assert.fail);
  const copies = [copy("/own")];
  const send = async (type: string, data: Record<string, unknown> = {}) => {
    for (const handle of copies) handle({ type, data: { sessionID: "ses_m", ...data } } as never);
    await new Promise((done) => setImmediate(done));
  };
  const step = async () => {
    await send("session.step.started", { model: { providerID: "p", id: "m" } });
    await send("session.step.ended", { tokens: { input: 99, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } });
  };
  await step();
  // Another project opens while the request is pending; its copy sees only the next step.
  copies.push(copy("/other"));
  await step();
  assert.deepEqual(requests, ["/own"]);
  await send("session.compaction.started");
  await send("session.compaction.ended");
  await step();
  assert.deepEqual(requests, ["/own", "/own"], "the owner keeps working after a compaction");
});

test("permission, quota, and cancellation messages without a status stop further attempts", () => {
  for (const message of ["Request canceled", "Request cancelled", "Permission denied", "Quota exceeded", "You exceeded your current quota"]) {
    assert.equal(isFatalGenerationError(new Error(message)), true, message);
  }
  for (const message of ["429 rate limited", "server overloaded", "connection reset"]) {
    assert.equal(isFatalGenerationError(new Error(message)), false, message);
  }
});

test("a long file inventory with a diff stat stays inside the diff budget", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "smart-compaction-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "Test");
    const names = Array.from({ length: 70 }, (_, i) => `${"n".repeat(100)}-${String(i).padStart(2, "0")}.ts`);
    for (const name of names) fs.writeFileSync(path.join(root, name), "a\n");
    git("add", ".");
    git("commit", "-qm", "init");
    for (const name of names) fs.writeFileSync(path.join(root, name), "changed line\n".repeat(20));
    const { patch } = await getGitEngineeringState(root);
    assert.ok(patch.includes(names[69]!));
    assert.ok(patch.length <= 8_000, `patch is ${patch.length} characters`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

interface HookFakes {
  sessionModel?: { providerID: string; id: string; variant?: string };
  sessionGenerate?: (input: { sessionID: string; prompt: string }, hooks: Map<string, CompactionHook>) => Promise<{ text: string }>;
  modelList?: () => Promise<{ data: unknown[] }>;
}

async function loadHooks(generate: Generate, events: unknown[] = [], context: unknown[] | Error | (() => unknown[]) = [], options: Record<string, unknown> = {}, fakes: HookFakes = {}) {
  const hooks = new Map<string, CompactionHook>();
  const ctx = {
    location: { directory: os.tmpdir() },
    options: { thresholdMode: "off", ...options },
    event: {
      subscribe: async function* () {
        yield* events;
      },
    },
    session: {
      hook: async (name: string, callback: CompactionHook) => {
        hooks.set(name, callback);
        return { dispose: async () => {} };
      },
      get: async () => ({ location: { directory: os.tmpdir() }, model: fakes.sessionModel ?? { providerID: "cliproxy", id: "factory/claude-sonnet-5-5" } }),
      context: async () => {
        if (context instanceof Error) throw context;
        return typeof context === "function" ? context() : context;
      },
      generate: async (input: { sessionID: string; prompt: string }) => {
        assert.ok(fakes.sessionGenerate, "unexpected session.generate call");
        return fakes.sessionGenerate(input, hooks);
      },
    },
    model: { list: fakes.modelList ?? (async () => ({ data: [] })) },
    generate: { text: generate },
  };
  const stop = await plugin.setup(ctx as never);
  await new Promise((resolve) => setImmediate(resolve));
  if (typeof stop === "function") await stop();
  return hooks;
}

async function load(generate: Generate, events: unknown[] = [], context: unknown[] = []) {
  const hook = (await loadHooks(generate, events, context)).get("compaction");
  assert.ok(hook, "the plugin registers a compaction hook");
  return hook;
}

const compactionEvent = () => ({
  sessionID: "ses_1",
  model: { providerID: "cliproxy", id: "factory/claude-opus-5-5", variant: "high" },
  messages: [user(`Ship ${SHA}`), call("1", "edit", { path: "src/app.ts" })],
  result: undefined as { summary: string; metadata?: { smartCompaction: {
    mode: string; model: string; durationMs: number; summaryChars: number; promptChars: number; cacheSkipped?: string;
    attempts: { mode: string; model: string; ms: number; outcome: string }[];
  } } } | undefined,
});

test("cache eligibility rejects each unsafe or uneconomical path and budgets all context tokens", () => {
  const model = { providerID: "p", id: "m", variant: "high" };
  const measured = {
    id: "measured", type: "assistant", time: { created: 1, completed: 2 }, content: [
      { type: "tool", id: "read", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "r".repeat(100) }] } },
    ],
  };
  const later = { id: "later", type: "user", text: "Continue" };
  const base: Parameters<typeof cacheReusePlan>[0] = {
    enabled: true, model, context: [measured, later] as never, now: 1_000_000, prompt: "123456789",
    step: { model: "p/m#high", startedAt: 999_999, assistantMessageID: "measured", tokens: { input: 20_000, output: 3_000, reasoning: 1_000, cache: { read: 40_000, write: 2_000 } } },
    limits: { context: 100_000, input: 90_000, output: 64_000 },
  };
  const plan = (overrides: Partial<typeof base>) => cacheReusePlan({ ...base, ...overrides });
  // 127 result characters + 46 later-message characters add ceil(173/4) = 44 pending tokens.
  assert.deepEqual(plan({}), { maxTokens: 25_953 }, "all five token counts, 44 pending tokens, ceil(prompt/4), and 8k safety count");
  for (const [overrides, reason] of [
    [{ enabled: false }, "disabled"],
    [{ model: { ...model, providerID: "other" } }, "model-mismatch"],
    [{ model: { ...model, id: "other" } }, "model-mismatch"],
    [{ model: { ...model, variant: undefined } }, "model-mismatch"],
    [{ model: { ...model, variant: "low" } }, "model-mismatch"],
    [{ context: undefined }, "context-unavailable"],
    [{ context: [{ type: "assistant", time: { created: 1 }, content: [] }] }, "incomplete-assistant"],
    [{ context: [{ type: "assistant", time: { completed: 1 } }, { type: "assistant", time: {} }] }, "incomplete-assistant"],
    [{ step: undefined }, "no-recent-step"],
    [{ step: { ...base.step!, model: "p/other#high" } }, "model-mismatch"],
    [{ step: { ...base.step!, startedAt: base.now - 270_000 } }, "cache-expired"],
    [{ step: { ...base.step!, tokens: { ...base.step!.tokens, cache: { read: 0, write: 0 } } } }, "cache-cold"],
    [{ context: [] }, "step-not-in-context"],
    [{ step: { ...base.step!, assistantMessageID: "missing" } }, "step-not-in-context"],
    [{ limits: undefined }, "unknown-model-window"],
    [{ limits: { context: 0, input: 0 } }, "unknown-model-window"],
    [{ limits: { context: 78_142 } }, "insufficient-room"],
  ] as [Partial<typeof base>, string][]) assert.equal(plan(overrides), reason);
  assert.deepEqual(plan({ limits: { context: 78_143 } }), { maxTokens: 4_096 }, "exact minimum room includes the 44 pending tokens");
  assert.deepEqual(plan({ limits: { context: 0, input: 100_000, output: 10_000 } }), { maxTokens: 10_000 }, "input is the fallback window and output is capped");
  assert.deepEqual(plan({ limits: { context: 200_000, output: 0 } }), { maxTokens: 32_000 });
  assert.deepEqual(plan({ limits: { context: 200_000, output: -1 } }), { maxTokens: 32_000 });
  assert.deepEqual(plan({ step: { ...base.step!, startedAt: base.now - 269_999 } }), { maxTokens: 25_953 });
  assert.deepEqual(plan({ context: [{ ...measured, time: { completed: 0 } }, later] as never }), { maxTokens: 25_953 }, "completion is tested for presence, not truthiness");
  assert.deepEqual(plan({ step: { ...base.step!, tokens: { ...base.step!.tokens, cache: { read: 0, write: 42_000 } } } }), { maxTokens: 25_953 }, "cache writes also warm the prefix");
});

test("cache budgeting counts unmeasured tool results, errors, and every message after the measured assistant", () => {
  const measured = {
    id: "measured", type: "assistant", time: { created: 1, completed: 2 }, content: [
      { type: "text", text: "already measured".repeat(20_000) },
      { type: "tool", id: "ok", name: "read", state: { status: "completed", input: { alreadyMeasured: "x".repeat(50_000) }, content: [{ type: "text", text: "r".repeat(1_200) }] } },
      { type: "tool", id: "failed", name: "shell", state: { status: "error", input: {}, content: [{ type: "text", text: "e".repeat(700) }], error: { type: "tool.failed", message: "failure".repeat(100) } } },
      { type: "tool", id: "no-content", name: "shell", state: { status: "error", input: {}, error: { type: "tool.failed", message: "no content" } } },
      { type: "tool", id: "running", name: "shell", state: { status: "running", input: {} } },
    ],
  };
  const base: Parameters<typeof cacheReusePlan>[0] = {
    enabled: true, model: { providerID: "p", id: "m" }, now: 1, prompt: "123456789",
    step: { model: "p/m#", startedAt: 0, assistantMessageID: "measured", tokens: { input: 79_000, output: 0, reasoning: 0, cache: { read: 1_000, write: 0 } } },
    limits: { context: 100_000 },
    context: [
      { id: "before", type: "user", text: "already measured".repeat(20_000) }, measured,
      { id: "after-user", type: "user", text: "u".repeat(1_025) },
      { id: "after-synthetic", type: "synthetic", text: "s".repeat(2_049), metadata: { source: "subagent" } },
    ] as never,
  };
  // Serialized lengths: 1227 + 727 + 735 + 45 + 1068 + 2135 = 5937 chars, or 1485 tokens.
  assert.deepEqual(cacheReusePlan(base), { maxTokens: 10_512 });
  assert.deepEqual(cacheReusePlan({ ...base, context: [{ ...measured, content: [] }] as never }), { maxTokens: 11_997 }, "already-measured history, text, and tool inputs are not counted twice");
  assert.equal(cacheReusePlan({ ...base, context: [{ ...measured, content: [
    { type: "tool", id: "large", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "large".repeat(20_000) }] } },
  ] }] as never }), "insufficient-room", "a large unmeasured tool result can exhaust the context window");
});

test("cache budgeting respects a smaller input limit even when the context window has room", () => {
  const base: Parameters<typeof cacheReusePlan>[0] = {
    enabled: true, model: { providerID: "p", id: "m" }, now: 1, prompt: "123456789",
    step: { model: "p/m#", startedAt: 0, assistantMessageID: "measured", tokens: { input: 79_000, output: 0, reasoning: 0, cache: { read: 1_000, write: 0 } } },
    limits: { context: 200_000, input: 100_000 },
    context: [
      { id: "measured", type: "assistant", time: { completed: 1 }, content: [] },
      { id: "later", type: "user", text: "x".repeat(80_000) },
    ] as never,
  };
  assert.equal(cacheReusePlan(base), "insufficient-room");
  assert.deepEqual(cacheReusePlan({ ...base, limits: { context: 200_000, input: 0 } }), { maxTokens: 32_000 });
  // The later message is 80038 JSON characters: projected + safety = 80000 + 20010 + 3 + 8000.
  assert.deepEqual(cacheReusePlan({ ...base, limits: { context: 200_000, input: 108_013 } }), { maxTokens: 32_000 }, "exact input margin is allowed");
  assert.equal(cacheReusePlan({ ...base, limits: { context: 200_000, input: 108_012 } }), "insufficient-room");
});

test("the cache tracker uses the latest ended step and clears coverage on compaction and deletion", () => {
  const tracker = createCacheTracker();
  const handle = (event: unknown) => tracker.handle(event as never);
  const start = (sessionID: string, id = "m") => handle({ type: "session.step.started", data: { sessionID, model: { providerID: "p", id } } });
  const end = (sessionID: string, read = 10) => handle({ type: "session.step.ended", data: { sessionID, assistantMessageID: `assistant-${sessionID}-${read}`, tokens: { input: 1, output: 2, reasoning: 3, cache: { read, write: 0 } } } });
  const before = Date.now();
  start("one"); start("two", "other"); end("one"); end("two");
  assert.equal(tracker.get("one")?.model, "p/m#");
  assert.equal(tracker.get("two")?.model, "p/other#");
  assert.equal(tracker.get("one")?.assistantMessageID, "assistant-one-10");
  assert.ok(tracker.get("one")!.startedAt >= before && tracker.get("one")!.startedAt <= Date.now());
  end("one", 0);
  assert.equal(tracker.get("one")?.tokens.cache.read, 0, "a newer cold step replaces the old warm one");
  assert.equal(tracker.get("one")?.assistantMessageID, "assistant-one-0");
  handle({ type: "session.compaction.ended", data: { sessionID: "one" } });
  assert.equal(tracker.get("one"), undefined);
  assert.ok(tracker.get("two"), "sessions are isolated");
  handle({ type: "session.deleted", data: { sessionID: "two" } });
  end("two");
  assert.equal(tracker.get("two"), undefined, "deletion clears the remembered model too");
});

test("model limits are cached across threshold and cache-reuse reads, invalidated, and retried after errors", async () => {
  let reads = 0;
  const ctx = {
    model: { list: async () => { reads++; return { data: [{ providerID: "p", id: "m", limit: { context: 100, input: 90, output: 50 } }] }; } },
    session: { compact: async () => {} },
  };
  const limits = createModelLimits(ctx as never);
  const handle = createThresholdWatcher(ctx as never, { mode: "percent", percent: 95, hardLimitTokens: 600_000 }, assert.fail, limits);
  handle({ type: "session.step.started", data: { sessionID: "ses_limits", model: { providerID: "p", id: "m" } } } as never);
  handle({ type: "session.step.ended", data: { sessionID: "ses_limits", tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } } as never);
  assert.equal((await limits.get("p/m"))?.output, 50);
  assert.equal(reads, 1);
  for (const type of ["model.updated", "provider.updated"]) {
    handle({ type } as never);
    await limits.get("p/m");
  }
  assert.equal(reads, 3);
  let failures = 0;
  const retry = createModelLimits({ model: { list: async () => {
    if (++failures === 1) throw new Error("registry offline");
    return { data: [] };
  } } } as never);
  await assert.rejects(retry.get("p/m"), /registry offline/);
  assert.equal(await retry.get("p/m"), undefined);
  assert.equal(failures, 2);
});

const CACHE_MODEL = compactionEvent().model;
const warmSteps = () => [
  { type: "session.step.started", data: { sessionID: "ses_1", model: CACHE_MODEL } },
  { type: "session.step.ended", data: { sessionID: "ses_1", assistantMessageID: "latest", tokens: { input: 5_000, output: 1_000, reasoning: 500, cache: { read: 80_000, write: 1_000 } } } },
];
const cachedFakes: HookFakes = {
  sessionModel: CACHE_MODEL,
  modelList: async () => ({ data: [{ ...CACHE_MODEL, limit: { context: 200_000, input: 100_000, output: 12_000 } }] }),
};
const completedContext = [{ id: "latest", type: "assistant", time: { created: 1, completed: 2 }, content: [{ type: "text", text: "latest session turn" }] }];

test("eligible compaction reuses the session and caps generation only while its own call is in flight", async () => {
  let prompt = "";
  const infos: string[] = [];
  const info = console.info;
  console.info = (message: string) => infos.push(message);
  try {
    const hooks = await loadHooks(async () => assert.fail("stateless generation should not run"), warmSteps(), completedContext, {}, {
      ...cachedFakes,
      sessionGenerate: async (input, registered) => {
        assert.equal(input.sessionID, "ses_1");
        prompt = input.prompt;
        for (const [existing, expected] of [[undefined, 12_000], [8_000, 8_000], [40_000, 12_000]]) {
          const request = { sessionID: "ses_1", model: CACHE_MODEL, messages: [user(input.prompt)], options: { maxTokens: existing, temperature: 0.2 } };
          await registered.get("generate")!(request);
          assert.deepEqual(request.options, { maxTokens: expected, temperature: 0.2 });
        }
        const other = { sessionID: "ses_other", messages: [], options: { maxTokens: 40_000 } };
        await registered.get("generate")!(other);
        assert.equal(other.options.maxTokens, 40_000);
        for (const messages of [[], [user("another generation")], [{ role: "assistant", content: [{ type: "text", text: input.prompt }] }], [user(input.prompt), user("another generation")]]) {
          const unrelated = { sessionID: "ses_1", model: { ...CACHE_MODEL, variant: "different" }, messages, options: { maxTokens: 40_000 } };
          await registered.get("generate")!(unrelated);
          assert.equal(unrelated.options.maxTokens, 40_000, "only our last user prompt is correlated, even in the same session");
        }
        return { text: `${SIX_SECTIONS}\n\n<recent-context-summarized>copied marker</recent-context-summarized>` };
      },
    });
    const outside = () => ({ sessionID: "ses_1", model: CACHE_MODEL, messages: [user(prompt)], options: { maxTokens: 40_000 } });
    const before = outside();
    await hooks.get("generate")!(before);
    assert.equal(before.options.maxTokens, 40_000);
    const event = compactionEvent();
    await hooks.get("compaction")!(event);
    const after = outside();
    await hooks.get("generate")!(after);
    assert.equal(after.options.maxTokens, 40_000);
    assert.ok(event.result);
    assert.equal(summarizesRecent(event.result.summary), false, "no coverage is claimed when the kept turns can't be located");
    assert.doesNotMatch(event.result.summary, /<recent-context-summarized/);
    assert.doesNotMatch(event.result.summary, /copied marker/);
    assert.ok(prompt.includes(SHA));
    assert.doesNotMatch(prompt, /\[User\]: Ship|latest session turn|<conversation>/);
    const diagnostic = event.result.metadata!.smartCompaction;
    assert.equal(diagnostic.mode, "cached");
    assert.equal(diagnostic.model, "cliproxy/factory/claude-opus-5-5#high");
    assert.equal(diagnostic.promptChars, prompt.length);
    assert.equal(diagnostic.summaryChars, event.result.summary.length);
    assert.ok(diagnostic.durationMs >= 0);
    assert.equal(diagnostic.cacheSkipped, undefined);
    assert.deepEqual(diagnostic.attempts.map(({ mode, model, outcome }) => ({ mode, model, outcome })), [{ mode: "cached", model: diagnostic.model, outcome: "ok" }]);
    assert.ok(diagnostic.attempts[0]!.ms >= 0);
    assert.doesNotMatch(JSON.stringify(diagnostic), /Ship|ship it|1234567890abcdef/);
    assert.equal(infos.length, 1);
    assert.match(infos[0]!, /checkpoint: mode=cached model=.* attempts=1 \d+\.\d+s summary=\d+ chars$/);
    assert.doesNotMatch(infos[0]!, /Ship|ship it|1234567890abcdef/);
  } finally {
    console.info = info;
  }
});

test("a correlated generate request on a changed model falls back to stateless with a diagnostic attempt", async () => {
  for (const changed of [{ ...CACHE_MODEL, variant: "low" }, { ...CACHE_MODEL, id: "another" }, { ...CACHE_MODEL, providerID: "another" }]) {
    let stateless = 0;
    const hooks = await loadHooks(async () => { stateless++; return { text: SIX_SECTIONS }; }, warmSteps(), completedContext, {}, {
      ...cachedFakes,
      sessionGenerate: async (input, registered) => {
        await registered.get("generate")!({ sessionID: input.sessionID, model: changed, messages: [user(input.prompt)], options: {} });
        return { text: SIX_SECTIONS };
      },
    });
    const event = compactionEvent();
    await hooks.get("compaction")!(event);
    assert.equal(stateless, 1);
    assert.equal(event.result?.metadata?.smartCompaction.mode, "stateless");
    assert.deepEqual(event.result?.metadata?.smartCompaction.attempts.map(({ mode, outcome }) => ({ mode, outcome })), [
      { mode: "cached", outcome: "session model changed since the cached-path check" },
      { mode: "stateless", outcome: "ok" },
    ]);
  }
});

test("an older cached call finishing does not clear a newer in-flight entry for the same session", async () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  };
  const calls = [
    { started: deferred<string>(), reply: deferred<{ text: string }>() },
    { started: deferred<string>(), reply: deferred<{ text: string }>() },
  ];
  let count = 0;
  const hooks = await loadHooks(async () => assert.fail("overlapping calls should both use the cached path"), warmSteps(), completedContext, {}, {
    ...cachedFakes,
    sessionGenerate: async (input) => {
      const call = calls[count++]!;
      call.started.resolve(input.prompt);
      return call.reply.promise;
    },
  });
  const first = compactionEvent();
  const second = compactionEvent();
  second.messages = [user("Ship https://second.example.com"), call("2", "edit", { path: "src/second.ts" })];
  let firstRun: Promise<void> | undefined;
  let secondRun: Promise<void> | undefined;
  const request = (prompt: string) => ({ sessionID: "ses_1", model: CACHE_MODEL, messages: [user(prompt)], options: { maxTokens: 40_000 } });
  try {
    firstRun = hooks.get("compaction")!(first);
    const firstPrompt = await calls[0]!.started.promise;
    secondRun = hooks.get("compaction")!(second);
    const secondPrompt = await calls[1]!.started.promise;
    assert.notEqual(firstPrompt, secondPrompt);
    const older = request(firstPrompt);
    await hooks.get("generate")!(older);
    assert.equal(older.options.maxTokens, 40_000, "the current entry belongs to the newer prompt");
    calls[0]!.reply.resolve({ text: SIX_SECTIONS });
    await firstRun;
    const newer = request(secondPrompt);
    await hooks.get("generate")!(newer);
    assert.equal(newer.options.maxTokens, 12_000, "the older call's finally must not delete the newer entry");
    calls[1]!.reply.resolve({ text: SIX_SECTIONS });
    await secondRun;
    const after = request(secondPrompt);
    await hooks.get("generate")!(after);
    assert.equal(after.options.maxTokens, 40_000, "the newer call clears its own entry");
    assert.equal(first.result?.metadata?.smartCompaction.mode, "cached");
    assert.equal(second.result?.metadata?.smartCompaction.mode, "cached");
  } finally {
    for (const call of calls) call.reply.resolve({ text: SIX_SECTIONS });
    await Promise.all([firstRun, secondRun]);
  }
});

test("headings inside a removable reserved block are incomplete on both generation paths", async () => {
  const wrapped = `<read-files>\n${SIX_SECTIONS}\n</read-files>`;
  assert.equal(isCompleteSummary(wrapped), true, "the fixture would pass validation without stripping");
  assert.equal(isCompleteSummary(stripAppendedState(wrapped)), false);
  for (const cacheReuse of [true, false]) {
    let stateless = 0;
    const hooks = await loadHooks(async () => {
      stateless++;
      return { text: !cacheReuse && stateless === 1 ? wrapped : SIX_SECTIONS };
    }, warmSteps(), completedContext, { cacheReuse }, { ...cachedFakes, sessionGenerate: async () => ({ text: wrapped }) });
    const event = compactionEvent();
    await hooks.get("compaction")!(event);
    assert.equal(event.result?.metadata?.smartCompaction.mode, "stateless");
    assert.deepEqual(event.result?.metadata?.smartCompaction.attempts.map(({ mode, outcome }) => ({ mode, outcome })), [
      { mode: cacheReuse ? "cached" : "stateless", outcome: "incomplete" },
      { mode: "stateless", outcome: "ok" },
    ]);
    assert.ok(event.result?.summary.startsWith(SIX_SECTIONS));
  }
});

test("cached incomplete, empty, and retryable errors fall back with both attempts and no leaked token cap", async () => {
  for (const [reply, outcome] of [
    ["## 1. Primary Goal\ncut off", "incomplete"],
    [" ", "empty"],
    [new Error("offline"), "offline"],
    [new Error("x".repeat(300)), "x".repeat(200)],
  ] as const) {
    let stateless = 0;
    let cachedPrompt = "";
    const hooks = await loadHooks(async () => { stateless++; return { text: SIX_SECTIONS }; }, warmSteps(), completedContext, {}, {
      ...cachedFakes,
      sessionGenerate: async (input) => { cachedPrompt = input.prompt; if (reply instanceof Error) throw reply; return { text: reply }; },
    });
    const event = compactionEvent();
    await hooks.get("compaction")!(event);
    assert.equal(stateless, 1);
    assert.ok(event.result);
    assert.equal(event.result.metadata!.smartCompaction.mode, "stateless");
    assert.equal(event.result.metadata!.smartCompaction.cacheSkipped, undefined, "the cached path was tried, not skipped");
    assert.deepEqual(event.result.metadata!.smartCompaction.attempts.map(({ mode, outcome }) => ({ mode, outcome })), [
      { mode: "cached", outcome }, { mode: "stateless", outcome: "ok" },
    ]);
    assert.equal(summarizesRecent(event.result.summary), false, "stateless fallback retains its stricter adapted-coverage rule");
    const request = { sessionID: "ses_1", model: CACHE_MODEL, messages: [user(cachedPrompt)], options: { maxTokens: 40_000 } };
    await hooks.get("generate")!(request);
    assert.equal(request.options.maxTokens, 40_000);
  }
});

test("cacheReuse false disables session generation, while maxRecentTokens zero disables coverage and trimming only", async () => {
  for (const cacheReuse of [true, false]) {
    let cached = 0;
    const hooks = await loadHooks(async () => ({ text: SIX_SECTIONS }), warmSteps(), completedContext, { cacheReuse, maxRecentTokens: 0 }, {
      ...cachedFakes, sessionGenerate: async () => { cached++; return { text: SIX_SECTIONS }; },
    });
    const event = compactionEvent();
    await hooks.get("compaction")!(event);
    assert.equal(cached, cacheReuse ? 1 : 0);
    assert.equal(hooks.has("generate"), cacheReuse);
    assert.equal(hooks.has("context"), false);
    assert.equal(summarizesRecent(event.result?.summary), false);
    assert.equal(event.result?.metadata?.smartCompaction.cacheSkipped, cacheReuse ? undefined : "disabled");
  }
  const disabled = await loadHooks(async () => ({ text: SIX_SECTIONS }), warmSteps(), completedContext, { cacheReuse: false }, cachedFakes);
  assert.equal(disabled.has("generate"), true, "trimming still mirrors the context hook when cache reuse is disabled");
});

test("the generate hook trims marked checkpoints exactly like the context hook without changing stored messages", async () => {
  const hooks = await loadHooks(async () => ({ text: SIX_SECTIONS }), [], [], { maxRecentTokens: 75 });
  const long = Array.from({ length: 30 }, (_, i) => `[User]: turn ${i} ${"x".repeat(100)}`).join("\n");
  const original = checkpointMessage(summarized("summary", long), long);
  const unmarked = checkpointMessage("unmarked", long);
  const primary = { messages: [original, unmarked] };
  const generate = { sessionID: "ses_1", messages: [original, unmarked], options: { maxTokens: 42_000 } };
  await hooks.get("context")!(primary);
  await hooks.get("generate")!(generate);
  assert.deepEqual(generate.messages, primary.messages);
  assert.ok(generate.messages[0]!.content[0]!.text.includes(RECENT_OMITTED_NOTE));
  assert.equal(generate.messages[1], unmarked);
  assert.ok(original.content[0]!.text.includes("turn 0"));
  assert.equal(generate.options.maxTokens, 42_000);
});

test("cache guards and fatal errors fail open with concise mode/model/outcome warnings", async () => {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (message: string) => warnings.push(message);
  try {
    for (const [context, events, reason] of [
      [new Error("context offline"), warmSteps(), "context-unavailable"],
      [[{ type: "assistant", time: { created: 1 }, content: [] }], warmSteps(), "incomplete-assistant"],
      [completedContext, [...warmSteps(), { type: "session.compaction.ended", data: { sessionID: "ses_1" } }], "no-recent-step"],
    ] as [unknown[] | Error, unknown[], string][]) {
      const hooks = await loadHooks(async () => ({ text: SIX_SECTIONS }), events, context, {}, cachedFakes);
      const event = compactionEvent();
      await hooks.get("compaction")!(event);
      assert.equal(event.result?.metadata?.smartCompaction.cacheSkipped, reason);
    }
    warnings.length = 0;
    const hooks = await loadHooks(async () => ({ text: "" }), warmSteps(), completedContext, {}, {
      ...cachedFakes, sessionGenerate: async () => ({ text: "partial summary" }),
    });
    const failed = compactionEvent();
    await hooks.get("compaction")!(failed);
    assert.equal(failed.result, undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /cached\/cliproxy\/factory\/claude-opus-5-5#high: incomplete; stateless\/.*#high: empty; stateless\/.*#: empty/);
    assert.doesNotMatch(warnings[0]!, /partial summary/);
    let stateless = 0;
    const fatal = await loadHooks(async () => { stateless++; return { text: SIX_SECTIONS }; }, warmSteps(), completedContext, {}, {
      ...cachedFakes, sessionGenerate: async () => { throw new Error("401 Unauthorized"); },
    });
    const event = compactionEvent();
    await fatal.get("compaction")!(event);
    assert.equal(event.result, undefined);
    assert.equal(stateless, 0);
    assert.match(warnings.at(-1)!, /cached\/.*: 401 Unauthorized/);
    const request = { sessionID: "ses_1", messages: [], options: { maxTokens: 40_000 } };
    await fatal.get("generate")!(request);
    assert.equal(request.options.maxTokens, 40_000);
  } finally {
    console.warn = warn;
  }
});

test("the compaction hook writes the checkpoint with the session's model and completes it", async () => {
  let request: { prompt: string; model: unknown } | undefined;
  const shell = (id: string, sessionID: string) => ({
    type: "shell.created",
    data: { info: { id, status: "running", command: `dev ${id}`, cwd: "/repo", file: `/tmp/${id}.log`, pid: 7, metadata: { sessionID } } },
  });
  const hook = await load(
    async (input) => {
      request = input;
      return { text: SIX_SECTIONS };
    },
    [shell("sh_live", "ses_1"), shell("sh_other", "ses_2"), shell("sh_done", "ses_1"), { type: "shell.exited", data: { id: "sh_done", status: "exited" } }],
    [launch("ses_child", "reviewer", "Review the diff")],
  );
  assert.equal(plugin.id, "opencode-smart-compaction");

  const event = compactionEvent();
  await hook(event);
  assert.deepEqual(request?.model, event.model, "the session's variant is inherited");
  assert.match(request?.prompt ?? "", /## 6\. Resume Anchor/);
  assert.ok(request?.prompt.includes(`[User]: Ship ${SHA}`));
  assert.ok(event.result?.summary.startsWith("## 1. Primary Goal & Nuanced Intent\nship it"));
  assert.ok(event.result?.summary.includes(`- ${SHA}`));
  assert.ok(event.result?.summary.includes(`${open(TOUCHED)}\nsrc/app.ts\n${close(TOUCHED)}`));
  assert.match(event.result?.summary ?? "", /dev sh_live \(shell sh_live, pid 7/, "running background shells are listed");
  assert.doesNotMatch(event.result?.summary ?? "", /sh_other|sh_done/);
  assert.ok(event.result?.summary.includes("\nses_child (reviewer): Review the diff\n"), "running subagents are listed");
});

test("an incomplete summary is retried with default settings, then the session model", async () => {
  const models: unknown[] = [];
  const hook = await load(async (input) => {
    models.push(input.model);
    return { text: models.length < 3 ? "## 1. Primary Goal\ncut off" : SIX_SECTIONS };
  });
  const event = compactionEvent();
  await hook(event);
  assert.deepEqual(models, [
    event.model,
    { providerID: "cliproxy", id: "factory/claude-opus-5-5" },
    { providerID: "cliproxy", id: "factory/claude-sonnet-5-5" },
  ]);
  assert.ok(event.result?.summary.startsWith(SIX_SECTIONS));
});

test("a failed, empty, or incomplete generation leaves OpenCode's own compaction in place", async () => {
  let attempts = 0;
  const failing = await load(async () => {
    attempts++;
    throw new Error("offline");
  });
  const failed = compactionEvent();
  await failing(failed);
  assert.equal(failed.result, undefined);
  assert.equal(attempts, 3, "retryable errors try every model");

  attempts = 0;
  const fatal = await load(async () => {
    attempts++;
    throw new Error("401 Unauthorized");
  });
  await fatal(compactionEvent());
  assert.equal(attempts, 1, "authentication errors stop the retries");

  const empty = await load(async () => ({ text: "  " }));
  const blank = compactionEvent();
  await empty(blank);
  assert.equal(blank.result, undefined);

  const partial = await load(async () => ({ text: "## 1. Primary Goal\ncut off" }));
  const cut = compactionEvent();
  await partial(cut);
  assert.equal(cut.result, undefined);
});
const summarized = (summary: string, recent = "x") => summary + formatFileOperationsXml({ recentCoverage: covers(recent) });
const withID = <T extends object>(id: string, message: T) => ({ id, ...message });

test("coverage requires the exact final emitted marker block after trimming trailing whitespace", () => {
  const real = summarized("summary");
  assert.equal(summarizesRecent(real), true);
  assert.equal(summarizesRecent(`${real}\n \t\r\n`), true);
  assert.equal(summarizesRecent(undefined), false);
  assert.equal(summarizesRecent(`${real}\nMore summary text.`), false, "a mid-summary marker grants no coverage");
  assert.equal(summarizesRecent(`${real}${formatFileOperationsXml({ readFiles: ["later.ts"] })}`), false, "the marker must be the final block");
  assert.equal(summarizesRecent(`summary\n\n${open("recent-context-summarized")}\nnote\n${close("recent-context-summarized")}`), false, "the marker body must match exactly");
  assert.equal(summarizesRecent(real.replace("context below", "context BELOW")), false, "the marker is case-sensitive");
});

test("quoted coverage markers never trim or suppress recent turns without a real final marker", () => {
  const recent = `[User]: ${"unsummarized turn ".repeat(200)}latest`;
  const marker = formatFileOperationsXml({ recentCoverage: covers(recent) });
  const quotes = [
    `Summary\n\n\`\`\`xml${marker}\n\`\`\``,
    `Summary\n\n~~~~xml${marker}\n~~~~`,
    `Summary${marker}\nMore summary text.`,
  ];
  for (const quoted of quotes) {
    assert.equal(summarizesRecent(quoted), false);
    const original = checkpointMessage(quoted, recent);
    const messages = [original] as unknown as Message[];
    assert.equal(trimRecentContext(messages, 75), 0);
    assert.equal(messages[0], original, "uncovered request text is unchanged");
    assert.equal(readSessionFacts([original] as unknown as Messages).transcript, recent, "uncovered recent turns remain in the next compaction transcript");
    const withoutMarker = completeSummary(quoted, { protectedFacts: [], appendix: "" });
    assert.equal(summarizesRecent(withoutMarker), false);
    if (quoted.includes("xml")) assert.equal(withoutMarker, quoted, "fenced examples survive completion verbatim");

    const covered = completeSummary(quoted, { protectedFacts: [], appendix: marker });
    assert.equal(summarizesRecent(covered), true);
    const marked = checkpointMessage(`${covered}\n \t`, recent);
    assert.equal(summarizesRecent(parseCheckpoint(marked.content[0]!.text)?.summary), true, "coverage uses the extracted summary body, not its wrapper");
    const coveredMessages = [marked] as unknown as Message[];
    assert.equal(trimRecentContext(coveredMessages, 75), 1);
    assert.ok((coveredMessages[0] as unknown as typeof marked).content[0]!.text.includes(RECENT_OMITTED_NOTE));
    assert.equal(readSessionFacts([marked] as unknown as Messages).transcript, "", "the same final-marker rule avoids re-summarizing covered recent turns");
    assert.ok(readSessionFacts([marked] as unknown as Messages).userTexts.includes(recent.slice("[User]: ".length).trim()), "covered user facts are still protected");
  }
});

test("the turns OpenCode keeps verbatim are found by ID and read like the summarized ones", () => {
  const summarizedMessages = [withID("m1", user("start")), withID("m2", call("c1", "read", { path: "/repo/a.ts" }))] as unknown as Messages;
  const stored = [
    { id: "m1", type: "user", text: "start" },
    { id: "m2", type: "assistant", content: [] },
    { id: "m3", type: "user", text: "Now deploy to https://kept.example.com" },
    {
      id: "m4",
      type: "assistant",
      content: [
        { type: "reasoning", text: "thinking" },
        { type: "tool", id: "t1", name: "edit", state: { status: "completed", input: { path: "/repo/kept.ts" }, content: [{ type: "text", text: "ok" }] } },
        { type: "tool", id: "t2", name: "write", state: { status: "error", input: { path: "/repo/denied.ts" }, error: { message: "denied" } } },
        { type: "text", text: "Done." },
      ],
    },
    { id: "m5", type: "synthetic", text: "background job finished", metadata: { source: "subagent" } },
  ];
  const kept = keptMessages(summarizedMessages, stored as never);
  assert.deepEqual(kept?.map((message) => message.id), ["m3", "m4", "m5"]);
  assert.equal(keptMessages([user("no ids")] as unknown as Messages, stored as never), undefined, "no match means no coverage");

  const adapted = adaptKeptMessages(kept!);
  const facts = readSessionFacts([...summarizedMessages, ...adapted.messages]);
  assert.ok(facts.userTexts.includes("Now deploy to https://kept.example.com"), "kept user words are protected");
  assert.ok(!facts.userTexts.includes("background job finished"), "synthetic text is not user-authored");
  assert.deepEqual(facts.modifiedFiles, ["/repo/kept.ts"], "failed calls in kept turns don't count");
  assert.match(facts.transcript, /\[Tool error: write\]: denied/);
  assert.match(facts.transcript, /\[Assistant\]: Done\.\n\n\[Tool result: edit\]: ok\n\n\[Tool error: write\]: denied\n\n\[Assistant\]: \[Synthetic context\] \(source: subagent\): background job finished$/);
  assert.ok(adapted.complete);

  const oldRecent = "[User]: Keep 10.0.0.9\n[Assistant tool call]: read({\"path\":\"/repo/r.ts\"})\n[Tool result]: x";
  const covered = readSessionFacts([checkpointMessage(summarized("old", oldRecent), oldRecent), user("next")] as unknown as Messages);
  assert.equal(covered.transcript, "[User]: next", "a recent context the previous summary covered is not summarized again");
  assert.ok(covered.userTexts.includes("Keep 10.0.0.9"));
  assert.deepEqual(covered.readFiles, ["/repo/r.ts"]);
});

test("a long recent context keeps its newest turns, starting at a turn", () => {
  assert.equal(boundRecent("[User]: short", 100), undefined);
  const recent = ["[User]: first", `[Assistant tool call]: read({"path":"/a"})`, `[Tool result]: ${"r".repeat(200)}`, "[Assistant]: newest"].join("\n");
  const cap = RECENT_OMITTED_NOTE.length + 1 + 60;
  const bounded = boundRecent(recent, cap)!;
  assert.equal(bounded, `${RECENT_OMITTED_NOTE}\n[Assistant]: newest`, "a cut never starts on a tool result");
  assert.ok(bounded.length <= cap, "the omission note counts toward the cap");
  const single = boundRecent(`[User]: ${"line\n".repeat(50)}end`, RECENT_OMITTED_NOTE.length + 1 + 30)!;
  assert.ok(single.startsWith(`${RECENT_OMITTED_NOTE}\nline\n`) && single.endsWith("end"), "one huge turn is cut at a line");
  assert.ok(single.length <= RECENT_OMITTED_NOTE.length + 1 + 30);
});

test("recent context obeys exact character budgets for huge turns and tiny caps", () => {
  const singleLine = `[User]: ${"x".repeat(1_000)}end`;
  const multiline = `[Assistant]: ${"line\n".repeat(300)}end`;
  const normalTurns = Array.from({ length: 50 }, (_, i) => `[User]: turn ${i}`).join("\n");
  for (const recent of [singleLine, multiline, normalTurns]) {
    for (const cap of [-1, 0, 1, 20, RECENT_OMITTED_NOTE.length, RECENT_OMITTED_NOTE.length + 1, 200, 400]) {
      const bounded = boundRecent(recent, cap)!;
      assert.ok(bounded.length <= Math.max(0, cap), `budget ${cap} includes the omission note`);
      assert.equal(boundRecent(recent, cap), bounded, "cuts are deterministic");
      assert.equal(boundRecent(bounded, cap), undefined, "a bounded block needs no second trim");
      if (cap <= RECENT_OMITTED_NOTE.length) assert.equal(bounded, RECENT_OMITTED_NOTE.slice(0, Math.max(0, cap)));
      if (cap >= 200 && recent !== normalTurns) assert.ok(bounded.endsWith("end"));
    }
  }
  assert.equal(boundRecent(singleLine, 200), `${RECENT_OMITTED_NOTE}\n${singleLine.slice(-(200 - RECENT_OMITTED_NOTE.length - 1))}`);
  assert.equal(boundRecent("fits exactly", "fits exactly".length), undefined);
});

test("the context hook bounds only recent context the checkpoint summarized, without touching the stored message", async () => {
  const long = Array.from({ length: 50 }, (_, i) => `[User]: turn ${i} ${"x".repeat(100)}`).join("\n");
  const marked = checkpointMessage(summarized("summary", long), long);
  const unmarked = checkpointMessage("summary", long);
  const messages = [marked, unmarked, user("latest")] as unknown as Message[];
  assert.equal(trimRecentContext(messages, 300), 1);
  const text = (messages[0] as unknown as typeof marked).content[0]!.text;
  assert.ok(text.includes(`${open("recent-context")}\n${RECENT_OMITTED_NOTE}\n[User]: turn `));
  assert.ok(text.endsWith(`[User]: turn 49 ${"x".repeat(100)}\n${close("recent-context")}\n${close("conversation-checkpoint")}`));
  assert.ok(text.length < 2_100 && text.includes("<recent-context-summarized "));
  assert.equal(messages[1], unmarked, "an unmarked checkpoint is left whole");
  assert.equal(marked.content[0]!.text.length > 5_000, true, "the original message object is unchanged");
  assert.ok((parseCheckpoint(text)?.recent?.length ?? Infinity) <= 1_200, "the complete recent block fits the token budget");
  const boundedMessage = messages[0];
  assert.equal(trimRecentContext(messages, 300), 0, "repeated trimming is idempotent");
  assert.equal(messages[0], boundedMessage, "an already bounded object is unchanged");
  const repeated = [marked] as unknown as Message[];
  assert.equal(trimRecentContext(repeated, 300), 1);
  assert.equal((repeated[0] as unknown as typeof marked).content[0]!.text, text, "the same stored checkpoint produces the same request");
  assert.equal(trimRecentContext(messages, 0), 0);

  const hooks = await loadHooks(async () => ({ text: SIX_SECTIONS }), [], [], { maxRecentTokens: 75 });
  const event = { messages: [checkpointMessage(summarized("summary", long), long)] };
  await hooks.get("context")?.(event);
  assert.ok(event.messages[0]!.content[0]!.text.length < 1_000, "the plugin registers the context hook with its option");
  assert.equal((await loadHooks(async () => ({ text: SIX_SECTIONS }), [], [], { maxRecentTokens: 0 })).has("context"), false);
});

test("the compaction hook summarizes the kept turns and marks the checkpoint", async () => {
  let prompt = "";
  const hook = await load(
    async (input) => {
      prompt = input.prompt;
      return { text: SIX_SECTIONS };
    },
    [],
    [
      { id: "u1", type: "user", text: `Ship ${SHA}` },
      { id: "a1", type: "assistant", content: [] },
      { id: "u2", type: "user", text: "kept instruction" },
    ],
  );
  const event = compactionEvent();
  event.messages = [withID("u1", user(`Ship ${SHA}`)), withID("a1", call("1", "edit", { path: "src/app.ts" }))] as never;
  await hook(event);
  assert.ok(prompt.includes("[User]: kept instruction"), "kept turns are in the conversation to summarize");
  assert.ok(event.result?.summary.includes("\n<recent-context-summarized "));

  const unmatched = compactionEvent();
  await (await load(async () => ({ text: SIX_SECTIONS }), [], [])).call(undefined, unmatched);
  assert.ok(!unmatched.result?.summary.includes("<recent-context-summarized"), "no marker without kept-turn coverage");
});

test("checkpoint-only requests find kept turns by an exact completed-compaction summary", async () => {
  const summary = summarized(SIX_SECTIONS);
  const stored = [
    { id: "old", type: "user", text: "older turn" },
    { id: "checkpoint", type: "compaction", status: "completed", summary: `  ${summary}\n`, recent: "" },
    { id: "tail", type: "user", text: "checkpoint-only kept turn" },
    { id: "unknown", type: "model-switched", model: { providerID: "p", id: "m" } },
  ];
  const request = [checkpointMessage(summary, "[User]: earlier recent turn")] as unknown as Messages;
  assert.deepEqual(keptMessages(request, stored as never), stored.slice(2), "the wrapper has no request ID");
  assert.equal(keptMessages([checkpointMessage(`${summary}\nchanged`)] as unknown as Messages, stored as never), undefined);
  assert.equal(keptMessages(request, [{ ...stored[1], status: "running" }] as never), undefined, "only completed compactions match");
  assert.deepEqual(keptMessages([withID("tail", checkpointMessage(summary))] as unknown as Messages, stored as never), stored.slice(3), "ID matching takes priority");

  let prompt = "";
  const hooks = await loadHooks(async (input) => {
    prompt = input.prompt;
    return { text: SIX_SECTIONS };
  }, [], stored.slice(0, 3));
  const matched = compactionEvent();
  matched.messages = request as never;
  await hooks.get("compaction")!(matched);
  assert.ok(prompt.includes("[User]: checkpoint-only kept turn"));
  assert.ok(summarizesRecent(matched.result?.summary));

  const mismatched = compactionEvent();
  mismatched.messages = [checkpointMessage(`${SIX_SECTIONS}\nchanged`, "[User]: earlier recent turn")] as never;
  await hooks.get("compaction")!(mismatched);
  assert.ok(mismatched.result, "an unmatched boundary still allows a summary of the known request");
  assert.ok(!summarizesRecent(mismatched.result.summary));
  assert.ok(!prompt.includes("checkpoint-only kept turn"));
  const untouched = checkpointMessage(mismatched.result.summary, `[User]: ${"x".repeat(2_000)}`);
  const contextEvent = { messages: [untouched] };
  await hooks.get("context")!(contextEvent);
  assert.equal(contextEvent.messages[0], untouched, "a mismatched checkpoint is never trimmed");
});

test("skill, system, synthetic, and shell history reach the prompt without becoming user text", async () => {
  const tail = [
    { id: "skill", type: "skill", skill: "skills/deploy", name: "Deploy", text: "Skill instructions: verify the release" },
    { id: "system", type: "system", text: "Historical system directive" },
    { id: "synthetic", type: "synthetic", text: "Synthetic completion", metadata: { source: "subagent", childID: "ses_child" } },
    {
      id: "shell", type: "shell", shellID: "sh_check", command: "bun run check", status: "exited", exit: 1,
      output: { output: `\x1b[31mstarting\x1b[0m\n${"build output\n".repeat(600)}${Array.from({ length: 400 }, (_, i) => `build step ${i}\n`).join("")}checking\rdone\nFATAL: release failed`, cursor: 1, size: 10_000, truncated: false },
    },
    { id: "shell_running", type: "shell", shellID: "sh_watch", command: "bun run dev", status: "running" },
    {
      id: "assistant", type: "assistant", content: [
        { type: "tool", id: "t_running", name: "read", state: { status: "running", input: { path: "/repo/live.ts" }, metadata: {} } },
        { type: "tool", id: "t_error", name: "shell", state: { status: "error", input: { command: "bun test" }, error: { message: "failed" }, content: [{ type: "text", text: "Detailed test failure" }] } },
      ],
    },
    { id: "idle", type: "idle", outcome: "succeeded" },
    { id: "user", type: "user", text: "Only these are user words", files: [], agents: [], skills: [] },
  ];
  const adapted = adaptKeptMessages(tail as never);
  assert.ok(adapted.complete);
  const transcriptMessages = adapted.messages;
  const facts = readSessionFacts(transcriptMessages);
  assert.deepEqual(facts.userTexts, ["Only these are user words"]);
  assert.match(facts.transcript, /\[Assistant\]: \[Historical skill context: Deploy \(skills\/deploy\)\]: Skill instructions/);
  assert.match(facts.transcript, /\[Assistant\]: \[Historical system context\]: Historical system directive/);
  assert.match(facts.transcript, /\[Assistant\]: \[Synthetic context\] \(source: subagent\): Synthetic completion/);
  assert.match(facts.transcript, /shell\(command="bun run check", status="exited", exit=1\)/);
  assert.match(facts.transcript, /\[Tool result: shell\]: status=exited, exit=1\nstarting/);
  assert.match(facts.transcript, /done\nFATAL: release failed/);
  assert.match(facts.transcript, /previous line repeated \d+ more times/);
  assert.match(facts.transcript, /\[\.\.\. \d+ characters omitted; showing beginning and end of output \.\.\.\]/);
  assert.ok(!facts.transcript.includes("build step 200"), "stored shell output uses the existing result budget");
  assert.doesNotMatch(facts.transcript, /\x1b|checking|build output\nbuild output/);
  assert.match(facts.transcript, /shell\(command="bun run dev", status="running", exit=undefined\)/);
  assert.match(facts.transcript, /\[Tool result: shell\]: status=running, exit=unknown/);
  assert.match(facts.transcript, /\[Tool status: read \(t_running\)\]: running/);
  assert.ok(!transcriptMessages.some((message) => message.content.some((part) => part.type === "tool-result" && part.id === "t_running")), "a running tool has no completed result");
  assert.match(facts.transcript, /\[Tool error: shell\]: failed\nDetailed test failure/);

  let prompt = "";
  const hooks = await loadHooks(async (input) => {
    prompt = input.prompt;
    return { text: SIX_SECTIONS };
  }, [], [{ id: "boundary", type: "user", text: "start" }, ...tail]);
  const event = compactionEvent();
  event.messages = [withID("boundary", user("start"))] as never;
  await hooks.get("compaction")!(event);
  for (const expected of ["Skill instructions: verify the release", "Historical system directive", "Synthetic completion", "FATAL: release failed", "status=running, exit=unknown", "[Tool status: read (t_running)]: running"]) {
    assert.ok(prompt.includes(expected), `${expected} reaches summary generation`);
  }
  assert.ok(summarizesRecent(event.result?.summary));
});

test("unsupported stored content and attachments withhold the kept-tail marker", async () => {
  const unsupported = [
    { type: "compaction", status: "completed", summary: "other checkpoint", recent: "unknown recent content" },
    { type: "compaction", status: "running", summary: "unfinished", recent: "unknown recent content" },
    { type: "future-message", text: "unrecognized content" },
    { type: "user", text: "inline attachment", files: [{ data: "ZmlsZQ==", mime: "text/plain", source: { type: "inline" } }] },
    { type: "user", text: "URI attachment", files: [{ data: "", mime: "image/png", source: { type: "uri", uri: "file:///repo/picture.png" } }] },
    { type: "user", text: "agent attachment", agents: [{ name: "worker" }] },
    { type: "user", text: "skill attachment", skills: [{ id: "skills/deploy", name: "Deploy", text: "inline skill" }] },
    { type: "assistant", content: [{ type: "text", text: "partial assistant" }, { type: "tool", id: "stream", name: "shell", state: { status: "streaming", input: "{\"command\":" } }] },
    { type: "assistant", content: [{ type: "future-part", text: "unrecognized part" }] },
    { type: "assistant", content: [{ type: "tool", id: "future", name: "shell", state: { status: "future-status", input: {} } }] },
    { type: "assistant", content: [{ type: "tool", id: "file", name: "read", state: { status: "completed", input: {}, content: [{ type: "file", uri: "file:///repo/picture.png", mime: "image/png" }] } }] },
    { type: "assistant", content: [{ type: "tool", id: "file_error", name: "read", state: { status: "error", input: {}, error: { message: "failed" }, content: [{ type: "file", uri: "file:///repo/picture.png", mime: "image/png" }] } }] },
  ];
  for (const [index, message] of unsupported.entries()) {
    assert.equal(adaptKeptMessages([message] as never).complete, false, `unsupported fixture ${index} is not covered`);
    let prompt = "";
    const hooks = await loadHooks(async (input) => {
      prompt = input.prompt;
      return { text: SIX_SECTIONS };
    }, [], [
      { id: "boundary", type: "user", text: "start" },
      { id: "partial", type: "user", text: "partially adapted tail" },
      { id: `unsupported-${index}`, ...message },
    ], { maxRecentTokens: 50 });
    const event = compactionEvent();
    event.messages = [withID("boundary", user("start"))] as never;
    await hooks.get("compaction")!(event);
    assert.ok(prompt.includes("[User]: partially adapted tail"), "known portions still enrich the summary");
    assert.ok(event.result, `unsupported fixture ${index} still generates a summary`);
    assert.ok(!summarizesRecent(event.result.summary), `unsupported fixture ${index} withholds the marker`);
    const original = checkpointMessage(event.result.summary, `[User]: ${"x".repeat(1_000)}`);
    const contextEvent = { messages: [original] };
    await hooks.get("context")!(contextEvent);
    assert.equal(contextEvent.messages[0], original, "unsupported tails are left whole");
  }
  assert.deepEqual(adaptKeptMessages([]), { messages: [], complete: true }, "an empty matched tail has no unsupported content");
});

test("compaction lifecycle records do not prevent safe coverage of the kept conversation", async () => {
  const tail = [
    { id: "failed", type: "compaction", status: "failed", reason: "manual", error: { type: "compaction.failed", message: "No older conversation to summarize" } },
    { id: "kept", type: "user", text: "Keep working on the release" },
    { id: "pending", type: "compaction", status: "running", reason: "manual", summary: "", recent: "" },
  ];
  const adapted = adaptKeptMessages(tail as never);
  assert.ok(adapted.complete);
  const facts = readSessionFacts(adapted.messages);
  assert.deepEqual(facts.userTexts, ["Keep working on the release"]);
  assert.match(facts.transcript, /Historical compaction failure.*No older conversation to summarize/);
  assert.doesNotMatch(facts.transcript, /pending|running/, "the current empty placeholder is not a task to resume");
  assert.equal(adaptKeptMessages([{ ...tail[2], summary: "uncovered summary" }] as never).complete, false);
  assert.equal(adaptKeptMessages([{ ...tail[2], recent: "uncovered recent turns" }] as never).complete, false);
  const { recent: _legacy, ...placeholder21 } = tail[2] as Record<string, unknown>;
  assert.ok(adaptKeptMessages([placeholder21] as never).complete, "OpenCode 2.1 placeholders have no recent field");
  assert.equal(adaptKeptMessages([{ ...placeholder21, metadata: { recent: "uncovered recent turns" } }] as never).complete, false);

  let prompt = "";
  const hooks = await loadHooks(async (input) => {
    prompt = input.prompt;
    return { text: SIX_SECTIONS };
  }, [], [{ id: "boundary", type: "user", text: "start" }, ...tail]);
  const event = compactionEvent();
  event.messages = [withID("boundary", user("start"))] as never;
  await hooks.get("compaction")!(event);
  assert.ok(prompt.includes("No older conversation to summarize"));
  assert.ok(prompt.includes("[User]: Keep working on the release"));
  assert.ok(summarizesRecent(event.result?.summary));
});

test("a context-read failure retains carried subagents and never marks or trims the kept tail", async () => {
  const previous = `${SIX_SECTIONS}\n\n${open("running-subagents")}\nBackground subagents still running.\nses_carried (worker): Preserve this child\n${close("running-subagents")}`;
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message: string) => warnings.push(message);
  try {
    let attempts = 0;
    const hooks = await loadHooks(async () => {
      attempts++;
      return { text: SIX_SECTIONS };
    }, [], new Error("context offline"), { maxRecentTokens: 50 });
    const event = compactionEvent();
    event.messages = [checkpointMessage(previous, "[User]: earlier recent turn"), user("Keep working")] as never;
    await hooks.get("compaction")!(event);
    assert.equal(attempts, 1, "the plugin generates rather than handing off to a built-in summary");
    assert.ok(event.result?.summary.includes("\nses_carried (worker): Preserve this child\n"));
    assert.match(event.result?.summary ?? "", /unverified/i, "a failed scan cannot assert a carried child is still running");
    assert.ok(!summarizesRecent(event.result?.summary));
    const original = checkpointMessage(event.result!.summary, `[User]: ${"x".repeat(1_000)}`);
    const contextEvent = { messages: [original] };
    await hooks.get("context")!(contextEvent);
    assert.equal(contextEvent.messages[0], original, "a context-read failure leaves the recent block untrimmed");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /new subagent launches unavailable, previously recorded children unverified, recent context left untrimmed: Error: context offline/);
  } finally {
    console.warn = originalWarn;
  }
});

test("verified checkpoints keep resumed subagents despite older rendered completion reports", async () => {
  const report = reported("ses_resumed");
  let context: unknown[] = [launch("ses_resumed", "worker", "Original work"), report, launch("ses_resumed", "worker", "Follow-up work")];
  const hooks = await loadHooks(async () => ({ text: `${SIX_SECTIONS}\n${report.text}` }), [], () => context);
  const first = compactionEvent();
  await hooks.get("compaction")!(first);
  assert.ok(first.result);
  assert.deepEqual(carriedSubagents(first.result.summary), [{ sessionID: "ses_resumed", agent: "worker", description: "Follow-up work" }]);
  assert.doesNotMatch(first.result.summary, /unverified/);

  context = [{ id: "checkpoint", type: "compaction", status: "completed", summary: first.result.summary, recent: report.text }];
  const second = compactionEvent();
  second.messages = [checkpointMessage(first.result.summary, report.text), user("Continue the follow-up")] as never;
  await hooks.get("compaction")!(second);
  assert.ok(second.result);
  assert.deepEqual(carriedSubagents(second.result.summary), [{ sessionID: "ses_resumed", agent: "worker", description: "Follow-up work" }], "the verified carried list supersedes old reports in the summary and recent context");
});

test("subagent tracking recovers after a failed scan and completion records move into a checkpoint", async () => {
  let context: unknown[] | undefined;
  const hooks = await loadHooks(async () => ({ text: SIX_SECTIONS }), [], () => {
    if (!context) throw new Error("context temporarily offline");
    return context;
  });
  const previous = `${SIX_SECTIONS}${formatFileOperationsXml({ runningSubagents: ["ses_carried (worker): Earlier work", "ses_active (reviewer): Still working", "ses_early (worker): Already reported"], subagentsVerified: false, recentCoverage: covers("x") })}`;
  const first = compactionEvent();
  first.messages = [checkpointMessage(previous, `[Synthetic context]: ${reported("ses_early").text}`), user("Continue")] as never;
  await hooks.get("compaction")!(first);
  assert.ok(first.result);
  assert.match(first.result.summary, /unverified/);
  assert.deepEqual(carriedSubagents(first.result.summary).map((child) => child.sessionID), ["ses_carried", "ses_active"], "a report in covered recent context is reconciled even while the context read fails");

  const recent = `[Synthetic context]: ${reported("ses_carried").text}`;
  context = [{ id: "checkpoint", type: "compaction", status: "completed", summary: first.result.summary, recent }];
  const recovered = compactionEvent();
  recovered.messages = [checkpointMessage(first.result.summary, recent), user("Continue again")] as never;
  await hooks.get("compaction")!(recovered);
  assert.ok(recovered.result);
  assert.deepEqual(carriedSubagents(recovered.result.summary).map((child) => child.sessionID), ["ses_active"], "the original synthetic completion is no longer in the active context");
  assert.doesNotMatch(recovered.result.summary, /unverified/);
});

test("OpenCode 2.4+ background-result tags and live isSessionFinished prune zombie subagents", () => {
  const xml = '<background-result kind="subagent" sessionID="ses_done1" state="completed" description="x">ok</background-result>';
  assert.deepEqual(extractCompletedSubagentIDs(xml), ["ses_done1"]);
  assert.deepEqual(runningSubagents([], [{ sessionID: "ses_done1", agent: "explore" }], [xml], false), []);
  assert.equal(isSessionFinished({ time: { busy: 100, idle: 200 } }), true);
  assert.equal(isSessionFinished({ time: { busy: 300, idle: 200 } }), false);
  assert.equal(isSessionFinished({ time: { idle: 100 } }), true);
  assert.equal(isSessionFinished({ time: { busy: 100 } }), false);
});

test("cache tracker circuit breaker trips on large low-hit cached generation and resets on high hit", () => {
  const tracker = createCacheTracker();
  const key = "cliproxy/claude-opus-5-5#medium";
  assert.equal(tracker.isCircuitOpen(key, 1_000), false);
  // Under 10k tokens should not trip.
  tracker.recordGeneration(key, { input: 5_000, cache: { read: 0, write: 1_000 } }, 1_000);
  assert.equal(tracker.isCircuitOpen(key, 1_000), false);
  // >=10k tokens with <25% hit trips circuit.
  tracker.recordGeneration(key, { input: 1_000, cache: { read: 4_000, write: 200_000 } }, 2_000);
  assert.equal(tracker.isCircuitOpen(key, 2_500), true);
  assert.equal(cacheReusePlan({
    enabled: true,
    circuitOpen: tracker.isCircuitOpen(key, 2_500),
    model: { providerID: "cliproxy", id: "claude-opus-5-5", variant: "medium" },
    context: [],
    now: 2_500,
    prompt: "p",
  }), "cache-miss-circuit-open");
  // High hit clears circuit.
  tracker.recordGeneration(key, { input: 1_000, cache: { read: 190_000, write: 5_000 } }, 3_000);
  assert.equal(tracker.isCircuitOpen(key, 3_000), false);
});

test("cleanExtractedUrl strips markdown emphasis, extractProtectedFacts skips Retained Identifiers and caps at 25/2000", () => {
  assert.deepEqual(extractProtectedFacts(["See **https://example.com/a** and _https://example.com/b_"]), [
    "https://example.com/a",
    "https://example.com/b",
  ]);
  const prev = `## 1. Primary Goal\nkeep https://goal.example.com\n\n### Retained Identifiers\n- https://stale.example.com`;
  const carried = extractProtectedFacts(["Current https://new.example.com"], prev);
  assert.deepEqual(carried, ["https://new.example.com", "https://goal.example.com"]);
  const manyUrls = Array.from({ length: 40 }, (_, i) => `https://example.com/item/${i}`);
  const capped = extractProtectedFacts(manyUrls);
  assert.equal(capped.length, 25);
  assert.equal(capped[0], "https://example.com/item/39");
});

test("adaptKeptMessages supports 2.4+ switched events and skips background shells", () => {
  const adapted = adaptKeptMessages([
    { type: "agent-switched", agent: "worker" },
    { type: "model-switched", model: { providerID: "p", id: "m" } },
    { type: "location-switched", location: { directory: "/repo/sub" } },
    { type: "shell", id: "s1", command: "sleep 10", status: "running", metadata: { background: true } },
  ] as never);
  assert.equal(adapted.complete, true);
  assert.equal(adapted.messages.length, 1);
  assert.match(JSON.stringify(adapted.messages[0]), /\/repo\/sub/);
});

test("oversized recent context shortens old tool output before dropping turns, and never user or assistant text", () => {
  const user = `[User]: ${"please ".repeat(400)}`;
  const say = `[Assistant]: ${"because ".repeat(400)}`;
  const calls = Array.from({ length: 12 }, (_, i) => `[Assistant tool call]: shell({"command":"run ${i}"})\n[Tool result]: start ${i}\n${"log 😀\n".repeat(1_000)}end ${i}`);
  const recent = [user, say, ...calls].join("\n");
  const short = shortenToolSections(recent);
  assert.ok(short.startsWith(`${user}\n${say}\n`), "conversation text is untouched");
  for (let i = 0; i < 12; i++) assert.ok(short.includes(`start ${i}\n`) && short.includes(`end ${i}`), `call ${i} keeps both ends`);
  assert.equal(shortenToolSections(short), short, "idempotent");
  assert.ok(short.isWellFormed());
  // Whole turns that a plain cut would drop now fit.
  const summary = summarized("s", recent);
  const messages = [checkpointMessage(summary, recent)];
  assert.equal(trimRecentContext(messages as never, DEFAULT_MAX_RECENT_TOKENS), 1);
  const text = (messages[0] as { content: { text: string }[] }).content[0]!.text;
  assert.ok(text.includes("please please") && !text.includes(RECENT_OMITTED_NOTE));
  // A block that already fits is left alone, long sections included.
  assert.equal(trimRecentContext([checkpointMessage(summary, recent)] as never, 100_000), 0);
});

test("long previous summary adds compression nudge, paths relativize, combined budget tightens recent context, and overflow retries compactly", async () => {
  assert.equal(DEFAULT_MAX_RECENT_TOKENS, 20_000);
  const longPrev = `## 1. Primary Goal\n${"x".repeat(12_500)}`;
  const cp = buildCheckpoint({
    userTexts: [],
    previousSummary: longPrev,
    readFiles: ["/repo/src/a.ts", "/outside/b.ts"],
    modifiedFiles: ["/repo/src/c.ts"],
    transcript: "[User]: next",
  }, noGit, { rootDir: "/repo" });
  assert.ok(cp.prompt.includes(LONG_SUMMARY_NUDGE));
  assert.ok(cp.appendix.includes("src/a.ts"));
  assert.ok(!cp.appendix.includes("/repo/src/a.ts"));
  assert.ok(cp.appendix.includes("/outside/b.ts"));

  // Combined budget: a large summary shrinks the allowed recent context.
  const turns = Array.from({ length: 40 }, (_, i) => `[User]: ${"u".repeat(1_000)} ${i}`).join("\n");
  const longSummary = summarized("s".repeat(48_000), turns);
  const msg = checkpointMessage(longSummary, turns);
  const req = [msg];
  assert.equal(trimRecentContext(req as never, 16_000), 1);
  const trimmedText = (req[0] as { content: { text: string }[] }).content[0]!.text;
  assert.ok(trimmedText.length < longSummary.length + 34_000);

  // Stateless overflow retry uses compact transcript (omits reasoning).
  const prompts: string[] = [];
  const hook = await load(async (input) => {
    prompts.push(input.prompt);
    if (prompts.length === 1) throw new Error("context length exceeded");
    return { text: SIX_SECTIONS };
  });
  const ev = compactionEvent();
  ev.messages = [
    user("Debug it"),
    { role: "assistant", content: [{ type: "reasoning", text: "SECRET_REASONING_BLOCK" }, { type: "text", text: "Checking" }] },
  ] as never;
  await hook(ev);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[0]!.includes("SECRET_REASONING_BLOCK"));
  assert.ok(!prompts[1]!.includes("SECRET_REASONING_BLOCK"));
  assert.ok(ev.result);
});

const storedTurns = [
  { id: "a1", type: "assistant", time: { completed: 1 }, content: [
    { type: "reasoning", text: "hidden" },
    { type: "text", text: "Reading" },
    { type: "tool", id: "t1", name: "shell", state: { status: "completed", input: { command: "ls", workdir: "/repo" }, content: [{ type: "text", text: "😀".repeat(1_300) }] } },
    { type: "tool", id: "t2", name: "read", state: { status: "error", input: { path: "x" }, error: { message: "missing" } } },
  ] },
  { id: "i1", type: "idle" },
  { id: "u1", type: "user", text: "Go on", files: [{ mime: "image/png", name: "a.png", source: { type: "inline" } }] },
];
const storedText = [
  `[Assistant]: Reading\n[Assistant tool call]: shell({"command":"ls","workdir":"/repo"})\n[Tool result]: ${"😀".repeat(1_250)}\n[truncated]\n[Assistant tool call]: read({"path":"x"})\n[Tool error]: missing`,
  "[User]: Go on\n[Attached image/png: a.png]",
].join("\n\n");

test("coverage follows OpenCode's serialized turns and stops at a turn that can still change", () => {
  assert.deepEqual(coveredRecent(storedTurns as never), covers(storedText));
  const running = { id: "a2", type: "assistant", content: [{ type: "tool", id: "t3", name: "shell", state: { status: "running", input: {} } }] };
  assert.deepEqual(coveredRecent([...storedTurns, running, { id: "u2", type: "user", text: "later" }] as never), covers(storedText));
  assert.deepEqual(coveredRecent([running] as never), covers(""), "no finished turn yet: marked, with nothing covered");
});

test("turns that finish after a background summary stay whole and reach the next summary", () => {
  const old = `[User]: start\n\n[Assistant tool call]: shell({"command":"${"o".repeat(9_000)}"})\n[Tool result]: ok`;
  const newer = `\n\n[Assistant tool call]: shell({"command":"edit ${"n".repeat(9_000)}"})\n[Tool result]: edited`;
  const message = checkpointMessage(summarized("No edits begun", old), old + newer);
  assert.equal(coveredChars(parseCheckpoint(message.content[0]!.text)?.summary, old + newer), old.length);
  const messages = [message];
  assert.equal(trimRecentContext(messages as never, 1_000), 1);
  const text = messages[0]!.content[0]!.text;
  assert.ok(text.includes(newer), "newer turns are never shortened, even over budget");
  assert.ok(!text.includes("o".repeat(5_000)));
  assert.equal(trimRecentContext(messages as never, 1_000), 0, "idempotent");
  assert.match(text, /can be older than the end of the recent context/);
  const facts = readSessionFacts([message] as unknown as Messages);
  assert.equal(facts.transcript, newer.trim(), "only the uncovered turns are summarized next time");
  const changed = [checkpointMessage(summarized("s", old), `${old.replace("start", "other")}${newer}`)];
  assert.equal(trimRecentContext(changed as never, 1_000), 0, "text that doesn't match the digest is left whole");
});

test("the summary request gets the tools and system text of the last agent request", () => {
  const store = createPrefixStore();
  const sent = { model: "m", system: [{ type: "text", text: "sys + mcp" }], tools: [{ name: "shell" }], messages: [{ role: "user", content: "hi" }] };
  const own = { ...sent, max_tokens: 9, system: [{ type: "text", text: "sys" }], tools: [{ name: "shell" }, { name: "extra" }], messages: [...sent.messages, { role: "user", content: 'sum "it"\nup' }] };
  store.remember("s", "p/m#low", JSON.stringify(sent));
  assert.deepEqual(JSON.parse(store.restore("s", "p/m#low", JSON.stringify(own), 'sum "it"\nup')!), { ...own, system: sent.system, tools: sent.tools });
  assert.equal(store.restore("s", "p/m#high", JSON.stringify(own), "up"), undefined, "another model has another cache");
  assert.equal(store.restore("s", "p/m#low", JSON.stringify(own), "someone else's prompt"), undefined);
  assert.equal(store.restore("other", "p/m#low", JSON.stringify(own), "up"), undefined);
  assert.equal(store.restore("s", "p/m#low", JSON.stringify({ ...sent, max_tokens: 9 }), "hi"), undefined, "a matching prefix is left untouched");

  store.remember("r", "p/m#", JSON.stringify({ instructions: "a", tools: [1], input: [{ role: "developer", content: "d1" }, { role: "user", content: "x" }] }));
  assert.deepEqual(
    JSON.parse(store.restore("r", "p/m#", JSON.stringify({ instructions: "b", tools: [1, 2], input: [{ role: "developer", content: "d2" }, { role: "system", content: "e" }, { role: "user", content: "x" }, { role: "user", content: "up" }] }), "up")!),
    { instructions: "a", tools: [1], input: [{ role: "developer", content: "d1" }, { role: "user", content: "x" }, { role: "user", content: "up" }] },
  );
  store.remember("r", "p/m#", "not json");
  assert.equal(store.restore("r", "p/m#", '{"input":["up"]}', "up"), undefined);
});

test("only the plugin's own in-flight summary request is rewritten, over HTTP and WebSocket", async () => {
  const body = (tools: string[], text: string) => JSON.stringify({ tools, messages: [{ role: "user", content: text }] });
  const http = (kind: string, text: string) => ({ sessionID: "ses_1", model: CACHE_MODEL, kind, request: new Request("http://x/v1/messages", { method: "POST", headers: { "x-keep": "1" }, body: text }) });
  let sent: { request: Request } | undefined;
  let frame = "";
  let unrelated = "";
  const hooks = await loadHooks(async () => assert.fail("stateless"), warmSteps(), completedContext, {}, {
    ...cachedFakes,
    sessionGenerate: async ({ prompt }, registered) => {
      sent = http("generate", body(["a", "extra"], prompt));
      await registered.get("http.request")!(sent);
      const ws = { sessionID: "ses_1", model: CACHE_MODEL, kind: "generate", frame: body(["a", "extra"], prompt) };
      await registered.get("experimental.ws.send")!(ws);
      frame = ws.frame;
      const other = http("generate", body(["b"], "another plugin's prompt"));
      await registered.get("http.request")!(other);
      unrelated = await other.request.text();
      return { text: SIX_SECTIONS };
    },
  });
  await hooks.get("http.request")!(http("primary", body(["a"], "hi")));
  const event = compactionEvent();
  await hooks.get("compaction")!(event);
  assert.deepEqual(JSON.parse(await sent!.request.text()).tools, ["a"]);
  assert.equal(sent!.request.headers.get("x-keep"), "1");
  assert.deepEqual(JSON.parse(frame).tools, ["a"]);
  assert.deepEqual(JSON.parse(unrelated).tools, ["b"]);
  assert.equal((event.result?.metadata?.smartCompaction as { prefixRestored?: boolean }).prefixRestored, true);
  const later = http("generate", body(["b"], "after"));
  await hooks.get("http.request")!(later);
  assert.deepEqual(JSON.parse(await later.request.text()).tools, ["b"]);
});

test("git state comes from the repositories the session worked in when its own directory isn't one", async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "smart-compaction-work-")));
  try {
    const repo = (name: string, dirty: boolean) => {
      const dir = path.join(base, name);
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: dir });
      if (dirty) fs.writeFileSync(path.join(dir, "src", "new.ts"), `export const ${name} = 1;\n`);
      return dir;
    };
    const session = path.join(base, "session");
    fs.mkdirSync(session);
    const [one, two, clean] = [repo("one", true), repo("two", true), repo("clean", false)];
    const outside = await getSessionGitState(session, [one, path.join(two, "src"), clean, path.join(base, "gone")]);
    assert.equal(outside.available, true);
    assert.deepEqual(outside.files.map((file) => file.path), [path.join(two, "src/new.ts"), path.join(one, "src/new.ts")]);
    assert.ok(outside.patch.startsWith(`Repository: ${two}\n`) && outside.patch.includes("export const two"));
    const inside = await getSessionGitState(one, [one, two]);
    assert.equal(inside.rootDir, one);
    assert.deepEqual(inside.files.map((file) => file.path), ["src/new.ts", path.join(two, "src/new.ts")]);
    assert.ok(inside.patch.includes("export const one") && !inside.patch.includes("export const two"));
    assert.deepEqual((await getSessionGitState(session, [clean])).files, []);
    assert.equal((await getSessionGitState(session, [clean])).available, true);
    assert.equal((await getSessionGitState(session, [session])).available, false);
    const lookedInto = ["c1", "c2", "c3"].map((name) => repo(name, false));
    assert.deepEqual((await getSessionGitState(session, [one, ...lookedInto])).files.map((file) => file.path), [path.join(one, "src/new.ts")],
      "clean repositories visited later don't hide the changed one");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("work directories come from shell workdirs and changed files, newest last, and carry over", () => {
  const previous = `s\n\n${open("uncommitted-dirty-files")}\n/old/a.ts\nrel.ts\n${close("uncommitted-dirty-files")}`;
  const facts = readSessionFacts([
    checkpointMessage(previous, '[Assistant tool call]: shell({"command":"ls","workdir":"/recent"})\n[Tool result]: ok'),
    call("1", "shell", { command: "ls", workdir: "/repo" }),
    call("2", "edit", { path: "/other/src/x.ts" }),
    call("3", "read", { path: "/unrelated/y.ts" }),
    call("4", "shell", { command: "ls", workdir: "/repo" }),
  ] as unknown as Messages);
  assert.deepEqual(facts.workDirs, ["/old", "/recent", "/other/src", "/repo"]);
});

test("work directories come from cd and git -C, resolved like the shell would", () => {
  const home = os.homedir();
  const directories = (command: string) => commandDirectories(command, "/s");
  assert.deepEqual(directories("cd ~/a && cd b; git status"), [`${home}/a`, `${home}/a/b`]);
  assert.deepEqual(directories('S=1; cd "$HOME/my dir"; ls'), [`${home}/my dir`]);
  assert.deepEqual(directories('cd "$HOME"/x/"a b"'), [`${home}/x/a b`]);
  assert.deepEqual(directories("(cd wt/vera && cargo test) | tail\ngit -C b log; pushd c; popd; cd d"), ["/s/wt/vera", "/s/b", "/s/c", "/s/d"]);
  assert.deepEqual(directories("ssh host 'cd ~/repo && git -C /x status'; echo \"; cd /q\" # it's; cd /c\npython3 - <<'E'\ncd /h\nE\ncd real"), ["/s/real"]);
  assert.deepEqual(directories("git -C ../other status; if true; then cd /abs; fi"), ["/other", "/abs"]);
  assert.deepEqual(directories("cd $W; cd -; cd ~bob/x; git -C $(pwd) log; echo abcd efg; cd"), []);
  const facts = readSessionFacts([
    checkpointMessage(`s\n\n${open("touched-files")}\nsub/old.ts\n${close("touched-files")}`, '[Assistant tool call]: shell({"command":"cd kept && ls"})\n[Tool result]: ok'),
    call("1", "shell", { command: "cd ~/repo && make" }),
    call("2", "edit", { path: "vera/src/x.rs" }),
    call("3", "shell", { command: "cd crates && ls", workdir: "vera" }),
  ] as unknown as Messages, { rootDir: "/s" });
  assert.deepEqual(facts.workDirs, ["/s/sub", "/s/kept", `${home}/repo`, "/s/vera/src", "/s/vera", "/s/vera/crates"]);
});

test("identifiers in background reports aren't treated as the user's", async () => {
  const report = `<background-result kind="subagent">${Array.from({ length: 30 }, (_, i) => `https://example.com/${i}`).join(" ")}</background-result>`;
  const event = compactionEvent();
  event.messages = [user(`Ship ${SHA}`), user(report)] as never;
  await (await load(async () => ({ text: SIX_SECTIONS }), [], [
    { id: "u1", type: "user", text: `Ship ${SHA}` },
    { id: "s1", type: "synthetic", text: report },
  ]))(event);
  const summary = semanticSummary(event.result!.summary);
  assert.ok(summary.includes(SHA));
  assert.ok(!summary.includes("https://example.com/"));
});

test("the user's own messages survive repeated compactions verbatim, without injected ones", async () => {
  const rule = "Ask me before touching <main> & never use `rm -rf`.\n```sh\nls\n```\n</user-messages>";
  const hookWith = (context: unknown[]) => load(async () => ({ text: SIX_SECTIONS }), [], context);
  const first = compactionEvent();
  await (await hookWith([
    { id: "u1", type: "user", text: rule },
    { id: "s1", type: "synthetic", text: '<background-result kind="shell">noise</background-result>' },
  ]))(first);
  const summary = first.result!.summary;
  assert.deepEqual(carriedUserMessages(summary), [rule]);
  assert.ok(!semanticSummary(summary).includes("Ask me before"), "the block isn't fed back as the model's own summary");

  let previous = summary;
  for (let round = 0; round < 5; round++) {
    const event = compactionEvent();
    event.messages = [checkpointMessage(previous, `[User]: ${rule}\n\n[User]: typed while the summary was written`), user(`round ${round}`)] as never;
    await (await hookWith([{ id: `u${round}`, type: "user", text: `round ${round}` }]))(event);
    previous = event.result!.summary;
  }
  const carried = carriedUserMessages(previous);
  assert.deepEqual([...carried].sort(), [rule, "round 0", "round 1", "round 2", "round 3", "round 4", "typed while the summary was written"].sort(), "each once");
  assert.equal(carried[0], rule);
  assert.equal(stripAppendedState(`text\n\n<user-messages>\ncopied\n</user-messages>`), "text", "a copy in the model's reply is removed");

  const off = compactionEvent();
  await (await loadHooks(async () => ({ text: SIX_SECTIONS }), [], [{ id: "u1", type: "user", text: rule }], { maxUserMessageTokens: 0 })).get("compaction")!(off);
  assert.ok(!off.result!.summary.includes("<user-messages>"));
});

test("carried user messages shrink long pastes first and drop old ones last, always keeping the first", () => {
  const paste = `Fix this log: ${"😀 line\n".repeat(3_000)}and keep the tests`;
  const short = Array.from({ length: 40 }, (_, i) => `rule ${i}: keep it lean`);
  const block = formatUserMessages(mergeUserMessages(["Goal"], [paste], short), 1_500);
  assert.ok(block.length <= 6_000);
  const carried = carriedUserMessages(`s${block}`);
  assert.equal(carried.length, 42, "short messages stay whole while the paste shrinks");
  assert.ok(carried[1]!.startsWith("Fix this log") && carried[1]!.endsWith("and keep the tests"));
  assert.equal(carried[1], carried[1]!.toWellFormed());
  assert.equal(mergeUserMessages(carried, [paste]).length, 42, "a shortened message is recognized as the same one");
  assert.equal(formatUserMessages(mergeUserMessages(carried, []), 1_500), block, "stable across compactions");

  const tight = carriedUserMessages(`s${formatUserMessages(["Goal", ...short], 500)}`);
  assert.equal(tight[0], "Goal");
  assert.equal(tight.at(-1), short.at(-1));
  assert.ok(tight.length < 41);
  assert.equal(formatUserMessages(["x"], 1), "");
});

test("a long request is carried whole while the budget has room, and cut only as much as needed", () => {
  const brief = `Goal\n${"requirement line\n".repeat(700)}end`;
  assert.deepEqual(carriedUserMessages(`s${formatUserMessages([brief, "and be careful"], 6_000)}`), [brief, "and be careful"]);
  const block = formatUserMessages([brief, brief.replace("Goal", "Later")], 4_000);
  assert.ok(block.length <= 16_000 && block.length > 15_000, `uses the budget: ${block.length}`);
  // The user can talk about the plugin's own markup, and so can the model's summary.
  const quoted = `s\n<user-messages>\nan example${formatUserMessages([brief], 6_000)}`;
  assert.deepEqual(carriedUserMessages(quoted), [brief]);
  for (let limit = 500; limit < 512; limit++) {
    const emoji = "😀".repeat(2_000);
    const carried = carriedUserMessages(`s${formatUserMessages(["Goal", `${"x".repeat(limit - 500)}${emoji}`], 300)}`);
    assert.equal(carried[1], carried[1]!.toWellFormed());
    assert.equal(mergeUserMessages(carried, [`${"x".repeat(limit - 500)}${emoji}`]).length, 2, "a cut inside an emoji doesn't duplicate the message");
  }
});

test("carried user messages don't take room from the recent context", () => {
  const recent = `[User]: a\n\n${Array.from({ length: 60 }, (_, i) => `[Assistant]: ${i} ${"y".repeat(400)}`).join("\n\n")}`;
  const kept = (block: string) => {
    const messages = [checkpointMessage(`S${block}${formatFileOperationsXml({ recentCoverage: covers(recent) })}`, recent)];
    trimRecentContext(messages as never, 5_000);
    return parseCheckpoint(messages[0]!.content[0]!.text)!.recent!.length;
  };
  assert.equal(kept(formatUserMessages(Array.from({ length: 300 }, (_, i) => `${i} ${"z".repeat(60)}`), 6_000)), kept(""));
});
