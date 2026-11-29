import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "../../extensions/subagent/agents/discovery.ts";
import { planRuntime } from "../../extensions/subagent/subagent-runtime.ts";
import { createTemplateResolver, listTemplateNames } from "../../extensions/subagent/tool-templates/registry.ts";
import { mkTmpDir } from "../support/paths.ts";
import { agentDefinition, invalidJson, type AgentSpec, type RawJson, type WriteTemplateConfig } from "../support/agents.ts";
import { at } from "../support/at.ts";
import {
	makeDispatchEnv,
	dispatchOnce,
	openSession,
	spawnCount,
	readCaptures,
	extensionArgs,
	type DispatchEnv,
	type CapturePath,
	type DispatchEnvOptions,
	type LogPath,
	type OpenSession,
} from "../support/dispatch-harness.ts";
import { stubBinary, stubCliObj, stubCliCfg, makeChildDir, makeResolver } from "../support/cli-fixtures.ts";
import type { SubagentJson } from "../support/config.ts";

const WRITE = { write: { blockedPaths: ["src/**"] } } satisfies Record<string, WriteTemplateConfig>;

const binary = stubBinary;
const cliObj = stubCliObj;
const cliCfg = stubCliCfg;

function cliJsonWithUnknownKey(): string {
	return JSON.stringify({ ...cliObj(), bogus: 1 });
}

function cliWithUnknownKey(): RawJson {
	return invalidJson({ ...cliObj(), bogus: 1 });
}

function build(agents: Readonly<Record<string, AgentSpec>>, opts: DispatchEnvOptions = {}): DispatchEnv {
	const env = makeDispatchEnv("cliw", { log: true, capture: "capture.log", ...opts });
	for (const [name, spec] of Object.entries(agents)) agentDefinition(env.root, name, { description: `${name} desc`, ...spec });
	return env;
}

const q = (s: OpenSession): string[] => s.notes.filter((n) => n.includes("quarantined agent"));

function logOf(env: DispatchEnv): LogPath {
	assert.ok(env.log);
	return env.log;
}

function captureOf(env: DispatchEnv): CapturePath {
	assert.ok(env.capture);
	return env.capture;
}

test("CLI-only agent is valid, listed, dispatched with explicit --tools and runtime loaded first", async () => {
	const env = build({ ok: { tools: ["jira"], cliConfigs: { jira: cliObj() }, description: "OKDESC" } });
	const s = await openSession(env);
	assert.equal(q(s).length, 0, s.notes.join("\n"));
	assert.ok(s.description.includes("ok: OKDESC"));
	const out = await s.run([{ agent: "ok", task: "t" }]);
	assert.equal(out.out.isError, false, out.text);
	assert.equal(spawnCount(logOf(env)), 1);
	const cap = at(readCaptures(captureOf(env)), 0);
	const i = cap.argv.indexOf("--tools");
	assert.equal(cap.argv[i + 1], "jira");
	const e = extensionArgs(cap.argv);
	assert.match(at(e, 0), /subagent-runtime\.ts$/);
	assert.equal(cap.env["PI_SUBAGENT_DIR"], path.join(env.root, "ok"));
});

test("subagent description is identical with and without CLI configs", async () => {
	const withCli = build({ a: { tools: ["jira"], cliConfigs: { jira: cliObj() }, description: "SAME" } });
	const without = build({ a: { tools: ["read"], description: "SAME" } });
	const d1 = (await openSession(withCli)).description.replace(withCli.agentDir, "<dir>");
	const d2 = (await openSession(without)).description.replace(without.agentDir, "<dir>");
	assert.equal(d1, d2);
});

test("discovery lists CLI configs separately and never as template overrides", () => {
	const env = build({ a: { tools: ["jira", "write"], cliConfigs: { jira: cliObj() }, toolConfigs: WRITE } });
	const found = discoverAgents(env.project, "user", env.agentDir).agents.find((a) => a.name === "a");
	assert.ok(found);
	assert.deepEqual(found.toolConfigs, ["write"]);
	assert.deepEqual(found.cliConfigs, ["jira"]);
});

test("unrecognised files in tools/ are still rejected, beside a CLI config", async () => {
	const env = build({
		bad: { tools: ["jira"], cliConfigs: { jira: cliObj() }, rawToolFiles: { "notes.txt": "x", "jira.json": "{}" }, description: "BADDESC" },
		clean: { tools: ["read"] },
	});
	const s = await openSession(env);
	assert.equal(q(s).length, 1);
	assert.ok(at(q(s), 0).includes(path.join(env.root, "bad", "tools", "notes.txt")));
	assert.ok(!s.description.includes("BADDESC"));
	const refused = await s.run([{ agent: "bad", task: "t" }]);
	assert.equal(refused.out.isError, true);
	assert.equal(spawnCount(logOf(env)), 0);
});

