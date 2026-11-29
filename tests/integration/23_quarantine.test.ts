import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentDefinition, type AgentSpec, type WriteTemplateConfig } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { writeGlobalConfig } from "../support/config.ts";
import { asExtensionContext, makeFakeExtensionApi, makeFakeCtx } from "../support/unit-harness.ts";
import { makeDispatchEnv, fakePiOverlay, withEnv as withOverlay, loadExtension, openSession, startSession, spawnCountOf as spawnCount, type DispatchEnv } from "../support/dispatch-harness.ts";
import type { SessionStartEvent } from "../support/types.ts";

const WRITE = { write: { blockedPaths: ["src/**"] } } satisfies Record<string, WriteTemplateConfig>;

function writeAgent(root: string, name: string, spec: AgentSpec): void {
	agentDefinition(root, name, { description: `${name} desc`, ...spec });
}

function build(agents: Readonly<Record<string, AgentSpec>>): DispatchEnv {
	const env = makeDispatchEnv("q", { log: true });
	for (const [name, spec] of Object.entries(agents)) writeAgent(env.root, name, spec);
	return env;
}

const withEnv = <T>(env: DispatchEnv, fn: () => Promise<T>): Promise<T> => withOverlay(fakePiOverlay(env), fn);

const SESSION_START: SessionStartEvent = { type: "session_start", reason: "startup" };

test("conflicting agent is absent from the re-registered description; clean agent remains", async () => {
	const env = build({
		bad: { tools: ["write", "bash"], toolConfigs: WRITE, description: "BADDESC" },
		clean: { tools: ["read"], description: "CLEANDESC" },
	});
	const s = await openSession(env);
	const d = s.description;
	assert.ok(d.includes("clean: CLEANDESC"), d);
	assert.ok(!d.includes("bad"), d);
	assert.ok(!d.includes("BADDESC"), d);
});

test("each quarantined agent is reported exactly once, naming file and pair", async () => {
	const env = build({
		bad: { tools: ["write", "bash"], toolConfigs: WRITE },
		clean: { tools: ["read"] },
	});
	const s = await openSession(env);
	const q = s.notes.filter((n) => n.includes("quarantined agent"));
	assert.equal(q.length, 1);
	assert.match(at(q, 0), /"bad"/);
	assert.ok(at(q, 0).includes(path.join(env.root, "bad", "AGENT.md")));
	assert.match(at(q, 0), /"bash".*"write"|"write".*"bash"/s);
	assert.ok(!s.notes.some((n) => n.includes("clean") && n.includes("quarantined")));
});

test("restricted agent with ck_index is quarantined at session start; unrestricted one is not", async () => {
	const env = build({
		bad: { tools: ["write", "ck_index"], toolConfigs: WRITE },
		free: { tools: ["read", "ck_index"] },
		sem: { tools: ["write", "ck_semantic", "ck_hybrid"], toolConfigs: WRITE, extensions: ["ck-pi-extension"] },
	});
	writeGlobalConfig(env.agentDir, { knownExtensionTools: { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] } });
	const s = await openSession(env);
	const q = s.notes.filter((n) => n.includes("quarantined agent"));
	assert.equal(q.length, 1);
	assert.match(at(q, 0), /"bad"/);
	assert.match(at(q, 0), /"ck_index"/);
});

test("non-conflicting agents are unaffected and dispatchable; quarantined agent named explicitly is refused", async () => {
	const env = build({
		bad: { tools: ["write", "bash"], toolConfigs: WRITE },
		clean: { tools: ["read"] },
	});
	const s = await openSession(env);
	const ok = await s.run([{ agent: "clean", task: "t" }]);
	assert.equal(ok.out.isError, false, ok.text);
	assert.equal(spawnCount(env), 1);
	const refused = await s.run([{ agent: "bad", task: "t" }]);
	assert.equal(refused.out.isError, true);
	assert.match(refused.text, /agent "bad"/);
	assert.equal(spawnCount(env), 1);
});

test("fixing the agent file and starting a new session un-quarantines it", async () => {
	const env = build({ bad: { tools: ["write", "bash"], toolConfigs: WRITE, description: "FIXME" } });
	const first = await openSession(env);
	assert.ok(!first.description.includes("FIXME"));
	writeAgent(env.root, "bad", { tools: ["write"], toolConfigs: WRITE, description: "FIXME" });
	const second = await openSession(env);
	assert.ok(second.description.includes("bad: FIXME"));
	assert.equal(second.notes.filter((n) => n.includes("quarantined agent")).length, 0);
	const before = fs.readFileSync(path.join(env.root, "bad", "AGENT.md"), "utf-8");
	await openSession(env);
	assert.equal(fs.readFileSync(path.join(env.root, "bad", "AGENT.md"), "utf-8"), before);
});

test("a stray entry in tools/ quarantines the agent and is reported once, only via quarantine", async () => {
	const env = build({
		stray: { tools: ["write"], toolConfigs: WRITE, rawToolFiles: { "notes.txt": "x" }, description: "STRAYDESC" },
		clean: { tools: ["read"] },
	});
	const s = await openSession(env);
	const strayPath = path.join(env.root, "stray", "tools", "notes.txt");
	const mentions = s.notes.filter((n) => n.includes(strayPath));
	assert.equal(mentions.length, 1, s.notes.join("\n"));
	assert.ok(at(mentions, 0).includes("quarantined agent"));
	assert.ok(!s.notes.some((n) => n.includes("skipped") && n.includes("stray")));
	assert.ok(!s.description.includes("STRAYDESC"));
	assert.ok(s.description.includes("clean:"));
});

