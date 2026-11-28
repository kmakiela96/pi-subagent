import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { RUNTIME, importSrc } from "../support/src.mjs";
import { makeAgentDefinition, makeFakeCtx, fakeInvocation, makeResolvedConfig } from "../support/unit-harness.mjs";
import { makeDispatchEnv, writeAgentWithConfigs, fakePiOverlay, withEnv, loadExtension, startSession, readCaptures, extensionArgs } from "../support/dispatch-harness.mjs";

const WRITE = { blockedPaths: ["src/**"] };

function setup() {
	return makeDispatchEnv("rs", { extensionsDir: true, capture: "capture.log" });
}

function addAgent(root, name, tools, config) {
	return writeAgentWithConfigs(root, name, { tools, configs: config ? { write: config } : undefined });
}

async function dispatch(env, agent, params = {}, parentEnv = {}) {
	return withEnv(fakePiOverlay(env, parentEnv), async () => {
		const { state } = await loadExtension();
		const out = await state.tool.execute("c", { tasks: [{ agent, task: "t" }], ...params }, undefined, undefined, makeFakeCtx({ cwd: env.project }));
		return { out, captures: readCaptures(env.capture) };
	});
}

const eArgs = extensionArgs;

test("(a) template agent: one runtime -e before parent-guard, PI_SUBAGENT_DIR set, write in --tools", async () => {
	const env = setup();
	const dir = addAgent(path.join(env.agentDir, "agents"), "w", ["read", "write"], WRITE);
	const { captures, out } = await dispatch(env, "w");
	assert.equal(captures.length, 1, out.content[0].text);
	const { argv, env: cenv } = captures[0];
	const es = eArgs(argv);
	assert.equal(es.filter((p) => p === RUNTIME).length, 1);
	assert.equal(es[0], RUNTIME);
	assert.match(es[1], /parent-guard\.ts$/);
	assert.equal(cenv.PI_SUBAGENT_DIR, dir);
	assert.ok(path.isAbsolute(cenv.PI_SUBAGENT_DIR));
	assert.deepEqual(argv[argv.indexOf("--tools") + 1].split(","), ["read", "write"]);
});

test("(b) no-template agent: no runtime -e and stale PI_SUBAGENT_DIR is scrubbed", async () => {
	const env = setup();
	addAgent(path.join(env.agentDir, "agents"), "plain", ["read"]);
	const { captures } = await dispatch(env, "plain", {}, { PI_SUBAGENT_DIR: "/stale/dir" });
	assert.equal(captures.length, 1);
	assert.equal("PI_SUBAGENT_DIR" in captures[0].env, false);
	assert.equal(eArgs(captures[0].argv).includes(RUNTIME), false);
});

test("(c) project-scope agent gets its own dir", async () => {
	const env = setup();
	new ProjectTrustStore(env.agentDir).set(env.project, true);
	const root = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(root, { recursive: true });
	const dir = addAgent(root, "pj", ["write"], WRITE);
	const { captures, out } = await dispatch(env, "pj", { agentScope: "both" });
	assert.equal(captures.length, 1, out.content[0].text);
	assert.equal(captures[0].env.PI_SUBAGENT_DIR, dir);
	assert.equal(eArgs(captures[0].argv)[0], RUNTIME);
});

test("(d) missing runtime file: dispatch fails, nothing spawned", async () => {
	const env = setup();
	const dir = addAgent(path.join(env.agentDir, "agents"), "w", ["write"], WRITE);
	const mod = await importSrc("dispatch.ts");
	const agent = makeAgentDefinition(path.join(env.agentDir, "agents"), "w", { tools: ["write"] });
	assert.equal(agent.dir, dir);
	await withEnv({ FAKE_PI_SCRIPT: env.script, FAKE_PI_CAPTURE: env.capture }, async () => {
		const req = { agent: "w", task: "t" };
		const result = await mod.runTask({
			invocation: fakeInvocation(),
			agent,
			request: req,
			index: 0,
			parentCwd: env.project,
			agentDir: env.agentDir,
			config: makeResolvedConfig(),
			result: mod.newRunningResult(0, req),
			runtimePath: path.join(env.project, "missing-runtime.ts"),
			validatedTemplateTools: ["write"],
		});
		assert.equal(result.status, "failed");
		assert.match(result.error, /runtime not found/);
	});
	assert.equal(fs.readFileSync(env.capture, "utf-8"), "");
});

test("(e) buildExtensionArgs orders runtime, guard, then agent extensions", async () => {
	const { buildExtensionArgs } = await importSrc("dispatch.ts");
	assert.deepEqual(buildExtensionArgs({ runtimePath: "/r.ts", guardPath: "/g.ts", extensionPaths: ["/x.ts"] }), ["-e", "/r.ts", "-e", "/g.ts", "-e", "/x.ts"]);
	assert.deepEqual(buildExtensionArgs({ runtimePath: null, guardPath: "/g.ts", extensionPaths: [] }), ["-e", "/g.ts"]);
});

