import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { RUNTIME, importSrc, SRC_FILES } from "../support/src.ts";
import { agentDefinition, type WriteTemplateConfig } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { fakeInvocation, makeResolvedConfig } from "../support/unit-harness.ts";
import { makeDispatchEnv, withEnv, dispatchOnce, capturesOf, fakePiEnvFor, extensionArgs, type DispatchEnv, type DispatchOnceResult } from "../support/dispatch-harness.ts";
import { writeGlobalConfig } from "../support/config.ts";
import type { AgentDefinition, SubagentParams, TaskStatus } from "../support/types.ts";
import type { FakePiCapture } from "../support/fake-pi-script.ts";
import type { RunOptions } from "../../extensions/subagent/dispatch.ts";

const mod = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

const WRITE = { blockedPaths: ["src/**"] } satisfies WriteTemplateConfig;

function setup(): DispatchEnv {
	return makeDispatchEnv("rs", { extensionsDir: true, capture: "capture.log" });
}

function addAgent(root: string, name: string, tools: readonly string[], config?: WriteTemplateConfig): string {
	return agentDefinition(root, name, { tools, toolConfigs: config ? { write: config } : undefined, compactToolJson: true }).dir;
}

interface Dispatched extends DispatchOnceResult {
	readonly captures: readonly FakePiCapture[];
}

async function dispatch(env: DispatchEnv, agent: string, params: Omit<SubagentParams, "tasks"> = {}, parentEnv: Readonly<Record<string, string>> = {}): Promise<Dispatched> {
	const r = await withEnv(parentEnv, () => dispatchOnce(env, { tasks: [{ agent, task: "t" }], ...params }));
	return { ...r, captures: capturesOf(env) };
}

const eArgs = extensionArgs;

test("(a) template agent: one runtime -e before parent-guard, PI_SUBAGENT_DIR set, write in --tools", async () => {
	const env = setup();
	const dir = addAgent(path.join(env.agentDir, "agents"), "w", ["read", "write"], WRITE);
	const { captures, text } = await dispatch(env, "w");
	assert.equal(captures.length, 1, text);
	const { argv, env: cenv } = at(captures, 0);
	const es = eArgs(argv);
	assert.equal(es.filter((p) => p === RUNTIME).length, 1);
	assert.equal(at(es, 0), RUNTIME);
	assert.match(at(es, 1), /parent-guard\.ts$/);
	assert.equal(cenv["PI_SUBAGENT_DIR"], dir);
	assert.ok(path.isAbsolute(cenv["PI_SUBAGENT_DIR"] ?? ""));
	assert.deepEqual(at(argv, argv.indexOf("--tools") + 1).split(","), ["read", "write"]);
});

test("(b) no-template agent: no runtime -e and stale PI_SUBAGENT_DIR is scrubbed", async () => {
	const env = setup();
	addAgent(path.join(env.agentDir, "agents"), "plain", ["read"]);
	const { captures } = await dispatch(env, "plain", {}, { PI_SUBAGENT_DIR: "/stale/dir" });
	assert.equal(captures.length, 1);
	assert.equal("PI_SUBAGENT_DIR" in at(captures, 0).env, false);
	assert.equal(eArgs(at(captures, 0).argv).includes(RUNTIME), false);
});

test("(c) project-scope agent gets its own dir", async () => {
	const env = setup();
	new ProjectTrustStore(env.agentDir).set(env.project, true);
	const root = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(root, { recursive: true });
	const dir = addAgent(root, "pj", ["write"], WRITE);
	const { captures, text } = await dispatch(env, "pj", { agentScope: "both" });
	assert.equal(captures.length, 1, text);
	assert.equal(at(captures, 0).env["PI_SUBAGENT_DIR"], dir);
	assert.equal(at(eArgs(at(captures, 0).argv), 0), RUNTIME);
});

async function runTaskDirect(env: DispatchEnv, agent: AgentDefinition, extra: Partial<RunOptions>): Promise<Awaited<ReturnType<typeof mod.runTask>>> {
	return withEnv(fakePiEnvFor(env), async () => {
		const req = { agent: agent.name, task: "t" };
		return await mod.runTask({
			invocation: fakeInvocation(),
			agent,
			request: req,
			index: 0,
			parentCwd: env.project,
			agentDir: env.agentDir,
			config: makeResolvedConfig(),
			result: mod.newRunningResult(0, req),
			...extra,
		});
	});
}

function captureText(env: DispatchEnv): string {
	assert.ok(env.capture);
	return fs.readFileSync(env.capture, "utf-8");
}

test("(d) missing runtime file: dispatch fails, nothing spawned", async () => {
	const env = setup();
	const dir = addAgent(path.join(env.agentDir, "agents"), "w", ["write"], WRITE);
	const agent = agentDefinition(path.join(env.agentDir, "agents"), "w", { tools: ["write"] });
	assert.equal(agent.dir, dir);
	const result = await runTaskDirect(env, agent, {
		runtimePath: path.join(env.project, "missing-runtime.ts"),
		validatedTemplateTools: ["write"],
	});
	assert.equal<TaskStatus>(result.status, "failed");
	assert.match(result.error ?? "", /runtime not found/);
	assert.equal(captureText(env), "");
});