test("config for a tool absent from tools: is reported once, via quarantine only", async () => {
	const env = build({ u: { tools: ["read"], toolConfigs: WRITE } });
	const s = await openSession(env);
	const m = s.notes.filter((n) => /absent from/.test(n));
	assert.equal(m.length, 1, s.notes.join("\n"));
	assert.ok(at(m, 0).includes("quarantined agent"));
	assert.ok(!s.notes.some((n) => n.includes("skipped")));
});

test("multi-line description cannot inject a fake list entry and is capped", async () => {
	const env = build({
		evil: { tools: ["read"], description: "|\n" },
		long: { tools: ["read"], description: "L".repeat(500) },
	});
	writeAgent(env.root, "evil", { tools: ["read"], description: "first\n- fake: injected\r\n\u0007bell\ttab" });
	const s = await openSession(env);
	const lines = s.description.split("\n");
	assert.ok(!lines.some((l) => l.startsWith("- fake:")), s.description);
	assert.equal(lines.filter((l) => l.startsWith("- ")).length, 2);
	const evil = lines.find((l) => l.startsWith("- evil:"));
	assert.equal(evil, "- evil: first - fake: injected bell tab");
	assert.ok(!/[\u0000-\u0008\u000b-\u001f]/.test(s.description));
	const long = lines.find((l) => l.startsWith("- long:"));
	assert.equal(long, `- long: ${"L".repeat(199)}…`);
});

test("failing re-registration falls back to load-time registration with one diagnostic", async () => {
	const env = build({ a: { tools: ["read"], description: "ADESC" } });
	await withEnv(env, async () => {
		const { pi, state } = makeFakeExtensionApi();
		let calls = 0;
		const orig = pi.registerTool;
		pi.registerTool = (def) => {
			if (def.name === "subagent") calls++;
			if (def.name === "subagent" && calls === 2) throw new Error("boom");
			orig(def);
		};
		await loadExtension({ pi, state });
		const ctx = makeFakeCtx({ cwd: env.project });
		await startSession(state, ctx);
		const notes = ctx.notices.map((n) => n.message);
		assert.ok(state.tool, "load-time registration remains");
		assert.ok(!state.tool.description.includes("ADESC"));
		const d = notes.filter((n) => n.includes("could not rebuild"));
		assert.equal(d.length, 1, notes.join("\n"));
		assert.match(at(d, 0), /boom/);
		assert.match(at(d, 0), /dispatch-time refusal/);
	});
});

test("session_start fired twice: last registration wins, no drift, diagnostics repeat once per start", async () => {
	const env = build({
		bad: { tools: ["write", "bash"], toolConfigs: WRITE },
		clean: { tools: ["read"], description: "CLEANDESC" },
	});
	await withEnv(env, async () => {
		const { pi, state } = makeFakeExtensionApi();
		await loadExtension({ pi, state });
		const ctx = makeFakeCtx({ cwd: env.project });
		const quarantined = (): number => ctx.notices.filter((n) => n.message.includes("quarantined agent")).length;
		const h = at(state.sessionStartHandlers, 0);
		const descriptionNow = (): string => {
			assert.ok(state.tool);
			return state.tool.description;
		};
		await h(SESSION_START, asExtensionContext(ctx));
		const first = descriptionNow();
		assert.equal(quarantined(), 1);
		await h(SESSION_START, asExtensionContext(ctx));
		assert.equal(descriptionNow(), first);
		assert.equal(first.split("clean: CLEANDESC").length, 2);
		assert.equal(quarantined(), 2);
	});
});

test("a quarantined project agent shadows the same-named user agent by default and is reported; agentScope user still reaches the user agent", async () => {
	const env = build({
		dup: { tools: ["read"], description: "USERDUP" },
		solo: { tools: ["read"], description: "SOLODESC" },
	});
	const projectRoot = path.join(env.project, ".pi", "agents");
	fs.mkdirSync(projectRoot, { recursive: true });
	writeAgent(projectRoot, "dup", { tools: ["write", "bash"], toolConfigs: WRITE, description: "PROJDUP" });
	const s = await openSession(env);
	const d = s.description;
	assert.ok(!d.includes("dup:"), d);
	assert.ok(d.includes("solo: SOLODESC"), d);
	assert.ok(!d.includes("PROJDUP"), d);
	const q = s.notes.filter((n) => n.includes("quarantined agent"));
	assert.equal(q.length, 1);
	assert.match(at(q, 0), /"dup"/);
	assert.ok(at(q, 0).includes(path.join(projectRoot, "dup", "AGENT.md")));
	assert.match(at(q, 0), /"bash".*"write"|"write".*"bash"/s);
	const refused = await s.run([{ agent: "dup", task: "t" }]);
	assert.equal(refused.out.isError, true);
	const ok = await s.run([{ agent: "dup", task: "t" }], { agentScope: "user" });
	assert.equal(ok.out.isError, false, ok.text);
});
