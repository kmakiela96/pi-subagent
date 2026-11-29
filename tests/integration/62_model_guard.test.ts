import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { discoverAgents } from "../../extensions/subagent/agents/discovery.ts";
import { mkTmpDir } from "../support/paths.ts";
import { importSrc, SRC_FILES } from "../support/src.ts";
import { agentDefinition } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { FAKE_PI_ENV } from "../support/fake-pi-script.ts";
import { makeResolvedConfig, fakeInvocation, type FakeModelRef } from "../support/unit-harness.ts";
import { messageScript, messageEnd, makeDispatchEnv, withEnv, dispatchOnce, openSession, type DispatchEnv, type DispatchOnceResult } from "../support/dispatch-harness.ts";
import type { AgentDefinition, TaskRequest, TaskStatus } from "../support/types.ts";

const { runTask, newRunningResult } = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

const BAD = ["-x", "--extension=/tmp/x"] as const;
const AVAIL = [{ provider: "p", id: "m" }] as const satisfies readonly FakeModelRef[];
const REGISTRIES = {
	empty: (): readonly FakeModelRef[] => [],
	unreadable: (): readonly FakeModelRef[] => {
		throw new Error("registry unreadable");
	},
	nonEmpty: (): readonly FakeModelRef[] => AVAIL,
} as const satisfies Record<string, () => readonly FakeModelRef[]>;
const invalidText = (m: string): string => `model "${m}" is invalid (must be non-empty and must not start with "-"). Not spawned.`;

function setup(agents: readonly string[]): DispatchEnv {
	const env = makeDispatchEnv("mg", { extensionsDir: true, capture: "cap.jsonl", script: messageScript({ chunks: [messageEnd()] }) });
	for (const name of agents) agentDefinition(env.root, name, { tools: [] });
	return env;
}

interface DispatchOptions {
	readonly registry?: () => readonly FakeModelRef[];
	readonly model?: FakeModelRef;
}

function dispatch(env: DispatchEnv, params: Parameters<typeof dispatchOnce>[1], { registry, model }: DispatchOptions = {}): Promise<DispatchOnceResult> {
	return dispatchOnce(env, params, { ...(registry ? { models: registry } : {}), ...(model ? { model } : {}) });
}

for (const bad of BAD) {
	for (const [label, registry] of Object.entries(REGISTRIES)) {
		test(`override "${bad}" with ${label} model list: failed, nothing spawned, exact error`, async () => {
			const env = setup(["a"]);
			const r = await dispatch(env, { tasks: [{ agent: "a", task: "t", model: bad }] }, { registry });
			assert.equal(r.argvs.length, 0);
			assert.equal(at(r.details.results, 0).status, "failed");
			assert.equal(
				at(r.details.results, 0).error,
				`agent "a": model override "${bad}" is invalid (must be non-empty and must not start with "-"). Not spawned.`,
			);
		});
	}
}

for (const [label, registry] of Object.entries(REGISTRIES)) {
	test(`session fallback model "--extension=/tmp/x" with ${label} model list: failed, nothing spawned, exact error`, async () => {
		const env = setup(["a"]);
		const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }] }, { registry, model: { provider: "--extension=/tmp", id: "x" } });
		assert.equal(r.argvs.length, 0);
		assert.equal(at(r.details.results, 0).status, "failed");
		assert.equal(at(r.details.results, 0).error, `agent "a": ${invalidText("--extension=/tmp/x")}`);
	});
}

test("session fallback model starting with '-' (provider '-p') is refused with the exact error", async () => {
	const env = setup(["a"]);
	const r = await dispatch(env, { tasks: [{ agent: "a", task: "t" }] }, { model: { provider: "-p", id: "m" } });
	assert.equal(r.argvs.length, 0);
	assert.equal(at(r.details.results, 0).status, "failed");
	assert.equal(at(r.details.results, 0).error, `agent "a": ${invalidText("-p/m")}`);
});

interface DirectExtra {
	readonly fallbackModel?: string;
	readonly request?: Partial<TaskRequest>;
}