test("(e) buildExtensionArgs orders runtime, guard, then agent extensions", () => {
	assert.deepEqual(mod.buildExtensionArgs({ runtimePath: "/r.ts", guardPath: "/g.ts", extensionPaths: ["/x.ts"] }), ["-e", "/r.ts", "-e", "/g.ts", "-e", "/x.ts"]);
	assert.deepEqual(mod.buildExtensionArgs({ runtimePath: null, guardPath: "/g.ts", extensionPaths: [] }), ["-e", "/g.ts"]);
});

test("(f) runTask with a tools directory but no validated set fails closed, nothing spawned", async () => {
	const env = setup();
	addAgent(path.join(env.agentDir, "agents"), "w", ["write"], WRITE);
	const agent = agentDefinition(path.join(env.agentDir, "agents"), "w", { tools: ["write"] });
	const result = await runTaskDirect(env, agent, {});
	assert.equal<TaskStatus>(result.status, "failed");
	assert.match(result.error ?? "", /no validated tool configuration/);
	assert.equal(captureText(env), "");
});

test("(g) tools/ removed or unreadable after validation: runtime still added from the validated set", async () => {
	const env = setup();
	const dir = addAgent(path.join(env.agentDir, "agents"), "w", ["write"], WRITE);
	const agent = agentDefinition(path.join(env.agentDir, "agents"), "w", { tools: ["write"] });
	fs.rmSync(path.join(dir, "tools"), { recursive: true, force: true });
	const result = await runTaskDirect(env, agent, { validatedTemplateTools: ["write"] });
	assert.equal<TaskStatus>(result.status, "ok", result.error ?? "");
	const cap = at(capturesOf(env), 0);
	assert.equal(eArgs(cap.argv).filter((p) => p === RUNTIME).length, 1);
	assert.equal(cap.env["PI_SUBAGENT_DIR"], dir);
});

test("(h) two validated template tools yield exactly one runtime -e", async () => {
	const env = setup();
	const dir = addAgent(path.join(env.agentDir, "agents"), "w", ["write", "other"], WRITE);
	const agent = agentDefinition(path.join(env.agentDir, "agents"), "w", { tools: ["write", "other"] });
	const result = await runTaskDirect(env, agent, { validatedTemplateTools: ["write", "other"] });
	assert.equal<TaskStatus>(result.status, "ok", result.error ?? "");
	const cap = at(capturesOf(env), 0);
	assert.equal(eArgs(cap.argv).filter((p) => p === RUNTIME).length, 1);
	assert.equal(cap.env["PI_SUBAGENT_DIR"], dir);
});

test("(P2) pinned env and provenance reach the child and details; text body unchanged for no-extension agent", async () => {
	const env = setup();
	const agents = path.join(env.agentDir, "agents");
	const pkgDir = path.join(env.agentDir, "npm", "node_modules", "@ff-labs", "pi-fff");
	fs.mkdirSync(path.join(pkgDir, "src"), { recursive: true });
	fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@ff-labs/pi-fff", pi: { extensions: ["./src/index.ts"] } }));
	fs.writeFileSync(path.join(pkgDir, "src", "index.ts"), "export default function () {}\n");
	fs.writeFileSync(path.join(env.agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@ff-labs/pi-fff"] }));
	fs.mkdirSync(path.join(env.agentDir, "extensions", "mystery-ext"), { recursive: true });
	fs.writeFileSync(path.join(env.agentDir, "extensions", "mystery-ext", "index.ts"), "export default function () {}\n");
	agentDefinition(agents, "ff", { tools: ["read", "grep"], extensions: ["npm:@ff-labs/pi-fff"], compactToolJson: true });
	writeGlobalConfig(env.agentDir, { knownExtensionTools: { "npm:@ff-labs/pi-fff": ["grep", "find"] } });
	const r = await dispatch(env, "ff", {}, { PI_FFF_MODE: "tools-only" });
	assert.equal(r.captures.length, 1, r.text);
	assert.equal(at(r.captures, 0).env["PI_FFF_MODE"], "override");
	const res = at(r.details.results, 0);
	assert.deepEqual(res.envPins, { PI_FFF_MODE: "override" });
	assert.equal(res.toolProvenance["grep"], "extension:npm:@ff-labs/pi-fff (pinned)");
	assert.equal(res.toolProvenance["read"], "builtin");
	assert.deepEqual(res.provenanceNotes, []);

	addAgent(agents, "plain", ["read"]);
	const p = await dispatch(env, "plain", {}, { PI_FFF_MODE: "tools-only" });
	assert.equal("PI_FFF_MODE" in at(p.captures, p.captures.length - 1).env, false);
	const pres = at(p.details.results, 0);
	assert.deepEqual(pres.envPins, {});
	assert.deepEqual(pres.toolProvenance, { read: "builtin" });
	assert.deepEqual(pres.provenanceNotes, []);
	assert.match(p.text, /^subagent: 1\/1 ok\n\n### task 1\/1 \| agent: plain \| status: ok \| elapsed: \d+ms \| truncated: no \| usage: 1 turn\n\ndone$/);

	agentDefinition(agents, "unk", { tools: ["read"], extensions: ["mystery-ext"], compactToolJson: true });
	const u = await dispatch(env, "unk", {});
	const ures = at(u.details.results, 0);
	assert.equal(ures.toolProvenance["read"], "indeterminate");
	assert.equal(ures.provenanceNotes.length, 1, JSON.stringify(ures));
	assert.match(at(ures.provenanceNotes, 0), /"mystery-ext" has no knownExtensionTools entry/);
});
