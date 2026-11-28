import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeAgentDefinition, makeFakeCtx } from "../support/unit-harness.mjs";
import { makeDispatchEnv, writeAgentWithConfigs, fakePiOverlay, withEnv, loadExtension, spawnCount } from "../support/dispatch-harness.mjs";

async function setup(agents, { global } = {}) {
	const env = makeDispatchEnv("dv", { extensionsDir: true, global, log: true });
	for (const [name, spec] of Object.entries(agents)) writeAgentWithConfigs(env.root, name, { tools: spec.tools, configs: spec.configs, raw: spec.raw, extensions: spec.extensions });
	for (const ext of new Set(Object.values(agents).flatMap((a) => a.extensions ?? []))) {
		fs.mkdirSync(path.join(env.agentDir, "extensions", ext), { recursive: true });
		fs.writeFileSync(path.join(env.agentDir, "extensions", ext, "index.ts"), "export default function () {}\n");
	}
	return env;
}

async function dispatch(env, tasks, extra = {}) {
	return withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const out = await state.tool.execute("c", { tasks, ...(extra.params ?? {}) }, undefined, undefined, makeFakeCtx({ cwd: env.project, ...(extra.ctx ?? {}) }));
		return { out, text: out.content[0].text, spawned: spawnCount(env.log) };
	});
}

const WRITE = { write: { blockedPaths: ["src/**"] } };

