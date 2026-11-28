import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { makeFakeCtx } from "../support/unit-harness.mjs";
import { mkTmpDir } from "../support/helpers.mjs";
import { importSrc } from "../support/src.mjs";
import {
	makeDispatchEnv,
	writeAgentWithConfigs,
	fakePiOverlay,
	withEnv,
	loadExtension,
	startSession,
	spawnCount,
	readCaptures,
	extensionArgs,
} from "../support/dispatch-harness.mjs";

const rt = await importSrc("subagent-runtime.ts");
const reg = await importSrc("tool-templates/registry.ts");
const disc = await importSrc("agents/discovery.ts");

const WRITE = { write: { blockedPaths: ["src/**"] } };

function binary(name = "jira-bin") {
	const dir = mkTmpDir("cliw-bin-");
	const file = path.join(dir, name);
	fs.writeFileSync(file, "#!/bin/true\n");
	fs.chmodSync(file, 0o755);
	return file;
}

function cliCfg(extra = {}, bin = binary()) {
	return JSON.stringify({ binary: bin, subcommands: { "issue view": { positionals: { min: 1, max: 1 } } }, ...extra });
}

function build(agents, opts = {}) {
	const env = makeDispatchEnv("cliw", { log: true, capture: "capture.log", ...opts });
	for (const [name, spec] of Object.entries(agents)) {
		writeAgentWithConfigs(env.root, name, {
			tools: spec.tools,
			description: spec.description ?? `${name} desc`,
			configs: spec.configs,
			raw: spec.raw,
			extensions: spec.extensions,
		});
	}
	return env;
}

async function session(env) {
	const overlay = fakePiOverlay(env);
	return withEnv(overlay, async () => {
		const { state } = await loadExtension();
		const notes = [];
		const ctx = makeFakeCtx({ cwd: env.project });
		ctx.ui.notify = (m) => notes.push(m);
		await startSession(state, ctx);
		const run = (tasks) => withEnv(overlay, () => state.tool.execute("c", { tasks }, undefined, undefined, ctx));
		return { state, notes, run };
	});
}

const q = (s) => s.notes.filter((n) => n.includes("quarantined agent"));

test("CLI-only agent is valid, listed, dispatched with explicit --tools and runtime loaded first", async () => {
	const env = build({ ok: { tools: ["jira"], raw: { "jira.cli.json": cliCfg() }, description: "OKDESC" } });
	const s = await session(env);
	assert.equal(q(s).length, 0, s.notes.join("\n"));
	assert.ok(s.state.tool.description.includes("ok: OKDESC"));
	const out = await s.run([{ agent: "ok", task: "t" }]);
	assert.equal(out.isError, false, out.content[0].text);
	assert.equal(spawnCount(env.log), 1);
	const [cap] = readCaptures(env.capture);
	const i = cap.argv.indexOf("--tools");
	assert.equal(cap.argv[i + 1], "jira");
	const e = extensionArgs(cap.argv);
	assert.match(e[0], /subagent-runtime\.ts$/);
	assert.equal(cap.env.PI_SUBAGENT_DIR, path.join(env.root, "ok"));
});

test("subagent description is identical with and without CLI configs", async () => {
	const withCli = build({ a: { tools: ["jira"], raw: { "jira.cli.json": cliCfg() }, description: "SAME" } });
	const without = build({ a: { tools: ["read"], description: "SAME" } });
	const d1 = (await session(withCli)).state.tool.description.replace(withCli.agentDir, "<dir>");
	const d2 = (await session(without)).state.tool.description.replace(without.agentDir, "<dir>");
	assert.equal(d1, d2);
});

test("discovery lists CLI configs separately and never as template overrides", () => {
	const env = build({ a: { tools: ["jira", "write"], raw: { "jira.cli.json": cliCfg() }, configs: WRITE } });
	const found = disc.discoverAgents(env.project, "user", env.agentDir).agents.find((a) => a.name === "a");
	assert.deepEqual(found.toolConfigs, ["write"]);
	assert.deepEqual(found.cliConfigs, ["jira"]);
});

test("unrecognised files in tools/ are still rejected, beside a CLI config", async () => {
	const env = build({
		bad: { tools: ["jira"], raw: { "jira.cli.json": cliCfg(), "notes.txt": "x", "jira.json": "{}" }, description: "BADDESC" },
		clean: { tools: ["read"] },
	});
	const s = await session(env);
	assert.equal(q(s).length, 1);
	assert.ok(q(s)[0].includes(path.join(env.root, "bad", "tools", "notes.txt")));
	assert.ok(!s.state.tool.description.includes("BADDESC"));
	const refused = await s.run([{ agent: "bad", task: "t" }]);
	assert.equal(refused.isError, true);
	assert.equal(spawnCount(env.log), 0);
});

