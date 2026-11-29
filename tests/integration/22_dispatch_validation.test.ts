import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentDefinition, invalidJson, type AgentSpec, type WriteTemplateConfig } from "../support/agents.ts";
import type { SubagentJson } from "../support/config.ts";
import { makeDispatchEnv, dispatchCounted as dispatch, type DispatchEnv } from "../support/dispatch-harness.ts";

function setup(agents: Readonly<Record<string, AgentSpec>>, { global }: { readonly global?: SubagentJson } = {}): DispatchEnv {
	const env = makeDispatchEnv("dv", { extensionsDir: true, log: true, ...(global ? { global } : {}) });
	for (const [name, spec] of Object.entries(agents)) {
		agentDefinition(env.root, name, spec);
	}
	for (const ext of new Set(Object.values(agents).flatMap((a) => a.extensions ?? []))) {
		fs.mkdirSync(path.join(env.agentDir, "extensions", ext), { recursive: true });
		fs.writeFileSync(path.join(env.agentDir, "extensions", ext, "index.ts"), "export default function () {}\n");
	}
	return env;
}

const WRITE = { write: { blockedPaths: ["src/**"] } } satisfies Record<string, WriteTemplateConfig>;

test("restricted write + bash (run G) is rejected, nothing spawned, both tools and both resolutions named", async () => {
	const env = setup({ g: { tools: ["write", "bash"], toolConfigs: WRITE } });
	const r = await dispatch(env, [{ agent: "g", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /agent "g"/);
	assert.match(r.text, /"bash".*"write"|"write".*"bash"/s);
	assert.match(r.text, /drop "bash" from the agent's tools/);
	assert.match(r.text, /tools\/bash\.config\.json/);
});

test("restricted write + edit (run H2) is rejected, nothing spawned", async () => {
	const env = setup({ h: { tools: ["write", "edit"], toolConfigs: WRITE } });
	const r = await dispatch(env, [{ agent: "h", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /"edit"/);
	assert.match(r.text, /drop "edit"/);
});

test("restricted agent with ck_index is rejected at dispatch regardless of blockedPaths and cwd", async () => {
	const env = setup({
		ci: { tools: ["write", "ck_index"], toolConfigs: WRITE },
		ci2: { tools: ["write", "ck_index"], toolConfigs: { write: { blockedPaths: [] } } },
	});
	fs.mkdirSync(path.join(env.project, "sub"));
	for (const agent of ["ci", "ci2"]) {
		for (const cwd of [undefined, "sub"]) {
			const r = await dispatch(env, [{ agent, task: "t", cwd }]);
			assert.equal(r.out.isError, true);
			assert.equal(r.spawned, 0);
			assert.match(r.text, /"ck_index"/);
		}
	}
});

test("with injected knownExtensionTools, unrestricted ck_index and restricted ck_semantic/ck_hybrid dispatch fine (relies on the injection, not on built-in knowledge)", async () => {
	const env = setup({
		u: { tools: ["read", "ck_index"] },
		r: { tools: ["write", "ck_semantic", "ck_hybrid"], toolConfigs: WRITE, extensions: ["ck-pi-extension"] },
	}, { global: { knownExtensionTools: { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] } } });
	const r = await dispatch(env, [{ agent: "u", task: "t" }, { agent: "r", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 2);
});

test("valid restricted write-only agent is accepted and spawns", async () => {
	const env = setup({ ok: { tools: ["read", "write"], toolConfigs: WRITE } });
	const r = await dispatch(env, [{ agent: "ok", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 1);
});

test("an empty blockedPaths array is schema-valid and accepted", async () => {
	const env = setup({ ok: { tools: ["write"], toolConfigs: { write: { blockedPaths: [] } } } });
	const r = await dispatch(env, [{ agent: "ok", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 1);
});

test("typo'd key is rejected naming file, key and expected shape", async () => {
	const env = setup({ t: { tools: ["write"], toolConfigs: { write: invalidJson({ blockedPath: ["src/**"] }) } } });
	const r = await dispatch(env, [{ agent: "t", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /write\.config\.json/);
	assert.match(r.text, /blockedPath/);
	assert.match(r.text, /did you mean "blockedPaths"\?/);
	assert.match(r.text, /Allowed top-level keys/);
});

test("config for a tool absent from tools: is rejected", async () => {
	const env = setup({ u: { tools: ["read"], toolConfigs: WRITE } });
	const r = await dispatch(env, [{ agent: "u", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /write\.config\.json.*absent from the tools: list/s);
});

test("config with no matching template is rejected", async () => {
	const env = setup({ n: { tools: ["read", "mystery"], toolConfigs: { mystery: invalidJson({ a: 1 }) } } });
	const r = await dispatch(env, [{ agent: "n", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /mystery\.config\.json.*No template for tool "mystery"/s);
});

test("stray entry in tools/ is rejected by validation and never spawned", async () => {
	const strays = [
		["write.conf.json", "{}", /write\.conf\.json/],
		["notes.txt", "x", /notes\.txt/],
	] as const satisfies readonly (readonly [string, string, RegExp])[];
	for (const [name, content, re] of strays) {
		const env = setup({ s: { tools: ["write"], toolConfigs: WRITE, rawToolFiles: { [name]: content } } });
		const r = await dispatch(env, [{ agent: "s", task: "t" }]);
		assert.equal(r.out.isError, true);
		assert.equal(r.spawned, 0);
		assert.match(r.text, re);
	}
});

test("unclassified extension tool beside restricted write is rejected; knownExtensionTools classifies it", async () => {
	const agents = { x: { tools: ["write", "mystery_tool"], toolConfigs: WRITE, extensions: ["someext"] } };
	let env = setup(agents);
	let r = await dispatch(env, [{ agent: "x", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /mystery_tool/);
	env = setup(agents, { global: { knownExtensionTools: { someext: ["mystery_tool"] } } });
	r = await dispatch(env, [{ agent: "x", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 1);
});

test("one invalid task in a batch refuses the whole batch with nothing spawned", async () => {
	const env = setup({
		good1: { tools: ["read"] },
		good2: { tools: ["write"], toolConfigs: WRITE },
		bad: { tools: ["write", "bash"], toolConfigs: WRITE },
	});
	const r = await dispatch(env, [
		{ agent: "good1", task: "a" },
		{ agent: "good2", task: "b" },
		{ agent: "bad", task: "c" },
	]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /agent "bad"/);
	assert.doesNotMatch(r.text, /agent "good/);
});

test("agents without a tools/ directory behave as in P0", async () => {
	const env = setup({ plain: { tools: ["read", "bash", "edit"] } });
	const r = await dispatch(env, [{ agent: "plain", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 1);
});

test("tools is a regular file: dispatch refused naming the path", async () => {
	const env = setup({ f: { tools: ["read"] } });
	const tools = path.join(env.agentDir, "agents", "f", "tools");
	fs.writeFileSync(tools, "not a directory");
	const r = await dispatch(env, [{ agent: "f", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.ok(r.text.includes(tools), r.text);
});

test("unreadable tools directory: dispatch refused naming the path", { skip: typeof process.getuid === "function" && process.getuid() === 0 }, async () => {
	const env = setup({ f: { tools: ["write"], toolConfigs: WRITE } });
	const tools = path.join(env.agentDir, "agents", "f", "tools");
	fs.chmodSync(tools, 0o000);
	try {
		const r = await dispatch(env, [{ agent: "f", task: "t" }]);
		assert.equal(r.out.isError, true);
		assert.equal(r.spawned, 0);
		assert.ok(r.text.includes(tools), r.text);
	} finally {
		fs.chmodSync(tools, 0o755);
	}
});

test("same agent repeated in a batch is validated once and accepted consistently", async () => {
	const env = setup({ ok: { tools: ["write"], toolConfigs: WRITE } });
	const r = await dispatch(env, [
		{ agent: "ok", task: "a" },
		{ agent: "ok", task: "b" },
	]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 2);
});

test("same bad agent repeated in a batch is rejected once with nothing spawned", async () => {
	const env = setup({ bad: { tools: ["write", "bash"], toolConfigs: WRITE } });
	const r = await dispatch(env, [
		{ agent: "bad", task: "a" },
		{ agent: "bad", task: "b" },
	]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /1 tool configuration problem/);
});

test("restricted project-scope agent is validated under agentScope both", async () => {
	const env = setup({});
	new ProjectTrustStore(env.agentDir).set(env.project, true);
	const root = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(root, { recursive: true });
	agentDefinition(root, "pj", { tools: ["write", "bash"], toolConfigs: WRITE });
	const r = await dispatch(env, [{ agent: "pj", task: "t" }], { params: { agentScope: "both" } });
	assert.equal(r.out.isError, true, r.text);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /agent "pj"/);
	assert.match(r.text, /"bash"/);
});

test("config edited between two dispatches is picked up", async () => {
	const env = setup({ e: { tools: ["write"], toolConfigs: WRITE } });
	let r = await dispatch(env, [{ agent: "e", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	fs.writeFileSync(path.join(env.agentDir, "agents", "e", "tools", "write.config.json"), JSON.stringify({ blockedPath: ["src/**"] }));
	r = await dispatch(env, [{ agent: "e", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /blockedPath/);
});

test("template-backed tool in tools/ but not in tools: reports the absence only, never the cross-list template clash", async () => {
	const env = setup(
		{ u: { tools: ["read"], toolConfigs: { grep: invalidJson({ a: 1 }) }, extensions: ["pi-fff"] } },
		{ global: { knownExtensionTools: { "pi-fff": ["grep"] } } },
	);
	const r = await dispatch(env, [{ agent: "u", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /absent from the tools: list/);
	assert.doesNotMatch(r.text, /is template-backed/);
});
