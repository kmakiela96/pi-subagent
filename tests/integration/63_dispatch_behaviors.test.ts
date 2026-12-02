import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { mkTmpDir } from "../support/paths.ts";
import { agentDefinition } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { ev, MESSAGE_START, type FakePiChunk } from "../support/fake-pi-script.ts";
import { makeResolvedConfig, fakeInvocation, fakePiScriptEnv } from "../support/unit-harness.ts";
import { parseSubagentDetails } from "../support/events.ts";
import { importSrc, SRC_FILES } from "../support/src.ts";
import { messageScript, makeDispatchEnv, withEnv, dispatchOnce, type DispatchEnv, type DispatchOnceExtras, type DispatchOnceResult } from "../support/dispatch-harness.ts";
import type { DisplayItem, PiInvocation, SubagentParams, TaskRequest, TaskStatus } from "../support/types.ts";

const { runTask, newRunningResult, resolveCwd } = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

const dispatch = (env: DispatchEnv, params: SubagentParams, extras: DispatchOnceExtras = {}): Promise<DispatchOnceResult> =>
	dispatchOnce(env, params, {}, extras);

const errEnd = (errorMessage: string): string => ev.messageEnd("", { content: [], stopReason: "error", errorMessage });
const textOf = (items: readonly DisplayItem[]): string => items.map((d) => (d.type === "text" ? d.text : "")).join("");

test("error after partial text: body keeps the text, then a blank line and 'error: <error>'", async () => {
	const env = makeDispatchEnv("db1", { script: messageScript({ chunks: [MESSAGE_START, ev.messageEnd("partial text"), errEnd("boom")] }) });
	agentDefinition(env.root, "a", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }] });
	const res = at(r.details.results, 0);
	assert.equal<TaskStatus>(res.status, "failed");
	assert.equal(res.error, "boom");
	assert.ok(r.text.includes("partial text\n\nerror: boom"), r.text);
});

test("many tool calls with a short final answer report truncated: no", async () => {
	const chunks: FakePiChunk[] = [MESSAGE_START];
	for (let i = 0; i < 300; i++) chunks.push(ev.toolStart("bash", { cmd: "y".repeat(500), i }, `t${i}`));
	chunks.push(ev.messageEnd("short answer"));
	const env = makeDispatchEnv("db2", { global: { retainedBytesPerTask: 4096 }, script: messageScript({ chunks }) });
	agentDefinition(env.root, "a", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }] });
	const res = at(r.details.results, 0);
	assert.equal<TaskStatus>(res.status, "ok", res.error ?? "");
	assert.equal(res.retainedTruncated, false);
	assert.match(r.text, /truncated: no/);
	assert.doesNotMatch(r.text, /truncated: yes/);
	assert.ok(r.text.includes("short answer"));
});

test("progress snapshots copy displayItems: earlier snapshots are not mutated by later deltas", async () => {
	const env = makeDispatchEnv("db3", {
		script: messageScript({ chunks: [MESSAGE_START, ev.textDelta("one "), ev.textDelta("two "), ev.textDelta("three"), ev.messageEnd("one two three")], delayMsBetweenChunks: 60 }),
	});
	agentDefinition(env.root, "a", { tools: ["read"] });
	const snaps: string[] = [];
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }] }, {
		onUpdate: (u) => void snaps.push(textOf(at(parseSubagentDetails(u.details).results, 0).displayItems)),
	});
	assert.equal<TaskStatus>(at(r.details.results, 0).status, "ok");
	const final = textOf(at(r.details.results, 0).displayItems);
	assert.equal(final, "one two three");
	assert.ok(snaps.some((s) => s.length > 0 && s.length < final.length), JSON.stringify(snaps));
	assert.ok(snaps.includes("one "), JSON.stringify(snaps));
});

const MIXED_EXTRAS = [{ agent: "a" }, { task: "x" }, { cwd: "." }, { model: "p/m" }, { agent: "a", task: "x" }] as const satisfies readonly Omit<SubagentParams, "tasks">[];

test("mixing non-empty tasks with single fields is refused with the exact message, nothing spawned", async () => {
	const msg = "subagent: provide either tasks: [{agent, task}] or a single agent/task, not both";
	for (const extra of MIXED_EXTRAS) {
		const env = makeDispatchEnv("db4", { capture: "cap.jsonl" });
		agentDefinition(env.root, "a", { tools: ["read"] });
		const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }], ...extra });
		assert.equal(r.out.isError, true, JSON.stringify(extra));
		assert.equal(r.text, msg, JSON.stringify(extra));
		assert.equal(r.argvs.length, 0);
	}
});

test("an empty tasks array alongside agent/task falls back to the single form", async () => {
	const env = makeDispatchEnv("db4b", { capture: "cap.jsonl" });
	agentDefinition(env.root, "a", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [], agent: "a", task: "t" });
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.argvs.length, 1);
});

