import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { agentDefinition, type AgentSpec } from "../support/agents.ts";
import type { SubagentJson } from "../support/config.ts";
import { at } from "../support/at.ts";
import type { FakeCtxOptions } from "../support/unit-harness.ts";
import { cliConfig, makeCliFixtures } from "../support/cli-fixtures.ts";
import { capturesOf, dispatchOnce, fakePiEnvFor, makeDispatchEnv, modelOf, spawnCountOf, withEnv, type DispatchEnv } from "../support/dispatch-harness.ts";
import { fakeInvocation, makeResolvedConfig } from "../support/unit-harness.ts";
import { newRunningResult, runTask } from "../../extensions/subagent/dispatch.ts";
import type { DispatchNesting } from "../../extensions/subagent/run/nesting-context.ts";
import { startCoordinator } from "../support/budget-fixture.ts";
import { mkTmpDir } from "../support/paths.ts";
import { DEFAULT_CONFIG, limitsFromConfig, type LoadedConfig } from "../../extensions/subagent/shared/config.ts";
import * as nesting from "../../extensions/subagent/shared/nesting.ts";

const coordinator = await startCoordinator(64);
const TMP_ROOT = fs.realpathSync(os.tmpdir());
const PARENT: nesting.RestrictionProfile = Object.freeze({ tools: ["read", "write", "subagent"], blockedSets: Object.freeze({ write: Object.freeze(["src/**"]) }), cliConfigs: Object.freeze({}), skills: Object.freeze([]), extensions: Object.freeze([]), model: null });

interface NestedOptions {
	readonly profile?: nesting.RestrictionProfile;
	readonly trusted?: boolean;
	readonly restrictedByAllowlist?: boolean;
	readonly containmentRoot?: string;
}

function nestedEnv(o: NestedOptions = {}): Record<string, string> {
	const pid = process.ppid;
	const cfg: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
	const ctx: nesting.NestingContext = {
		version: 2,
		parentPid: pid,
		tag: "outer-tag",
		remainingDepth: 1,
		budget: { ...coordinator.handle },
		deadlineAt: Date.now() + 600_000,
		toolIdleMs: 60_000,
		containmentRoot: o.containmentRoot ?? TMP_ROOT,
		restrictedByAllowlist: o.restrictedByAllowlist ?? false,
		trusted: o.trusted ?? false,
		profile: o.profile ?? PARENT,
		limits: limitsFromConfig(cfg),
	};
	return {
		PI_SUBAGENT_PARENT_PID: String(pid),
		PI_SUBAGENT_TAG: "outer-tag",
		PI_SUBAGENT_TEMP_DIR: "/nonexistent/outer-temp",
		PI_SUBAGENT_NESTING: nesting.encodeNestingContext(ctx),
	};
}

function build(agents: Readonly<Record<string, AgentSpec>>, global?: SubagentJson): DispatchEnv {
	const env = makeDispatchEnv("pv", { log: true, capture: "cap.jsonl", ...(global ? { global } : {}) });
	for (const [name, spec] of Object.entries(agents)) agentDefinition(env.root, name, { description: `${name} desc`, ...spec });
	return env;
}

async function nested(env: DispatchEnv, o: NestedOptions, tasks: NonNullable<Parameters<typeof dispatchOnce>[1]["tasks"]>, ctx: FakeCtxOptions = {}) {
	return withEnv(nestedEnv(o), () => dispatchOnce(env, { tasks }, ctx));
}

const WRITE = (...blocked: string[]): AgentSpec => ({ tools: ["write"], toolConfigs: { write: { blockedPaths: blocked } } });