interface BrokenCase {
	readonly spec: Pick<AgentSpec, "tools" | "cliConfigs" | "toolConfigs" | "rawToolFiles">;
	readonly pre?: (dir: string) => void;
	readonly global?: SubagentJson;
	readonly re: RegExp;
}

const BROKEN = {
	"cli named directory": { spec: { tools: ["jira"] }, pre: (dir) => fs.mkdirSync(path.join(dir, "tools", "x.cli.json"), { recursive: true }), re: /unexpected entry/ },
	"override and CLI config for the same stem": { spec: { tools: ["write"], cliConfigs: { write: cliObj() }, toolConfigs: WRITE }, re: /not a template name/ },
	"unknown key": { spec: { tools: ["jira"], cliConfigs: { jira: cliWithUnknownKey() } }, re: /unrecognized key "bogus"/ },
	"unparseable JSON": { spec: { tools: ["jira"], rawToolFiles: { "jira.cli.json": "{nope" } }, re: /cannot read CLI config as JSON/ },
	"missing binary": { spec: { tools: ["jira"], cliConfigs: { jira: cliObj({}, "/nonexistent/zzz-bin") } }, re: /field "binary"/ },
	"empty grammar": { spec: { tools: ["jira"], cliConfigs: { jira: cliObj({ subcommands: {} }) } }, re: /unbounded grammar/ },
	"timeout margin": {
		spec: { tools: ["jira"], cliConfigs: { jira: cliObj({ timeoutMs: 300000 }) } },
		global: { timeouts: { toolIdleMs: 100000 } },
		re: /strictly less than the agent's effective toolIdleMs \(100000 ms\)/,
	},
	"exec conflict": { spec: { tools: ["jira", "bash"], cliConfigs: { jira: cliObj() } }, re: /conflicts with CLI tool "jira"/ },
	"override named cli": { spec: { tools: ["cli"], toolConfigs: { cli: invalidJson({}) } }, re: /reserved for the shared CLI template/ },
	"cli file named cli": { spec: { tools: ["cli"], cliConfigs: { cli: cliObj() } }, re: /template name/ },
} as const satisfies Record<string, BrokenCase>;

for (const [name, spec] of Object.entries<BrokenCase>(BROKEN)) {
	test(`broken CLI config (${name}): quarantined at session start, refused at dispatch, nothing spawned`, async () => {
		const env = build(
			{ bad: { ...spec.spec, description: "BADDESC" }, clean: { tools: ["read"], description: "CLEANDESC" } },
			spec.global ? { global: spec.global } : {},
		);
		if (spec.pre) spec.pre(path.join(env.root, "bad"));
		const s = await openSession(env);
		const notes = q(s);
		assert.equal(notes.length, 1, s.notes.join("\n"));
		const note = at(notes, 0);
		assert.match(note, /"bad"/);
		assert.match(note, spec.re);
		assert.ok(note.includes(path.join(env.root, "bad", "tools")) || note.includes(path.join(env.root, "bad", "AGENT.md")));
		assert.ok(!s.description.includes("BADDESC"));
		assert.ok(s.description.includes("clean: CLEANDESC"));
		const refused = await s.run([{ agent: "bad", task: "t" }]);
		assert.equal(refused.out.isError, true);
		assert.match(refused.text, /refusing the whole dispatch before spawning anything/);
		assert.match(refused.text, spec.re);
		assert.equal(spawnCount(logOf(env)), 0);
	});
}

test("a symlinked *.cli.json pointing at a regular file is accepted", async () => {
	const real = path.join(mkTmpDir("cliw-real-"), "real.json");
	fs.writeFileSync(real, cliCfg());
	const env = build({ ok: { tools: ["jira"] } });
	fs.mkdirSync(path.join(env.root, "ok", "tools"), { recursive: true });
	fs.symlinkSync(real, path.join(env.root, "ok", "tools", "jira.cli.json"));
	const s = await openSession(env);
	assert.equal(q(s).length, 0, s.notes.join("\n"));
	const out = await s.run([{ agent: "ok", task: "t" }]);
	assert.equal(out.out.isError, false, out.text);
	assert.equal(spawnCount(logOf(env)), 1);
});

test("project-scope CLI agent runs only in a trusted project", async () => {
	const env = makeDispatchEnv("cliw-proj", { log: true, capture: "capture.log", extensionsDir: true });
	const root = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(root, { recursive: true });
	agentDefinition(root, "pa", { tools: ["jira"], description: "PADESC", cliConfigs: { jira: cliObj() } });
	const untrusted = await dispatchOnce(env, { tasks: [{ agent: "pa", task: "t" }] });
	assert.equal(untrusted.out.isError, true);
	assert.match(untrusted.text, /affirmatively trusted project/);
	assert.equal(spawnCount(logOf(env)), 0);
	new ProjectTrustStore(env.agentDir).set(env.project, true);
	const trusted = await dispatchOnce(env, { tasks: [{ agent: "pa", task: "t" }] });
	assert.equal(trusted.out.isError, false, trusted.text);
	assert.equal(spawnCount(logOf(env)), 1);
	const cap = at(readCaptures(captureOf(env)), 0);
	assert.equal(cap.argv[cap.argv.indexOf("--tools") + 1], "jira");
});