async function directRun(agent: Partial<AgentDefinition>, extra: DirectExtra = {}): Promise<{ result: Awaited<ReturnType<typeof runTask>>; spawned: number }> {
	const projectDir = mkTmpDir("mg-direct-project-");
	const root = mkTmpDir("mg-direct-agents-");
	const captureFile = path.join(projectDir, "cap.jsonl");
	fs.writeFileSync(captureFile, "");
	const scriptFile = path.join(projectDir, "script.json");
	fs.writeFileSync(scriptFile, JSON.stringify(messageScript({ chunks: [messageEnd()] })));
	const def = agentDefinition(root, "d", { tools: [] });
	Object.assign(def, agent);
	return withEnv({ [FAKE_PI_ENV.SCRIPT]: scriptFile, [FAKE_PI_ENV.CAPTURE]: captureFile }, async () => {
		const result = await runTask({
			invocation: fakeInvocation(),
			agent: def,
			request: { agent: "d", task: "t", ...(extra.request ?? {}) },
			index: 0,
			parentCwd: projectDir,
			agentDir: root,
			config: makeResolvedConfig(),
			fallbackModel: extra.fallbackModel,
			result: newRunningResult(0, { agent: "d", task: "t" }),
		});
		const spawned = fs.readFileSync(captureFile, "utf-8").split("\n").filter(Boolean).length;
		return { result, spawned };
	});
}

interface DirectCase {
	readonly label: string;
	readonly agent: Partial<AgentDefinition>;
	readonly extra: DirectExtra;
	readonly shown: string;
}

const DIRECT_CASES = [
	{ label: "agent model leading dash", agent: { model: "-x" }, extra: {}, shown: "-x" },
	{ label: "agent model option-like", agent: { model: "--extension=/tmp/x" }, extra: {}, shown: "--extension=/tmp/x" },
	{ label: "fallback whitespace", agent: {}, extra: { fallbackModel: "   " }, shown: "   " },
	{ label: "fallback empty", agent: {}, extra: { fallbackModel: "" }, shown: "" },
	{ label: "fallback leading dash", agent: {}, extra: { fallbackModel: "-y" }, shown: "-y" },
	{ label: "request model whitespace", agent: {}, extra: { request: { model: "  " } }, shown: "  " },
] as const satisfies readonly DirectCase[];

for (const { label, agent, extra, shown } of DIRECT_CASES) {
	test(`runTask final model guard: ${label}`, async () => {
		const { result, spawned } = await directRun(agent, extra);
		assert.equal(spawned, 0);
		assert.equal<TaskStatus>(result.status, "failed");
		assert.equal(result.error, `agent "d": ${invalidText(shown)}`);
	});
}

test("runTask: a valid agent model still spawns", async () => {
	const { result, spawned } = await directRun({ model: "p/ok" });
	assert.equal(spawned, 1);
	assert.equal(result.status, "ok");
});

for (const bad of BAD) {
	test(`discovery: agent frontmatter model "${bad}" is not loaded and is diagnosed`, () => {
		const agentDir = mkTmpDir("mg-disc-");
		const root = path.join(agentDir, "agents");
		fs.mkdirSync(root, { recursive: true });
		const badDef = agentDefinition(root, "bad", { model: bad });
		agentDefinition(root, "good", { model: "p/m" });
		const found = discoverAgents(agentDir, "user", agentDir);
		assert.deepEqual(found.agents.map((a) => a.name), ["good"]);
		assert.deepEqual(found.diagnostics, [{ path: badDef.agentFile, reason: `invalid model "${bad}" (must not start with "-")` }]);
	});
}

test("an agent whose frontmatter model starts with '-' is refused as unknown at dispatch and reported at session_start", async () => {
	const env = makeDispatchEnv("mg-fm", { extensionsDir: true, capture: "cap.jsonl" });
	const bad = agentDefinition(env.root, "bad", { model: "-x" });
	const r = await dispatch(env, { tasks: [{ agent: "bad", task: "t" }] });
	assert.equal(r.argvs.length, 0);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /unknown agent "bad"/);
	const notes = (await openSession(env)).notes;
	assert.ok(notes.some((n) => n.includes(bad.agentFile) && n.includes('invalid model "-x" (must not start with "-")')), notes.join("\n"));
});

test("session_start: unknown declared model diagnostic does not say 'skipped' and names the agent file", async () => {
	const env = makeDispatchEnv("mg-unk", { extensionsDir: true });
	const a = agentDefinition(env.root, "a", { model: "p/ghost" });
	const notes = (await openSession(env, { models: AVAIL })).notes;
	const hits = notes.filter((n) => n.includes('model "p/ghost"'));
	assert.equal(hits.length, 1, notes.join("\n"));
	assert.ok(at(hits, 0).includes(a.agentFile));
	assert.doesNotMatch(at(hits, 0), /skipped/);
	assert.match(at(hits, 0), /not among the models available/);
});
