import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { agentDefinition, type AgentSpec } from "../support/agents.ts";
import type { SubagentJson } from "../support/config.ts";
import { at } from "../support/at.ts";
import {
	capturesOf,
	dispatchOnce,
	extensionArgs,
	loadExtension,
	MESSAGE_START,
	messageScript,
	spawnCountOf,
	makeDispatchEnv,
	withEnv,
	type DispatchEnv,
} from "../support/dispatch-harness.ts";
import { startCoordinator } from "../support/budget-fixture.ts";
import { mkTmpDir } from "../support/paths.ts";
import { DEADLINE_MARGIN_MS } from "../../extensions/subagent/policy/depth.ts";
import { DEFAULT_CONFIG, limitsFromConfig, type LoadedConfig, type NestingLimits } from "../../extensions/subagent/shared/config.ts";
import * as nesting from "../../extensions/subagent/shared/nesting.ts";

const MAX_CHARS = nesting.MAX_NESTING_ENV_CHARS;
const coordinator = await startCoordinator(64);
const NESTER: AgentSpec = { tools: ["read", "subagent"], depth: 1 };

function build(agents: Readonly<Record<string, AgentSpec>>, global?: SubagentJson): DispatchEnv {
	const env = makeDispatchEnv("nd", { log: true, capture: "cap.jsonl", ...(global ? { global } : {}) });
	for (const [name, spec] of Object.entries(agents)) agentDefinition(env.root, name, { description: `${name} desc`, ...spec });
	return env;
}

function childOf(env: DispatchEnv, index = 0): { argv: readonly string[]; env: Readonly<Record<string, string>> } {
	return at(capturesOf(env), index);
}

interface NestedOptions {
	readonly remainingDepth?: number;
	readonly limits?: Partial<NestingLimits>;
	readonly deadlineAt?: number;
	readonly trusted?: boolean;
	readonly restrictedByAllowlist?: boolean;
	readonly containmentRoot?: string;
	readonly tag?: string;
}

function nestedEnv(o: NestedOptions = {}): Record<string, string> {
	const pid = process.ppid;
	const cfg: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
	const ctx: nesting.NestingContext = {
		version: 2,
		parentPid: pid,
		tag: "outer-tag",
		remainingDepth: o.remainingDepth ?? 1,
		budget: { ...coordinator.handle },
		deadlineAt: o.deadlineAt ?? Date.now() + 600_000,
		toolIdleMs: 60_000,
		containmentRoot: o.containmentRoot ?? fs.realpathSync(os.tmpdir()),
		restrictedByAllowlist: o.restrictedByAllowlist ?? false,
		trusted: o.trusted ?? false,
		profile: { tools: ["read", "subagent"], blockedSets: {}, cliConfigs: {}, skills: [], extensions: [], model: null },
		limits: { ...limitsFromConfig(cfg), ...o.limits },
	};
	return {
		PI_SUBAGENT_PARENT_PID: String(pid),
		PI_SUBAGENT_TAG: o.tag ?? "outer-tag",
		PI_SUBAGENT_TEMP_DIR: "/nonexistent/outer-temp",
		PI_SUBAGENT_NESTING: nesting.encodeNestingContext(ctx),
	};
}

function contextOf(c: { env: Readonly<Record<string, string>> }): nesting.NestingContext {
	const pid = Number(c.env["PI_SUBAGENT_PARENT_PID"]);
	const decoded = nesting.decodeNestingContext(c.env["PI_SUBAGENT_NESTING"] ?? "", { parentPid: pid, tag: c.env["PI_SUBAGENT_TAG"] });
	assert.ok(decoded.ok);
	return decoded.context;
}

test("top level: only a child with effective depth above 0 gets the dispatcher, its tool and a bound context", async () => {
	const env = build({ nester: NESTER, leaf: { tools: ["read"] } });
	const before = Date.now();
	const r = await dispatchOnce(env, { tasks: [{ agent: "nester", task: "t" }, { agent: "leaf", task: "t" }] });
	const after = Date.now();
	assert.equal(r.out.isError, false, r.text);
	const caps = capturesOf(env);
	const byTools = (tools: string) => at(caps.filter((c) => c.argv.includes(tools)), 0);
	const nester = byTools("read,subagent");
	const leaf = byTools("read");

	assert.ok(extensionArgs(nester.argv).some((p) => p.endsWith("/extensions/subagent/index.ts")));
	assert.ok(nester.argv.includes("--no-extensions"));
	const ctx = contextOf(nester);
	assert.equal(ctx.remainingDepth, 1);
	assert.equal(ctx.parentPid, process.pid);
	assert.equal(ctx.trusted, false);
	assert.equal(ctx.limits.maxTasks, 8);
	assert.equal(ctx.profile.tools.join(","), "read,subagent");
	assert.equal(ctx.restrictedByAllowlist, false);
	const batch = Math.min(DEFAULT_CONFIG.timeouts.batchAbsoluteMs, DEFAULT_CONFIG.timeouts.toolAbsoluteMs);
	assert.ok(ctx.deadlineAt >= before + batch - DEADLINE_MARGIN_MS, `${ctx.deadlineAt} too early`);
	assert.ok(ctx.deadlineAt <= after + batch - DEADLINE_MARGIN_MS, `${ctx.deadlineAt} too late`);
	assert.equal(fs.realpathSync(ctx.containmentRoot), fs.realpathSync(env.project));

	assert.ok(!extensionArgs(leaf.argv).some((p) => p.endsWith("/extensions/subagent/index.ts")));
	assert.equal("PI_SUBAGENT_NESTING" in leaf.env, false);
	assert.equal(leaf.env["PI_SUBAGENT_PARENT_PID"], String(process.pid));
});