const BROKEN = {
	"cli named directory": { raw: () => ({}), pre: (dir) => fs.mkdirSync(path.join(dir, "tools", "x.cli.json"), { recursive: true }), re: /unexpected entry/ },
	"override and CLI config for the same stem": { tools: ["write"], raw: { "write.cli.json": cliCfg(), "write.config.json": JSON.stringify(WRITE.write) }, re: /not a template name/ },
	"unknown key": { raw: { "jira.cli.json": cliCfg({ bogus: 1 }) }, re: /unrecognized key "bogus"/ },
	"unparseable JSON": { raw: { "jira.cli.json": "{nope" }, re: /cannot read CLI config as JSON/ },
	"missing binary": { raw: { "jira.cli.json": cliCfg({}, "/nonexistent/zzz-bin") }, re: /field "binary"/ },
	"empty grammar": { raw: { "jira.cli.json": cliCfg({ subcommands: {} }) }, re: /unbounded grammar/ },
	"timeout margin": {
		raw: { "jira.cli.json": cliCfg({ timeoutMs: 300000 }) },
		global: { timeouts: { toolIdleMs: 100000 } },
		re: /strictly less than the agent's effective toolIdleMs \(100000 ms\)/,
	},
	"exec conflict": { tools: ["jira", "bash"], raw: { "jira.cli.json": cliCfg() }, re: /conflicts with CLI tool "jira"/ },
	"override named cli": { tools: ["cli"], raw: { "cli.config.json": "{}" }, re: /reserved for the shared CLI template/ },
	"cli file named cli": { tools: ["cli"], raw: { "cli.cli.json": cliCfg() }, re: /template name/ },
};

for (const [name, spec] of Object.entries(BROKEN)) {
	test(`broken CLI config (${name}): quarantined at session start, refused at dispatch, nothing spawned`, async () => {
		const raw = typeof spec.raw === "function" ? spec.raw() : spec.raw;
		const env = build(
			{ bad: { tools: spec.tools ?? ["jira"], raw, description: "BADDESC" }, clean: { tools: ["read"], description: "CLEANDESC" } },
			spec.global ? { global: spec.global } : {},
		);
		if (spec.pre) spec.pre(path.join(env.root, "bad"));
		const s = await session(env);
		const notes = q(s);
		assert.equal(notes.length, 1, s.notes.join("\n"));
		assert.match(notes[0], /"bad"/);
		assert.match(notes[0], spec.re);
		assert.ok(notes[0].includes(path.join(env.root, "bad", "tools")) || notes[0].includes(path.join(env.root, "bad", "AGENT.md")));
		assert.ok(!s.state.tool.description.includes("BADDESC"));
		assert.ok(s.state.tool.description.includes("clean: CLEANDESC"));
		const refused = await s.run([{ agent: "bad", task: "t" }]);
		assert.equal(refused.isError, true);
		assert.match(refused.content[0].text, /refusing the whole dispatch before spawning anything/);
		assert.match(refused.content[0].text, spec.re);
		assert.equal(spawnCount(env.log), 0);
	});
}

test("a symlinked *.cli.json pointing at a regular file is accepted", async () => {
	const real = path.join(mkTmpDir("cliw-real-"), "real.json");
	fs.writeFileSync(real, cliCfg());
	const env = build({ ok: { tools: ["jira"] } });
	fs.mkdirSync(path.join(env.root, "ok", "tools"), { recursive: true });
	fs.symlinkSync(real, path.join(env.root, "ok", "tools", "jira.cli.json"));
	const s = await session(env);
	assert.equal(q(s).length, 0, s.notes.join("\n"));
	const out = await s.run([{ agent: "ok", task: "t" }]);
	assert.equal(out.isError, false, out.content[0].text);
	assert.equal(spawnCount(env.log), 1);
});

test("project-scope CLI agent runs only in a trusted project", async () => {
	const env = makeDispatchEnv("cliw-proj", { log: true, capture: "capture.log", extensionsDir: true });
	const root = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(root, { recursive: true });
	writeAgentWithConfigs(root, "pa", { tools: ["jira"], description: "PADESC", raw: { "jira.cli.json": cliCfg() } });
	const overlay = fakePiOverlay(env);
	const untrusted = await withEnv(overlay, async () => {
		const { state } = await loadExtension();
		return state.tool.execute("c", { tasks: [{ agent: "pa", task: "t" }] }, undefined, undefined, makeFakeCtx({ cwd: env.project }));
	});
	assert.equal(untrusted.isError, true);
	assert.match(untrusted.content[0].text, /affirmatively trusted project/);
	assert.equal(spawnCount(env.log), 0);
	new ProjectTrustStore(env.agentDir).set(env.project, true);
	const trusted = await withEnv(overlay, async () => {
		const { state } = await loadExtension();
		return state.tool.execute("c", { tasks: [{ agent: "pa", task: "t" }] }, undefined, undefined, makeFakeCtx({ cwd: env.project }));
	});
	assert.equal(trusted.isError, false, trusted.content[0].text);
	assert.equal(spawnCount(env.log), 1);
	const [cap] = readCaptures(env.capture);
	assert.equal(cap.argv[cap.argv.indexOf("--tools") + 1], "jira");
});

