import test from "node:test";
import assert from "node:assert/strict";
import { agentDefinition, type AgentSpec } from "../support/agents.ts";
import type { SubagentJson } from "../support/config.ts";
import { makeDispatchEnv, openSession, spawnCountOf as spawnCount, type DispatchEnv } from "../support/dispatch-harness.ts";

function build(agents: Readonly<Record<string, AgentSpec>>, global?: SubagentJson): DispatchEnv {
	const env = makeDispatchEnv("dp", { log: true, ...(global ? { global } : {}) });
	for (const [name, spec] of Object.entries(agents)) agentDefinition(env.root, name, { description: `${name} desc`, ...spec });
	return env;
}

test("depth violations quarantine at session start and are refused at dispatch; a plain agent still runs", async () => {
	const env = build({
		nodepth: { tools: ["read", "subagent"] },
		shell: { tools: ["subagent", "bash"], depth: 1 },
		toohigh: { tools: ["subagent"], depth: 2 },
		plain: { tools: ["read", "bash"] },
		nester: { tools: ["read", "subagent"], depth: 1 },
	});
	const s = await openSession(env);
	const q = s.notes.filter((n) => n.includes("quarantined agent"));
	assert.equal(q.length, 3, s.notes.join("\n"));
	assert.ok(!s.description.includes("nodepth desc") && !s.description.includes("shell desc") && !s.description.includes("toohigh desc"));
	assert.ok(s.description.includes("plain: plain desc") && s.description.includes("nester: nester desc"));
	for (const [agent, re] of [
		["nodepth", /requires depth above 0/],
		["shell", /"bash" is an escape hatch/],
		["toohigh", /exceeds the supported maximum of 1/],
	] as const) {
		const r = await s.run([{ agent, task: "t" }]);
		assert.equal(r.out.isError, true);
		assert.match(r.text, re);
	}
	assert.equal(spawnCount(env), 0);
	const ok = await s.run([{ agent: "plain", task: "t" }]);
	assert.equal(ok.out.isError, false, ok.text);
	assert.equal(spawnCount(env), 1);
});

test("maxDepth 0 in the configuration quarantines a depth-1 agent at session start and refuses it at dispatch", async () => {
	const env = build({ nester: { tools: ["read", "subagent"], depth: 1 }, plain: { tools: ["read"] } }, { maxDepth: 0 });
	const s = await openSession(env);
	assert.equal(s.notes.filter((n) => n.includes("quarantined agent") && n.includes("maxDepth in the configuration")).length, 1, s.notes.join("\n"));
	assert.ok(!s.description.includes("nester desc"));
	const r = await s.run([{ agent: "nester", task: "t" }]);
	assert.equal(r.out.isError, true);
	assert.match(r.text, /depth 1 exceeds the supported maximum of 0 \(maxDepth in the configuration\)/);
	assert.equal(spawnCount(env), 0);
});