test("top level: a stray nesting variable in the session's own environment is not passed to a leaf child and does not alter limits", async () => {
	const env = build({ leaf: { tools: ["read"] } }, { maxTasks: 1 });
	const stray = nestedEnv();
	const r = await withEnv({ PI_SUBAGENT_NESTING: stray.PI_SUBAGENT_NESTING }, () =>
		dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }, { agent: "leaf", task: "t" }] }),
	);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /2 tasks exceeds maxTasks \(1\)/);
	const ok = await withEnv({ PI_SUBAGENT_NESTING: stray.PI_SUBAGENT_NESTING }, () => dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }] }));
	assert.equal(ok.out.isError, false, ok.text);
	assert.equal("PI_SUBAGENT_NESTING" in childOf(env).env, false);
});

test("nested dispatcher: loads only for a valid context, uses the carried limits, and is the parent of its own children", async () => {
	const env = build({ leaf: { tools: ["read"] }, nester: NESTER }, { maxTasks: 8 });
	const registered = async (vars: Record<string, string | undefined>) =>
		withEnv(vars, async () => {
			const api = await loadExtension();
			return api.state;
		});
	const nestedVars = nestedEnv({ limits: { maxTasks: 1 } });
	const ok = await registered(nestedVars);
	assert.ok(ok.tool);
	assert.deepEqual(Object.keys(ok.tools), ["subagent"]);
	assert.deepEqual(Object.keys(ok.commands), []);

	const r = await withEnv(nestedVars, () => dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }, { agent: "leaf", task: "t" }] }));
	assert.equal(r.out.isError, true);
	assert.match(r.text, /2 tasks exceeds maxTasks \(1\)/);

	const one = await withEnv(nestedVars, () => dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }] }));
	assert.equal(one.out.isError, false, one.text);
	const grandchild = childOf(env);
	assert.equal(grandchild.env["PI_SUBAGENT_PARENT_PID"], String(process.pid));
	assert.notEqual(grandchild.env["PI_SUBAGENT_PARENT_PID"], nestedVars["PI_SUBAGENT_PARENT_PID"]);
	assert.notEqual(grandchild.env["PI_SUBAGENT_TAG"], "outer-tag");
	const temp = grandchild.env["PI_SUBAGENT_TEMP_DIR"] ?? "";
	assert.match(temp, /pi-subagent-/);
	assert.notEqual(temp, "/nonexistent/outer-temp");
	assert.equal("PI_SUBAGENT_NESTING" in grandchild.env, false);
});

test("nested dispatcher: a rejected context loads nothing and reports only a fixed message, never the context's content", async () => {
	const secret = "hunter2-cli-secret";
	const vars = { ...nestedEnv(), PI_SUBAGENT_NESTING: `{"cliConfigs":{"jira":"${secret}"` };
	const written: string[] = [];
	const realWrite = process.stderr.write;
	process.stderr.write = ((chunk: string | Uint8Array): boolean => {
		written.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	let state;
	try {
		state = await withEnv(vars, async () => (await loadExtension()).state);
	} finally {
		process.stderr.write = realWrite;
	}
	assert.equal(state.tool, null);
	assert.deepEqual(Object.keys(state.tools), []);
	assert.deepEqual(written, ["subagent: dispatcher not loaded: the nesting context received from the dispatching session was rejected\n"]);
});

test("nested dispatcher: the received deadline caps the batch even when the local batch limit is far longer", async () => {
	const slow = messageScript({ chunks: [MESSAGE_START, "", "", ""], delayMsBetweenChunks: 30_000 });
	const env = makeDispatchEnv("nd-dl", { log: true, capture: "cap.jsonl", script: slow });
	agentDefinition(env.root, "leaf", { tools: ["read"] });
	const t0 = Date.now();
	const r = await withEnv(nestedEnv({ deadlineAt: t0 + 1_500 }), () => dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }] }));
	assert.equal(at(r.details.results, 0).status, "timeout:batchAbsoluteMs");
	assert.ok(Date.now() - t0 < 20_000);
});