test("maxTasks: more tasks than the global limit is refused, nothing spawned; at the limit it runs", async () => {
	const env = makeDispatchEnv("db5", { global: { maxTasks: 2 }, capture: "cap.jsonl" });
	agentDefinition(env.root, "a", { tools: ["read"] });
	const t = { agent: "a", task: "t" };
	const over = await dispatch(env, { tasks: [t, t, t] });
	assert.equal(over.out.isError, true);
	assert.equal(over.text, "subagent: 3 tasks exceeds maxTasks (2)");
	assert.equal(over.argvs.length, 0);
	const ok = await dispatch(env, { tasks: [t, t] });
	assert.equal(ok.out.isError, false, ok.text);
	assert.equal(ok.argvs.length, 2);
});

test("maxTasks: a lower per-agent override constrains any batch that includes that agent", async () => {
	const env = makeDispatchEnv("db5b", { global: { maxTasks: 4, agents: { small: { maxTasks: 1 } } }, capture: "cap.jsonl" });
	agentDefinition(env.root, "small", { tools: ["read"] });
	agentDefinition(env.root, "big", { tools: ["read"] });
	const s = { agent: "small", task: "t" };
	const b = { agent: "big", task: "t" };
	const mixed = await dispatch(env, { tasks: [s, b] });
	assert.equal(mixed.out.isError, true);
	assert.equal(mixed.text, "subagent: 2 tasks exceeds maxTasks (1)");
	assert.equal(mixed.argvs.length, 0);
	const twice = await dispatch(env, { tasks: [s, s] });
	assert.equal(twice.text, "subagent: 2 tasks exceeds maxTasks (1)");
	const bigs = await dispatch(env, { tasks: [b, b, b] });
	assert.equal(bigs.out.isError, false, bigs.text);
	assert.equal(bigs.argvs.length, 3);
	const one = await dispatch(env, { tasks: [s] });
	assert.equal(one.out.isError, false, one.text);
});

test("non-zero exit after message_start is failed, never load-failure", async () => {
	const chunkSets: readonly (readonly FakePiChunk[])[] = [[MESSAGE_START], [MESSAGE_START, ev.textDelta("partial")]];
	for (const chunks of chunkSets) {
		const env = makeDispatchEnv("db6", { script: messageScript({ chunks, exitCode: 3 }) });
		agentDefinition(env.root, "a", { tools: ["read"] });
		const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }] });
		const res = at(r.details.results, 0);
		assert.equal<TaskStatus>(res.status, "failed");
		assert.equal(res.exitCode, 3);
		assert.doesNotMatch(r.text, /load-failure/);
	}
});

test("non-zero exit with no message_start is load-failure", async () => {
	const env = makeDispatchEnv("db6b", { script: messageScript({ chunks: [], exitCode: 1 }) });
	agentDefinition(env.root, "a", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }] });
	assert.equal<TaskStatus>(at(r.details.results, 0).status, "load-failure");
});

test("contextFiles with a cwdAllowlist-admitted cwd forces --no-context-files and says so", async () => {
	const outside = fs.realpathSync(mkTmpDir("db7-outside-"));
	const env = makeDispatchEnv("db7", { global: { cwdAllowlist: [outside] }, capture: "cap.jsonl" });
	agentDefinition(env.root, "a", { tools: ["read"], contextFiles: true });
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", cwd: outside }] });
	assert.equal(r.out.isError, false, r.text);
	assert.ok(at(r.argvs, 0).includes("--no-context-files"));
	const res = at(r.details.results, 0);
	assert.equal(res.forcedNoContextFiles, true);
	assert.equal(res.viaAllowlist, true);
	assert.match(r.text, /context files were force-suppressed/);
});

test("contextFiles with a cwd inside the containment root keeps context files and adds no note", async () => {
	const outside = fs.realpathSync(mkTmpDir("db7b-outside-"));
	const env = makeDispatchEnv("db7b", { global: { cwdAllowlist: [outside] }, capture: "cap.jsonl" });
	agentDefinition(env.root, "a", { tools: ["read"], contextFiles: true });
	const sub = path.join(env.project, "sub");
	fs.mkdirSync(sub);
	const cwds: readonly (string | undefined)[] = [undefined, sub];
	for (const cwd of cwds) {
		assert.ok(env.capture);
		fs.writeFileSync(env.capture, "");
		const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", ...(cwd ? { cwd } : {}) }] });
		assert.equal(r.out.isError, false, r.text);
		assert.ok(!at(r.argvs, 0).includes("--no-context-files"), String(cwd));
		const res = at(r.details.results, 0);
		assert.equal(res.forcedNoContextFiles, false);
		assert.equal(res.viaAllowlist, false);
		assert.doesNotMatch(r.text, /force-suppressed/);
	}
});