test("a refused nested dispatch refuses the whole batch, spawns nothing, names agent and dimension, and leaks no configuration", async () => {
	const secret = "SECRET-DESC-9f3";
	const fx = makeCliFixtures();
	const parent = { ...PARENT, tools: ["read", "jira", "subagent"], cliConfigs: { jira: { ...cliConfig(fx.argvrec), description: secret, timeoutMs: 10_000 } } };
	const env = build({ fine: { tools: ["read"] }, greedy: { tools: ["read", "bash"] }, wide: { tools: ["jira"], cliConfigs: { jira: { ...cliConfig(fx.argvrec, { description: secret }), timeoutMs: 20_000 } } } });
	const r = await nested(env, { profile: parent }, [{ agent: "fine", task: "t" }, { agent: "greedy", task: "t" }, { agent: "wide", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.equal(r.details.results.length, 0);
	assert.equal(spawnCountOf(env), 0);
	assert.match(r.text, /refusing the whole dispatch before spawning anything; 2 privilege violation/);
	assert.match(r.text, /agent "greedy": dimension tools: "bash"/);
	assert.match(r.text, /agent "wide": dimension CLI tools: .*timeoutMs is 20000, looser than the dispatching agent's 10000/);
	assert.ok(!r.text.includes('agent "fine"'));
	assert.ok(!r.text.includes(secret));
});

test("restricted writes: the same blocked set passes, a literal-different equivalent is refused", async () => {
	const ok = build({ same: WRITE("src/**"), more: WRITE("src/**", "dist/**") });
	const accepted = await nested(ok, {}, [{ agent: "same", task: "t" }, { agent: "more", task: "t" }]);
	assert.equal(accepted.out.isError, false, accepted.text);
	assert.equal(spawnCountOf(ok), 2);

	const bad = build({ equiv: WRITE("./src/**") });
	const r = await nested(bad, {}, [{ agent: "equiv", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /agent "equiv": dimension restricted writes: tool "write" must also block "src\/\*\*"/);
	assert.equal(spawnCountOf(bad), 0);
});

test("CLI: an identical grammar runs, a wider one is refused", async () => {
	const fx = makeCliFixtures();
	const parent = { ...PARENT, tools: ["jira", "subagent"], blockedSets: {}, cliConfigs: { jira: cliConfig(fx.argvrec) } };
	const wider = cliConfig(fx.argvrec, { subcommands: { "": { flags: { "--plain": "boolean", "--name": "value" }, positionals: { min: 0, max: 9 }, endOfOptions: true } } });
	const env = build({ same: { tools: ["jira"], cliConfigs: { jira: cliConfig(fx.argvrec) } }, wide: { tools: ["jira"], cliConfigs: { jira: wider } } });
	const ok = await nested(env, { profile: parent }, [{ agent: "same", task: "t" }]);
	assert.equal(ok.out.isError, false, ok.text);
	const bad = await nested(env, { profile: parent }, [{ agent: "wide", task: "t" }]);
	assert.match(bad.text, /agent "wide": dimension CLI tools: tool "jira" subcommand \(no subcommand\) allows positionals 0-9/);
	assert.equal(spawnCountOf(env), 1);
});

test("skills, extensions and model: subsets and the parent's model pass; others are refused, including a per-task override", async () => {
	const profile = { ...PARENT, skills: ["s1"], extensions: ["x1"], model: "p/m" };
	const env = build({ plain: { tools: ["read"], skills: ["s1"] }, skilled: { tools: ["read"], skills: ["other"] }, ext: { tools: ["read"], extensions: ["x2"] }, mod: { tools: ["read"], model: "p/m" }, odd: { tools: ["read"], model: "p/odd" } });
	const refused = await nested(env, { profile }, [{ agent: "skilled", task: "t" }, { agent: "ext", task: "t" }, { agent: "odd", task: "t" }, { agent: "mod", task: "t", model: "p/override" }]);
	assert.equal(refused.out.isError, true);
	assert.equal(spawnCountOf(env), 0);
	assert.match(refused.text, /agent "skilled": dimension skills: "other"/);
	assert.match(refused.text, /agent "ext": dimension extensions: "x2"/);
	assert.match(refused.text, /agent "odd": dimension model: .*"p\/odd".*"p\/m"/);
	assert.match(refused.text, /agent "mod": dimension model: .*"p\/override"/);

	const same = await nested(env, { profile }, [{ agent: "mod", task: "t", model: "p/m" }, { agent: "mod", task: "t" }]);
	assert.equal(same.out.isError, false, same.text);
	assert.equal(spawnCountOf(env), 2);
	const inherit = await nested(env, { profile: { ...profile, skills: [] } }, [{ agent: "plain", task: "t" }]);
	assert.match(inherit.text, /agent "plain": dimension skills/);
});

test("trust: an untrusted context refuses project agents even with a UI, a trusted one allows them, a global agent needs no trust", async () => {
	const env = makeDispatchEnv("pv-trust", { log: true, capture: "cap.jsonl" });
	agentDefinition(path.join(env.project, ".pi", "agents"), "proj", { tools: ["read"] }, "project");
	agentDefinition(env.root, "glob", { tools: ["read"] });
	new ProjectTrustStore(env.agentDir).set(env.project, true);
	let asked = 0;
	const confirm = async () => {
		asked++;
		return true;
	};
	const denied = await nested(env, { trusted: false }, [{ agent: "proj", task: "t" }], { hasUI: true, confirm });
	assert.equal(denied.out.isError, true);
	assert.match(denied.text, /project-local agents \(proj\) require an affirmatively trusted project; this run cannot prompt/);
	assert.equal(asked, 0);
	assert.equal(spawnCountOf(env), 0);
	const global = await nested(env, { trusted: false }, [{ agent: "glob", task: "t" }], { hasUI: true, confirm });
	assert.equal(global.out.isError, false, global.text);
	assert.equal(spawnCountOf(env), 1);
	const allowed = await nested(env, { trusted: true }, [{ agent: "proj", task: "t" }], { hasUI: true, confirm });
	assert.equal(allowed.out.isError, false, allowed.text);
	assert.equal(asked, 0);
	assert.equal(spawnCountOf(env), 2);
});

test("trust: a trusted context that is also restricted by an allowlist still runs a project agent, with context files off", async () => {
	const env = makeDispatchEnv("pv-trust-r", { log: true, capture: "cap.jsonl" });
	agentDefinition(path.join(env.project, ".pi", "agents"), "proj", { tools: ["read"], contextFiles: true }, "project");
	new ProjectTrustStore(env.agentDir).set(env.project, true);
	const r = await nested(env, { trusted: true, restrictedByAllowlist: true, containmentRoot: env.project }, [{ agent: "proj", task: "t" }]);
	assert.equal(r.out.isError, false, r.text);
	assert.equal(spawnCountOf(env), 1);
	assert.ok(at(capturesOf(env), 0).argv.includes("--no-context-files"));
});

test("trust at the top level is unchanged: an untrusted project agent asks through the UI when there is one and is refused when there is not", async () => {
	const env = makeDispatchEnv("pv-trust-top", { log: true, capture: "cap.jsonl" });
	agentDefinition(path.join(env.project, ".pi", "agents"), "proj", { tools: ["read"] }, "project");
	const messages: string[] = [];
	const confirm = async (message: string) => {
		messages.push(message);
		return true;
	};
	const withUi = await dispatchOnce(env, { tasks: [{ agent: "proj", task: "t" }] }, { isProjectTrusted: false, hasUI: true, confirm });
	assert.equal(withUi.out.isError, false, withUi.text);
	assert.equal(messages.length, 1);
	assert.equal(spawnCountOf(env), 1);
	const headless = await dispatchOnce(env, { tasks: [{ agent: "proj", task: "t" }] }, { isProjectTrusted: false, hasUI: false, confirm });
	assert.equal(headless.out.isError, true);
	assert.match(headless.text, /require an affirmatively trusted project; this run cannot prompt/);
	assert.equal(messages.length, 1);
	assert.equal(spawnCountOf(env), 1);
});

test("containment: the context's root decides, not the session's git root or an allowlist", async () => {
	const outside = mkTmpDir("pv-outside-");
	const env = build({ leaf: { tools: ["read"] } }, { cwdAllowlist: [outside] });
	execFileSync("git", ["init", "-q"], { cwd: env.project });
	const sub = path.join(env.project, "sub");
	fs.mkdirSync(sub);
	const elsewhere = mkTmpDir("pv-root-");

	const own = await nested(env, { containmentRoot: elsewhere }, [{ agent: "leaf", task: "t" }]);
	assert.equal(own.out.isError, true);
	assert.match(own.text, /agent "leaf": dimension cwd containment: cwd .* is outside the containment root .* inherited/);
	assert.equal(spawnCountOf(env), 0);

	const allow = await nested(env, { containmentRoot: env.project }, [{ agent: "leaf", task: "t", cwd: outside }]);
	assert.equal(allow.out.isError, true);
	assert.match(allow.text, /no cwdAllowlist/);
	assert.equal(spawnCountOf(env), 0);

	const inside = await nested(env, { containmentRoot: env.project }, [{ agent: "leaf", task: "t", cwd: sub }]);
	assert.equal(inside.out.isError, false, inside.text);
	assert.equal(spawnCountOf(env), 1);
});

test("containment: with the fixtures' real temp-dir root, a cwd outside it is still refused", async () => {
	const env = build({ leaf: { tools: ["read"] } });
	const filesystemRoot = path.parse(TMP_ROOT).root;
	assert.notEqual(filesystemRoot, TMP_ROOT);
	const r = await nested(env, {}, [{ agent: "leaf", task: "t", cwd: filesystemRoot }]);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /dimension cwd containment: cwd .* is outside the containment root .* inherited/);
	assert.equal(spawnCountOf(env), 0);
});

test("spawn-level containment: an inherited scope refuses a cwd outside its root even with an allowlist, a top-level scope admits it", async () => {
	const outside = fs.realpathSync(mkTmpDir("pv-spawn-outside-"));
	const env = build({ leaf: { tools: ["read"] } });
	const agent = agentDefinition(env.root, "leaf2", { tools: ["read"] });
	const cfg: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
	const base = { receivedDepth: 1, limits: limitsFromConfig(cfg), containmentRoot: env.project, restrictedByAllowlist: false, trusted: true, budget: null, parentProfile: PARENT };
	const run = (containment: DispatchNesting["containment"]) =>
		withEnv(fakePiEnvFor(env), () => {
			const request = { agent: agent.name, task: "t", cwd: outside };
			return runTask({
				invocation: fakeInvocation(),
				agent,
				request,
				index: 0,
				parentCwd: env.project,
				agentDir: env.agentDir,
				config: makeResolvedConfig({ cwdAllowlist: [outside] }),
				result: newRunningResult(0, request),
				nesting: { ...base, containment },
			});
		});
	const inherited = await run({ kind: "inherited", root: env.project });
	assert.equal(inherited.status, "failed");
	assert.match(inherited.error ?? "", /outside the containment root .* inherited from the top-level session/);
	assert.equal(capturesOf(env).length, 0);
	const topLevel = await run({ kind: "top-level" });
	assert.equal(topLevel.status, "ok", topLevel.error ?? "");
	assert.equal(topLevel.viaAllowlist, true);
	assert.equal(capturesOf(env).length, 1);
});

function ctxEnv() {
	const env = build({ ctxfiles: { tools: ["read"], contextFiles: true }, ext: { tools: ["read"], extensions: ["pext"] } });
	fs.mkdirSync(path.join(env.project, "extensions"));
	fs.writeFileSync(path.join(env.project, "extensions", "pext.ts"), "export default () => {};\n");
	new ProjectTrustStore(env.agentDir).set(env.project, true);
	return env;
}

const argvOf = (env: DispatchEnv, agent: string): readonly string[] | undefined => capturesOf(env).find((c) => c.argv.some((a) => a.endsWith(`prompt-${agent}.md`)))?.argv;

test("restrictedByAllowlist forces context files and project code off for nested children; without it both work", async () => {
	const profile = { ...PARENT, extensions: ["pext"] };
	const tasks = [{ agent: "ctxfiles", task: "t" }, { agent: "ext", task: "t" }];

	const open = ctxEnv();
	const openRun = await nested(open, { profile, containmentRoot: open.project }, tasks);
	assert.equal(openRun.out.isError, false, openRun.text);
	assert.equal(capturesOf(open).length, 2);
	const openArgv = argvOf(open, "ctxfiles");
	assert.ok(openArgv);
	assert.ok(!openArgv.includes("--no-context-files"));
	assert.equal(at(openRun.details.results, 0).forcedNoContextFiles, false);
	assert.equal(at(openRun.details.results, 1).status, "ok");
	assert.ok(argvOf(open, "ext")?.some((a) => a.endsWith("pext.ts")));

	const forced = ctxEnv();
	const forcedRun = await nested(forced, { profile, containmentRoot: forced.project, restrictedByAllowlist: true }, tasks);
	assert.equal(capturesOf(forced).length, 1);
	assert.ok(argvOf(forced, "ctxfiles")?.includes("--no-context-files"));
	assert.equal(at(forcedRun.details.results, 0).forcedNoContextFiles, true);
	assert.equal(at(forcedRun.details.results, 0).status, "ok");
	assert.equal(at(forcedRun.details.results, 1).status, "failed");
	assert.match(at(forcedRun.details.results, 1).error ?? "", /project-controlled code/);
});

test("top level: nothing changes, a child more privileged than any 'parent' simply runs", async () => {
	const env = build({ greedy: { tools: ["read", "bash"], model: "p/odd", skills: [] }, write: WRITE("x/**") });
	const r = await dispatchOnce(env, { tasks: [{ agent: "greedy", task: "t" }, { agent: "write", task: "t" }] });
	assert.equal(r.out.isError, false, r.text);
	assert.equal(spawnCountOf(env), 2);
});

test("model: the session's model is what a child with no declared model runs with, so one that differs from the dispatcher's is refused", async () => {
	const profile = { ...PARENT, model: "p/m" };
	const env = build({ plain: { tools: ["read"] } });
	const mismatch = await nested(env, { profile }, [{ agent: "plain", task: "t" }], { model: { provider: "p", id: "other" } });
	assert.equal(mismatch.out.isError, true);
	assert.match(mismatch.text, /agent "plain": dimension model: .*"p\/other".*"p\/m"/);
	assert.equal(spawnCountOf(env), 0);
	const match = await nested(env, { profile }, [{ agent: "plain", task: "t" }], { model: { provider: "p", id: "m" } });
	assert.equal(match.out.isError, false, match.text);
	assert.equal(spawnCountOf(env), 1);
	assert.equal(modelOf(at(capturesOf(env), 0).argv), "p/m");
});

test("TOCTOU: a tool or CLI configuration changed after the preflight is caught at the spawn and nothing is spawned", async () => {
	const fx = makeCliFixtures();
	const profile = { ...PARENT, model: "p/m", tools: ["write", "jira", "subagent"], cliConfigs: { jira: cliConfig(fx.argvrec) } };
	const rows: Array<[string, AgentSpec, string, string, RegExp]> = [
		["tool", WRITE("src/**"), "write.config.json", JSON.stringify({ blockedPaths: [] }), /dimension restricted writes: tool "write" must also block "src\/\*\*"/],
		["cli", { tools: ["jira"], cliConfigs: { jira: cliConfig(fx.argvrec) } }, "jira.cli.json", JSON.stringify(cliConfig(fx.argvrec, { timeoutMs: 250_000 })), /dimension CLI tools: .*timeoutMs is 250000/],
	];
	for (const [name, spec, file, mutated, expected] of rows) {
		const env = build({ child: spec });
		let hookCalls = 0;
		const models = () => {
			hookCalls++;
			fs.writeFileSync(path.join(env.root, "child", "tools", file), mutated);
			return [];
		};
		const r = await nested(env, { profile }, [{ agent: "child", task: "t", model: "p/m" }], { models });
		assert.ok(hookCalls > 0, name);
		assert.equal(r.details.results.length, 1, `${name}: the refusal must come from the spawn, after the preflight passed`);
		const result = at(r.details.results, 0);
		assert.equal(result.status, "failed", name);
		assert.match(result.error ?? "", /refusing the whole dispatch before spawning anything/, name);
		assert.match(result.error ?? "", expected, name);
		assert.equal(spawnCountOf(env), 0, name);
	}
});

test("spawn-level gate: a nested child that was never checked is refused and nothing is spawned", async () => {
	const env = build({});
	const agent = agentDefinition(env.root, "unchecked", { tools: ["read"] });
	const cfg: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
	const request = { agent: agent.name, task: "t" };
	const r = await withEnv(fakePiEnvFor(env), () =>
		runTask({
			invocation: fakeInvocation(),
			agent,
			request,
			index: 0,
			parentCwd: env.project,
			agentDir: env.agentDir,
			config: makeResolvedConfig(),
			result: newRunningResult(0, request),
			nesting: { receivedDepth: 1, limits: limitsFromConfig(cfg), containmentRoot: env.project, restrictedByAllowlist: false, trusted: true, budget: null, containment: { kind: "inherited", root: env.project }, parentProfile: PARENT },
		}),
	);
	assert.equal(r.status, "failed");
	assert.match(r.error ?? "", /never checked before the spawn/);
	assert.equal(spawnCountOf(env), 0);
});