async function runTaskDirect(env, agent, extra) {
	const mod = await importSrc("dispatch.ts");
	return withEnv({ FAKE_PI_SCRIPT: env.script, FAKE_PI_CAPTURE: env.capture }, async () => {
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

test("(f) runTask with a tools directory but no validated set fails closed, nothing spawned", async () => {
	const env = setup();
	addAgent(path.join(env.agentDir, "agents"), "w", ["write"], WRITE);
	const agent = makeAgentDefinition(path.join(env.agentDir, "agents"), "w", { tools: ["write"] });
	const result = await runTaskDirect(env, agent, {});
	assert.equal(result.status, "failed");
	assert.match(result.error, /no validated tool configuration/);
	assert.equal(fs.readFileSync(env.capture, "utf-8"), "");
});

test("(g) tools/ removed or unreadable after validation: runtime still added from the validated set", async () => {
	const env = setup();
	const dir = addAgent(path.join(env.agentDir, "agents"), "w", ["write"], WRITE);
	const agent = makeAgentDefinition(path.join(env.agentDir, "agents"), "w", { tools: ["write"] });
	fs.rmSync(path.join(dir, "tools"), { recursive: true, force: true });
	const result = await runTaskDirect(env, agent, { validatedTemplateTools: ["write"] });
	assert.equal(result.status, "ok", result.error);
	const [cap] = readCaptures(env.capture);
	assert.equal(eArgs(cap.argv).filter((p) => p === RUNTIME).length, 1);
	assert.equal(cap.env.PI_SUBAGENT_DIR, dir);
});

test("(h) two validated template tools yield exactly one runtime -e", async () => {
	const env = setup();
	const dir = addAgent(path.join(env.agentDir, "agents"), "w", ["write", "other"], WRITE);
	const agent = makeAgentDefinition(path.join(env.agentDir, "agents"), "w", { tools: ["write", "other"] });
	const result = await runTaskDirect(env, agent, { validatedTemplateTools: ["write", "other"] });
	assert.equal(result.status, "ok", result.error);
	const [cap] = readCaptures(env.capture);
	assert.equal(eArgs(cap.argv).filter((p) => p === RUNTIME).length, 1);
	assert.equal(cap.env.PI_SUBAGENT_DIR, dir);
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
	writeAgentWithConfigs(agents, "ff", { tools: ["read", "grep"], extensions: ["npm:@ff-labs/pi-fff"] });
	fs.writeFileSync(path.join(env.agentDir, "extensions", "subagent.json"), JSON.stringify({ knownExtensionTools: { "npm:@ff-labs/pi-fff": ["grep", "find"] } }));
	const r = await dispatch(env, "ff", {}, { PI_FFF_MODE: "tools-only" });
	assert.equal(r.captures.length, 1, r.out.content[0].text);
	assert.equal(r.captures[0].env.PI_FFF_MODE, "override");
	const res = r.out.details.results[0];
	assert.deepEqual(res.envPins, { PI_FFF_MODE: "override" });
	assert.equal(res.toolProvenance.grep, "extension:npm:@ff-labs/pi-fff (pinned)");
	assert.equal(res.toolProvenance.read, "builtin");
	assert.deepEqual(res.provenanceNotes, []);

	addAgent(agents, "plain", ["read"]);
	const p = await dispatch(env, "plain", {}, { PI_FFF_MODE: "tools-only" });
	assert.equal("PI_FFF_MODE" in p.captures[p.captures.length - 1].env, false);
	assert.deepEqual(p.out.details.results[0].envPins, {});
	assert.deepEqual(p.out.details.results[0].toolProvenance, { read: "builtin" });
	assert.deepEqual(p.out.details.results[0].provenanceNotes, []);
	assert.match(p.out.content[0].text, /^subagent: 1\/1 ok\n\n### task 1\/1 \| agent: plain \| status: ok \| elapsed: \d+ms \| truncated: no \| usage: 1 turn\n\ndone$/);

	writeAgentWithConfigs(agents, "unk", { tools: ["read"], extensions: ["mystery-ext"] });
	const u = await dispatch(env, "unk", {});
	const ures = u.out.details.results[0];
	assert.equal(ures.toolProvenance.read, "indeterminate");
	assert.equal(ures.provenanceNotes.length, 1, JSON.stringify(ures));
	assert.match(ures.provenanceNotes[0], /"mystery-ext" has no knownExtensionTools entry/);
});