test("a sibling git worktree of the parent cwd is outside the containment root and rejected", () => {
	const base = fs.realpathSync(mkTmpDir("db8-"));
	const main = path.join(base, "main");
	const sibling = path.join(base, "wt");
	fs.mkdirSync(main);
	const git = (...a: string[]): Buffer | null => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: main, stdio: "ignore" });
	git("init", "-q");
	fs.writeFileSync(path.join(main, "f"), "x");
	git("add", ".");
	git("commit", "-q", "-m", "i");
	git("worktree", "add", "-q", sibling);
	const res = resolveCwd(sibling, main, makeResolvedConfig(), { kind: "top-level" });
	assert.ok(!res.ok);
	assert.match(res.error, /outside the containment root/);
	const inner = path.join(main, "sub");
	fs.mkdirSync(inner);
	assert.equal(resolveCwd(inner, main, makeResolvedConfig(), { kind: "top-level" }).ok, true);
});

test("an aborted task keeps its partial streamed text, in details and in the body", async () => {
	const env = makeDispatchEnv("db9", {
		script: messageScript({ chunks: [MESSAGE_START, ev.textDelta("partial streamed"), ev.textDelta(" never-sent"), "\n"], delayMsBetweenChunks: 700 }),
	});
	agentDefinition(env.root, "a", { tools: ["read"] });
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 1000);
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }] }, { signal: ac.signal });
	const res = at(r.details.results, 0);
	assert.equal<TaskStatus>(res.status, "aborted");
	assert.ok(res.retainedText.includes("partial streamed"), JSON.stringify(res.retainedText));
	assert.ok(r.text.includes("partial streamed"), r.text);
});

test("abort and batch timeout on the same task yield exactly one status", async () => {
	const projectDir = mkTmpDir("db10-project-");
	const root = mkTmpDir("db10-agents-");
	const def = agentDefinition(root, "d", { tools: [] });
	const ac = new AbortController();
	ac.abort();
	const request: TaskRequest = { agent: "d", task: "t" };
	const result = await withEnv(fakePiScriptEnv(messageScript({ chunks: [MESSAGE_START], hangMs: 5000 })), () =>
		runTask({
			invocation: fakeInvocation(),
			agent: def,
			request,
			index: 0,
			parentCwd: projectDir,
			agentDir: root,
			config: makeResolvedConfig(),
			signal: ac.signal,
			batchDeadline: Date.now() - 1,
			result: newRunningResult(0, request),
		}),
	);
	assert.equal(typeof result.status, "string");
	assert.equal<TaskStatus>(result.status, "timeout:batchAbsoluteMs");
	assert.equal(result.running, false);
});

test("spawn ENOENT: status is exactly failed with the documented error prefix, not load-failure", async () => {
	const projectDir = mkTmpDir("db11-project-");
	const root = mkTmpDir("db11-agents-");
	const def = agentDefinition(root, "d", { tools: [] });
	const invocation: PiInvocation = { command: path.join(projectDir, "no-such-binary"), prefixArgs: [], description: "broken" };
	const request: TaskRequest = { agent: "d", task: "t" };
	const result = await runTask({
		invocation,
		agent: def,
		request,
		index: 0,
		parentCwd: projectDir,
		agentDir: root,
		config: makeResolvedConfig(),
		result: newRunningResult(0, request),
	});
	assert.equal<TaskStatus>(result.status, "failed");
	assert.match(result.error ?? "", /^failed to spawn subagent process: .*ENOENT/);
	assert.equal(result.running, false);
});

test("stderr is kept to its last 8192 chars and never starts on half a surrogate pair", async () => {
	const projectDir = mkTmpDir("db12-project-");
	const root = mkTmpDir("db12-agents-");
	const script = path.join(projectDir, "stderr-child.mjs");
	fs.writeFileSync(
		script,
		`process.stdin.resume();process.stdin.on("data",()=>{});process.stderr.write("xx"+"\\u{1F600}".repeat(5000)+"z",()=>process.exit(0));\n`,
	);
	const def = agentDefinition(root, "d", { tools: [] });
	const invocation: PiInvocation = { command: process.execPath, prefixArgs: [script], description: "stderr child" };
	const request: TaskRequest = { agent: "d", task: "t" };
	const result = await runTask({
		invocation,
		agent: def,
		request,
		index: 0,
		parentCwd: projectDir,
		agentDir: root,
		config: makeResolvedConfig(),
		result: newRunningResult(0, request),
	});
	const s = result.stderr;
	assert.ok(s.length <= 8192, String(s.length));
	assert.ok(s.length >= 8191, String(s.length));
	assert.equal(s.isWellFormed(), true);
	assert.ok(s.endsWith("z"));
	const first = s.charCodeAt(0);
	assert.ok(!(first >= 0xdc00 && first <= 0xdfff));
});
