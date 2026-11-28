import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeFakeCtx } from "../support/unit-harness.mjs";
import { makeDispatchEnv, writeAgentWithConfigs, fakePiOverlay, withEnv, loadExtension, startSession, spawnCount } from "../support/dispatch-harness.mjs";

const KNOWN = { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] };

function build(agents, global = { knownExtensionTools: KNOWN }) {
	const env = makeDispatchEnv("cl", { extensionsDir: true, global, log: true });
	for (const [name, spec] of Object.entries(agents)) writeAgentWithConfigs(env.root, name, { tools: spec.tools, extensions: spec.extensions });
	for (const ext of new Set(Object.values(agents).flatMap((a) => a.extensions ?? []))) {
		fs.mkdirSync(path.join(env.agentDir, "extensions", ext), { recursive: true });
		fs.writeFileSync(path.join(env.agentDir, "extensions", ext, "index.ts"), "export default function () {}\n");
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

test("ck_semantic without ck-pi-extension: quarantined and dispatch refused, nothing spawned", async () => {
	const env = build({ bad: { tools: ["read", "ck_semantic"] }, good: { tools: ["read"] } });
	const s = await session(env);
	const q = s.notes.filter((n) => n.includes("quarantined agent"));
	assert.equal(q.length, 1);
	assert.match(q[0], /"bad"/);
	assert.match(q[0], /provided by extension "ck-pi-extension", which is not in this agent's extensions: list/);
	assert.ok(!s.state.tool.description.includes("bad:"), s.state.tool.description);
	const out = await s.run([{ agent: "bad", task: "t" }]);
	assert.equal(out.isError, true);
	assert.match(out.content[0].text, /provided by extension/);
	assert.equal(spawnCount(env.log), 0);
});

test("agent with no tools/ dir is still cross-list checked; listing the extension fixes it", async () => {
	const env = build({ ok: { tools: ["read", "ck_semantic"], extensions: ["ck-pi-extension"] } });
	const s = await session(env);
	assert.equal(s.notes.filter((n) => n.includes("quarantined agent")).length, 0, s.notes.join("\n"));
	const out = await s.run([{ agent: "ok", task: "t" }]);
	assert.equal(out.isError, false, out.content[0].text);
	assert.equal(out.details.results[0].toolProvenance.ck_semantic, "extension:ck-pi-extension");
});

test("unattributed tool without restriction: diagnostic at session start, agent still listed and dispatchable", async () => {
	const env = build({ u: { tools: ["read", "mystery"] } });
	const s = await session(env);
	const d = s.notes.filter((n) => n.includes('tool "mystery" is not attributable to a built-in, template, or known extension'));
	assert.equal(d.length, 1);
	assert.ok(d[0].includes(path.join(env.root, "u", "AGENT.md")));
	assert.equal(s.notes.filter((n) => n.includes("quarantined")).length, 0);
	assert.ok(s.state.tool.description.includes("u:"), s.state.tool.description);
	const out = await s.run([{ agent: "u", task: "t" }]);
	assert.equal(out.isError, false, out.content[0].text);
	assert.equal(out.details.results[0].toolProvenance.mystery, "unattributed");
	assert.equal(spawnCount(env.log), 1);
});