test("timeout margin uses the per-agent toolIdleMs at session start and dispatch", async () => {
	const raw = { "jira.cli.json": cliCfg({ timeoutMs: 200000 }) };
	const roomy = build(
		{ a: { tools: ["jira"], raw } },
		{ global: { timeouts: { toolIdleMs: 100000 }, agents: { a: { timeouts: { toolIdleMs: 600000 } } } } },
	);
	const s1 = await session(roomy);
	assert.equal(q(s1).length, 0, s1.notes.join("\n"));
	const ok = await s1.run([{ agent: "a", task: "t" }]);
	assert.equal(ok.isError, false, ok.content[0].text);
	assert.equal(spawnCount(roomy.log), 1);
	const tight = build(
		{ a: { tools: ["jira"], raw } },
		{ global: { timeouts: { toolIdleMs: 600000 }, agents: { a: { timeouts: { toolIdleMs: 100000 } } } } },
	);
	const s2 = await session(tight);
	assert.equal(q(s2).length, 1, s2.notes.join("\n"));
	assert.match(q(s2)[0], /effective toolIdleMs \(100000 ms\)/);
	const refused = await s2.run([{ agent: "a", task: "t" }]);
	assert.equal(refused.isError, true);
	assert.match(refused.content[0].text, /effective toolIdleMs \(100000 ms\)/);
	assert.equal(spawnCount(tight.log), 0);
});

test("dispatch re-checks the binary freshly: binary removed after session start refuses the dispatch", async () => {
	const bin = binary();
	const env = build({ a: { tools: ["jira"], raw: { "jira.cli.json": cliCfg({}, bin) } } });
	const s = await session(env);
	assert.equal(q(s).length, 0);
	fs.rmSync(bin);
	const out = await s.run([{ agent: "a", task: "t" }]);
	assert.equal(out.isError, true);
	assert.match(out.content[0].text, /field "binary"/);
	assert.equal(spawnCount(env.log), 0);
});

test("dispatch refuses a whole batch when one agent has a broken CLI config", async () => {
	const env = build({
		a: { tools: ["jira"], raw: { "jira.cli.json": cliCfg() } },
		b: { tools: ["jira"], raw: { "jira.cli.json": cliCfg({ bogus: 1 }) } },
	});
	const s = await session(env);
	const out = await s.run([{ agent: "a", task: "t" }, { agent: "b", task: "t" }]);
	assert.equal(out.isError, true);
	assert.equal(spawnCount(env.log), 0);
});

test("cli template is not resolvable through the override path", () => {
	const resolver = reg.createTemplateResolver(mkTmpDir("cliw-tpl-"));
	assert.throws(() => resolver.resolveTemplatePath("cli"), /reserved for the shared CLI template/);
	assert.throws(() => resolver.resolveTemplatePathForConfigFile("cli.config.json"), /reserved/);
	const list = reg.listTemplateNames(path.join(process.cwd(), "extensions/subagent/tool-templates/templates"));
	assert.ok(!list.includes("cli"));
});

function childDir(files, tools = "[jira]") {
	const dir = mkTmpDir("cliw-child-");
	fs.writeFileSync(path.join(dir, "AGENT.md"), `---\nname: a\ndescription: d\ntools: ${tools}\n---\nbody\n`);
	fs.mkdirSync(path.join(dir, "tools"));
	for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, "tools", n), c);
	return dir;
}

const resolver = () => reg.createTemplateResolver(mkTmpDir("cliw-ctpl-"));

test("child loader plans a CLI-only agent", async () => {
	const dir = childDir({ "jira.cli.json": cliCfg() });
	const plan = await rt.planRuntime({ PI_SUBAGENT_DIR: dir }, resolver());
	assert.equal(plan.plannedCli.length, 1);
	assert.equal(plan.planned.length, 0);
});

test("child loader rejects strays, broken CLI configs and cli override configs", async () => {
	const env = (dir) => ({ PI_SUBAGENT_DIR: dir });
	await assert.rejects(rt.planRuntime(env(childDir({ "jira.cli.json": cliCfg(), "notes.txt": "x" })), resolver()), /unexpected entry .*notes\.txt/);
	await assert.rejects(rt.planRuntime(env(childDir({ "jira.cli.json": cliCfg({ bogus: 1 }) })), resolver()), /invalid CLI configuration[\s\S]*bogus/);
	await assert.rejects(rt.planRuntime(env(childDir({ "jira.cli.json": "{" })), resolver()), /cannot read CLI config/);
	await assert.rejects(rt.planRuntime(env(childDir({ "jira.cli.json": cliCfg() }, "[read]")), resolver()), /tool name/);
	await assert.rejects(rt.planRuntime(env(childDir({ "cli.config.json": "{}" }, "[cli]")), resolver()), /reserved for the shared CLI template/);
});
