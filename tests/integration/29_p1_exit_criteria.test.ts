import test from "node:test";
import assert from "node:assert/strict";
import { cleanup } from "../support/helpers.ts";
import { agentDefinition, type WriteTemplateConfig } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { makeDispatchEnv, openSession, spawnCount } from "../support/dispatch-harness.ts";

const WRITE = { write: { blockedPaths: ["src/**"] } } satisfies Record<string, WriteTemplateConfig>;

test("run H2 shape (write restricted + edit) is quarantined at session start and refused at dispatch", async () => {
	const env = makeDispatchEnv("p1h2", { log: true });
	try {
		agentDefinition(env.root, "bad", { tools: ["write", "edit"], description: "BADDESC", toolConfigs: WRITE });
		agentDefinition(env.root, "clean", { tools: ["read"], description: "CLEANDESC" });
		const s = await openSession(env);
		const q = s.notes.filter((n) => n.includes("quarantined agent"));
		assert.equal(q.length, 1);
		assert.match(at(q, 0), /"edit".*"write"|"write".*"edit"/s);
		assert.ok(s.description.includes("clean: CLEANDESC"));
		assert.ok(!s.description.includes("BADDESC"));
		const res = await s.run([{ agent: "bad", task: "t" }]);
		assert.match(res.text, /edit/);
		assert.ok(env.log);
		assert.equal(spawnCount(env.log), 0, "nothing spawned");
	} finally {
		cleanup(env.agentDir, env.project);
	}
});