test("top level: the child's trusted flag is the local trust decision, and an allowlist admission and containment root are carried", async () => {
	const rows: Array<[string, boolean]> = [
		["untrusted project", false],
		["trusted project", true],
	];
	for (const [name, trusted] of rows) {
		const env = build({ nester: NESTER });
		if (trusted) new ProjectTrustStore(env.agentDir).set(env.project, true);
		const r = await dispatchOnce(env, { tasks: [{ agent: "nester", task: "t" }] });
		assert.equal(r.out.isError, false, `${name}: ${r.text}`);
		assert.equal(contextOf(childOf(env)).trusted, trusted, name);
	}

	const allowed = mkTmpDir("nd-allow-");
	const env = build({ nester: NESTER }, { cwdAllowlist: [allowed] });
	const r = await dispatchOnce(env, { tasks: [{ agent: "nester", task: "t", cwd: allowed }] });
	assert.equal(r.out.isError, false, r.text);
	const ctx = contextOf(childOf(env));
	assert.equal(ctx.restrictedByAllowlist, true);
	assert.equal(fs.realpathSync(ctx.containmentRoot), fs.realpathSync(env.project));
});

test("top level: a context that cannot be built fails the task cleanly, spawns nothing and leaks no configuration", async () => {
	const secret = "SECRET-BLOCKED-GLOB-";
	const env = build({ nester: { ...NESTER, tools: ["write", "subagent"], toolConfigs: { write: { blockedPaths: [`${secret}${"x".repeat(MAX_CHARS)}`] } } } });
	const r = await dispatchOnce(env, { tasks: [{ agent: "nester", task: "t" }] });
	assert.equal(r.out.isError, true, r.text);
	assert.equal(at(r.details.results, 0).status, "failed");
	assert.match(r.text, /could not build the nesting context/);
	assert.ok(!r.text.includes(secret));
	assert.equal(spawnCountOf(env), 0);
});

test("nested dispatcher: a child that would have depth 0 gets no dispatcher, however its definition reads", async () => {
	const env = build({ nester: NESTER, only: { tools: ["subagent"], depth: 1 } });
	const r = await withEnv(nestedEnv(), () => dispatchOnce(env, { tasks: [{ agent: "nester", task: "t" }, { agent: "only", task: "t" }] }));
	assert.equal(r.out.isError, false, r.text);
	const caps = capturesOf(env);
	assert.equal(caps.length, 2);
	for (const c of caps) {
		assert.ok(!extensionArgs(c.argv).some((p) => p.endsWith("/extensions/subagent/index.ts")));
		assert.equal("PI_SUBAGENT_NESTING" in c.env, false);
	}
	assert.deepEqual(caps.map((c) => c.argv.includes("--no-tools")).sort(), [false, true]);
	assert.ok(caps.some((c) => c.argv[c.argv.indexOf("--tools") + 1] === "read"));
});

test("an agent whose depth is invalid is refused before any spawn, so it can never get a dispatcher", async () => {
	const env = build({ odd: { tools: ["read", "subagent"], extraFrontmatter: { depth: "deep" } } });
	const r = await dispatchOnce(env, { tasks: [{ agent: "odd", task: "t" }] });
	const caps = capturesOf(env);
	for (const c of caps) assert.ok(!extensionArgs(c.argv).some((p) => p.endsWith("/extensions/subagent/index.ts")));
	assert.equal(r.out.isError, true, r.text);
	assert.equal(caps.length, 0);
});

test("a user-listed subagent extension is still refused; the harness adds the dispatcher, not the definition", async () => {
	const env = build({ sneaky: { tools: ["read"], extensions: ["subagent"] } });
	const r = await dispatchOnce(env, { tasks: [{ agent: "sneaky", task: "t" }] });
	assert.equal(r.out.isError, true);
	assert.match(r.text, /is this dispatcher itself/);
});

test("with maxDepth 0 in the configuration no child gets the dispatcher and a depth-0 agent gets no extra env", async () => {
	const env = build({ leaf: { tools: ["read"] } }, { maxDepth: 0 });
	const r = await dispatchOnce(env, { tasks: [{ agent: "leaf", task: "t" }] });
	assert.equal(r.out.isError, false, r.text);
	const c = childOf(env);
	assert.equal("PI_SUBAGENT_NESTING" in c.env, false);
	assert.ok(!extensionArgs(c.argv).some((p) => p.endsWith("/extensions/subagent/index.ts")));
});
