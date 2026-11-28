import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { mkTmpDir } from "../support/unit-harness.mjs";
import { makeAgentDefinition } from "../support/unit-harness.mjs";
import { writeAgentWithConfigs } from "../support/dispatch-harness.mjs";
import { importSrc, VALIDATION } from "../support/src.mjs";

const { decideAgentToolConfigs } = await importSrc(VALIDATION);

test("unattributed tool with no tools/ directory yields exactly one diagnostic and no error", async () => {
	const root = mkTmpDir("vd-");
	const agent = makeAgentDefinition(root, "a", { tools: ["read", "mystery"] });
	const d = await decideAgentToolConfigs(agent, {});
	assert.deepEqual(d.errors, []);
	assert.equal(d.diagnostics.filter((x) => x.tool === "mystery").length, 1);
});

test("unattributed tool next to a restricted tool is rejected exactly once", async () => {
	const root = mkTmpDir("vd-");
	writeAgentWithConfigs(root, "a", { tools: ["write", "mystery"], configs: { write: { blockedPaths: ["src/**"] } } });
	const agent = makeAgentDefinition(root, "a", { tools: ["write", "mystery"] });
	const d = await decideAgentToolConfigs(agent, {});
	assert.equal(d.errors.filter((e) => e.includes('"mystery"')).length, 1, d.errors.join("\n"));
	assert.equal(d.diagnostics.filter((x) => x.tool === "mystery").length, 0);
	assert.ok(path.isAbsolute(agent.dir));
});