test("restricted write + bash (run G) is rejected, nothing spawned, both tools and both resolutions named", async () => {
	const env = await setup({ g: { tools: ["write", "bash"], configs: WRITE } });
	const r = await dispatch(env, [{ agent: "g", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /agent "g"/);
	assert.match(r.text, /"bash".*"write"|"write".*"bash"/s);
	assert.match(r.text, /drop "bash" from the agent's tools/);
	assert.match(r.text, /tools\/bash\.config\.json/);
});

test("restricted write + edit (run H2) is rejected, nothing spawned", async () => {
	const env = await setup({ h: { tools: ["write", "edit"], configs: WRITE } });
	const r = await dispatch(env, [{ agent: "h", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /"edit"/);
	assert.match(r.text, /drop "edit"/);
});

test("restricted agent with ck_index is rejected at dispatch regardless of blockedPaths and cwd", async () => {
	const env = await setup({
		ci: { tools: ["write", "ck_index"], configs: WRITE },
		ci2: { tools: ["write", "ck_index"], configs: { write: { blockedPaths: [] } } },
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
	const env = await setup({
		u: { tools: ["read", "ck_index"] },
		r: { tools: ["write", "ck_semantic", "ck_hybrid"], configs: WRITE, extensions: ["ck-pi-extension"] },
	}, { global: { knownExtensionTools: { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] } } });
	const r = await dispatch(env, [{ agent: "u", task: "t" }, { agent: "r", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 2);
});

test("valid restricted write-only agent is accepted and spawns", async () => {
	const env = await setup({ ok: { tools: ["read", "write"], configs: WRITE } });
	const r = await dispatch(env, [{ agent: "ok", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 1);
});

test("an empty blockedPaths array is schema-valid and accepted", async () => {
	const env = await setup({ ok: { tools: ["write"], configs: { write: { blockedPaths: [] } } } });
	const r = await dispatch(env, [{ agent: "ok", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 1);
});

test("typo'd key is rejected naming file, key and expected shape", async () => {
	const env = await setup({ t: { tools: ["write"], configs: { write: { blockedPath: ["src/**"] } } } });
	const r = await dispatch(env, [{ agent: "t", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /write\.config\.json/);
	assert.match(r.text, /blockedPath/);
	assert.match(r.text, /did you mean "blockedPaths"\?/);
	assert.match(r.text, /Allowed top-level keys/);
});

test("config for a tool absent from tools: is rejected", async () => {
	const env = await setup({ u: { tools: ["read"], configs: WRITE } });
	const r = await dispatch(env, [{ agent: "u", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /write\.config\.json.*absent from the tools: list/s);
});

test("config with no matching template is rejected", async () => {
	const env = await setup({ n: { tools: ["read", "mystery"], configs: { mystery: { a: 1 } } } });
	const r = await dispatch(env, [{ agent: "n", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /mystery\.config\.json.*No template for tool "mystery"/s);
});

test("stray entry in tools/ is rejected by validation and never spawned", async () => {
	for (const [name, content, re] of [["write.conf.json", "{}", /write\.conf\.json/], ["notes.txt", "x", /notes\.txt/]]) {
		const env = await setup({ s: { tools: ["write"], configs: WRITE, raw: { [name]: content } } });
		const r = await dispatch(env, [{ agent: "s", task: "t" }]);
		assert.equal(r.out.isError, true);
		assert.equal(r.spawned, 0);
		assert.match(r.text, re);
	}
});

test("unclassified extension tool beside restricted write is rejected; knownExtensionTools classifies it", async () => {
	const agents = { x: { tools: ["write", "mystery_tool"], configs: WRITE, extensions: ["someext"] } };
	let env = await setup(agents);
	let r = await dispatch(env, [{ agent: "x", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /mystery_tool/);
	env = await setup(agents, { global: { knownExtensionTools: { someext: ["mystery_tool"] } } });
	r = await dispatch(env, [{ agent: "x", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 1);
});

test("one invalid task in a batch refuses the whole batch with nothing spawned", async () => {
	const env = await setup({
		good1: { tools: ["read"] },
		good2: { tools: ["write"], configs: WRITE },
		bad: { tools: ["write", "bash"], configs: WRITE },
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
	const env = await setup({ plain: { tools: ["read", "bash", "edit"] } });
	const r = await dispatch(env, [{ agent: "plain", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 1);
});

test("tools is a regular file: dispatch refused naming the path", async () => {
	const env = await setup({ f: { tools: ["read"] } });
	const tools = path.join(env.agentDir, "agents", "f", "tools");
	fs.writeFileSync(tools, "not a directory");
	const r = await dispatch(env, [{ agent: "f", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.ok(r.text.includes(tools), r.text);
});

test("unreadable tools directory: dispatch refused naming the path", { skip: typeof process.getuid === "function" && process.getuid() === 0 }, async () => {
	const env = await setup({ f: { tools: ["write"], configs: WRITE } });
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
	const env = await setup({ ok: { tools: ["write"], configs: WRITE } });
	const r = await dispatch(env, [
		{ agent: "ok", task: "a" },
		{ agent: "ok", task: "b" },
	]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(r.spawned, 2);
});

test("same bad agent repeated in a batch is rejected once with nothing spawned", async () => {
	const env = await setup({ bad: { tools: ["write", "bash"], configs: WRITE } });
	const r = await dispatch(env, [
		{ agent: "bad", task: "a" },
		{ agent: "bad", task: "b" },
	]);
	assert.equal(r.out.isError, true);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /1 tool configuration problem/);
});

test("restricted project-scope agent is validated under agentScope both", async () => {
	const env = await setup({});
	new ProjectTrustStore(env.agentDir).set(env.project, true);
	const root = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(root, { recursive: true });
	const dir = makeAgentDefinition(root, "pj", { tools: ["write", "bash"] }).dir;
	fs.mkdirSync(path.join(dir, "tools"));
	fs.writeFileSync(path.join(dir, "tools", "write.config.json"), JSON.stringify(WRITE.write));
	const r = await dispatch(env, [{ agent: "pj", task: "t" }], { params: { agentScope: "both" } });
	assert.equal(r.out.isError, true, r.text);
	assert.equal(r.spawned, 0);
	assert.match(r.text, /agent "pj"/);
	assert.match(r.text, /"bash"/);
});

test("config edited between two dispatches is picked up", async () => {
	const env = await setup({ e: { tools: ["write"], configs: WRITE } });
	let r = await dispatch(env, [{ agent: "e", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	fs.writeFileSync(path.join(env.agentDir, "agents", "e", "tools", "write.config.json"), JSON.stringify({ blockedPath: ["src/**"] }));
	r = await dispatch(env, [{ agent: "e", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /blockedPath/);
});

test("template-backed tool in tools/ but not in tools: reports the absence only, never the cross-list template clash", async () => {
	const env = await setup(
		{ u: { tools: ["read"], configs: { grep: { a: 1 } }, extensions: ["pi-fff"] } },
		{ global: { knownExtensionTools: { "pi-fff": ["grep"] } } },
	);
	const r = await dispatch(env, [{ agent: "u", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /absent from the tools: list/);
	assert.doesNotMatch(r.text, /is template-backed/);
});
