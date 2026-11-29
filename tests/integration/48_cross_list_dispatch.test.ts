import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentDefinition, type AgentSpec } from "../support/agents.ts";
import { at } from "../support/at.ts";
import type { SubagentJson } from "../support/config.ts";
import { makeDispatchEnv, openSession, spawnCount, type DispatchEnv } from "../support/dispatch-harness.ts";

const KNOWN = { "ck-pi-extension": ["ck_semantic", "ck_hybrid"] } satisfies Record<string, string[]>;

function build(agents: Readonly<Record<string, AgentSpec>>, global: SubagentJson = { knownExtensionTools: KNOWN }): DispatchEnv {
	const env = makeDispatchEnv("cl", { extensionsDir: true, global, log: true });
	for (const [name, spec] of Object.entries(agents)) agentDefinition(env.root, name, spec);
	for (const ext of new Set(Object.values(agents).flatMap((a) => a.extensions ?? []))) {
		fs.mkdirSync(path.join(env.agentDir, "extensions", ext), { recursive: true });
		fs.writeFileSync(path.join(env.agentDir, "extensions", ext, "index.ts"), "export default function () {}\n");
	}
	return env;
}

test("ck_semantic without ck-pi-extension: quarantined and dispatch refused, nothing spawned", async () => {
	const env = build({ bad: { tools: ["read", "ck_semantic"] }, good: { tools: ["read"] } });
	const s = await openSession(env);
	const q = s.notes.filter((n) => n.includes("quarantined agent"));
	assert.equal(q.length, 1);
	assert.match(at(q, 0), /"bad"/);
	assert.match(at(q, 0), /provided by extension "ck-pi-extension", which is not in this agent's extensions: list/);
	assert.ok(!s.description.includes("bad:"), s.description);
	const out = await s.run([{ agent: "bad", task: "t" }]);
	assert.equal(out.out.isError, true);
	assert.match(out.text, /provided by extension/);
	assert.ok(env.log);
	assert.equal(spawnCount(env.log), 0);
});

test("agent with no tools/ dir is still cross-list checked; listing the extension fixes it", async () => {
	const env = build({ ok: { tools: ["read", "ck_semantic"], extensions: ["ck-pi-extension"] } });
	const s = await openSession(env);
	assert.equal(s.notes.filter((n) => n.includes("quarantined agent")).length, 0, s.notes.join("\n"));
	const out = await s.run([{ agent: "ok", task: "t" }]);
	assert.equal(out.out.isError, false, out.text);
	assert.equal(at(out.details.results, 0).toolProvenance["ck_semantic"], "extension:ck-pi-extension");
});

test("unattributed tool without restriction: diagnostic at session start, agent still listed and dispatchable", async () => {
	const env = build({ u: { tools: ["read", "mystery"] } });
	const s = await openSession(env);
	const d = s.notes.filter((n) => n.includes('tool "mystery" is not attributable to a built-in, template, or known extension'));
	assert.equal(d.length, 1);
	assert.ok(at(d, 0).includes(path.join(env.root, "u", "AGENT.md")));
	assert.equal(s.notes.filter((n) => n.includes("quarantined")).length, 0);
	assert.ok(s.description.includes("u:"), s.description);
	const out = await s.run([{ agent: "u", task: "t" }]);
	assert.equal(out.out.isError, false, out.text);
	assert.equal(at(out.details.results, 0).toolProvenance["mystery"], "unattributed");
	assert.ok(env.log);
	assert.equal(spawnCount(env.log), 1);
});