test("timeout margin uses the per-agent toolIdleMs at session start and dispatch", async () => {
	const cliConfigs = { jira: cliObj({ timeoutMs: 200000 }) };
	const roomy = build(
		{ a: { tools: ["jira"], cliConfigs } },
		{ global: { timeouts: { toolIdleMs: 100000 }, agents: { a: { timeouts: { toolIdleMs: 600000 } } } } },
	);
	const s1 = await openSession(roomy);
	assert.equal(q(s1).length, 0, s1.notes.join("\n"));
	const ok = await s1.run([{ agent: "a", task: "t" }]);
	assert.equal(ok.out.isError, false, ok.text);
	assert.equal(spawnCount(logOf(roomy)), 1);
	const tight = build(
		{ a: { tools: ["jira"], cliConfigs } },
		{ global: { timeouts: { toolIdleMs: 600000 }, agents: { a: { timeouts: { toolIdleMs: 100000 } } } } },
	);
	const s2 = await openSession(tight);
	assert.equal(q(s2).length, 1, s2.notes.join("\n"));
	assert.match(at(q(s2), 0), /effective toolIdleMs \(100000 ms\)/);
	const refused = await s2.run([{ agent: "a", task: "t" }]);
	assert.equal(refused.out.isError, true);
	assert.match(refused.text, /effective toolIdleMs \(100000 ms\)/);
	assert.equal(spawnCount(logOf(tight)), 0);
});

test("dispatch re-checks the binary freshly: binary removed after session start refuses the dispatch", async () => {
	const bin = binary();
	const env = build({ a: { tools: ["jira"], cliConfigs: { jira: cliObj({}, bin) } } });
	const s = await openSession(env);
	assert.equal(q(s).length, 0);
	fs.rmSync(bin);
	const out = await s.run([{ agent: "a", task: "t" }]);
	assert.equal(out.out.isError, true);
	assert.match(out.text, /field "binary"/);
	assert.equal(spawnCount(logOf(env)), 0);
});

test("dispatch refuses a whole batch when one agent has a broken CLI config", async () => {
	const env = build({
		a: { tools: ["jira"], cliConfigs: { jira: cliObj() } },
		b: { tools: ["jira"], cliConfigs: { jira: cliWithUnknownKey() } },
	});
	const s = await openSession(env);
	const out = await s.run([{ agent: "a", task: "t" }, { agent: "b", task: "t" }]);
	assert.equal(out.out.isError, true);
	assert.equal(spawnCount(logOf(env)), 0);
});

test("cli template is not resolvable through the override path", () => {
	const resolver = createTemplateResolver(mkTmpDir("cliw-tpl-"));
	assert.throws(() => resolver.resolveTemplatePath("cli"), /reserved for the shared CLI template/);
	assert.throws(() => resolver.resolveTemplatePathForConfigFile("cli.config.json"), /reserved/);
	const list = listTemplateNames(path.join(process.cwd(), "extensions/subagent/tool-templates/templates"));
	assert.ok(!list.includes("cli"));
});

const childDir = makeChildDir;
const resolver = makeResolver;

test("child loader plans a CLI-only agent", async () => {
	const dir = childDir({ "jira.cli.json": cliCfg() });
	const plan = await planRuntime({ PI_SUBAGENT_DIR: dir }, resolver());
	assert.equal(plan.plannedCli.length, 1);
	assert.equal(plan.planned.length, 0);
});

test("child loader rejects strays, broken CLI configs and cli override configs", async () => {
	const env = (dir: string): NodeJS.ProcessEnv => ({ PI_SUBAGENT_DIR: dir });
	await assert.rejects(planRuntime(env(childDir({ "jira.cli.json": cliCfg(), "notes.txt": "x" })), resolver()), /unexpected entry .*notes\.txt/);
	await assert.rejects(planRuntime(env(childDir({ "jira.cli.json": cliJsonWithUnknownKey() })), resolver()), /invalid CLI configuration[\s\S]*bogus/);
	await assert.rejects(planRuntime(env(childDir({ "jira.cli.json": "{" })), resolver()), /cannot read CLI config/);
	await assert.rejects(planRuntime(env(childDir({ "jira.cli.json": cliCfg() }, "[read]")), resolver()), /tool name/);
	await assert.rejects(planRuntime(env(childDir({ "cli.config.json": "{}" }, "[cli]")), resolver()), /reserved for the shared CLI template/);
});
