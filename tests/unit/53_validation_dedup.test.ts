import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { decideAgentToolConfigs } from "../../extensions/subagent/agents/validation.ts";
import { mkTmpDir } from "../support/paths.ts";
import { agentDefinition, type WriteTemplateConfig } from "../support/agents.ts";

test("unattributed tool with no tools/ directory yields exactly one diagnostic and no error", async () => {
	const root = mkTmpDir("vd-");
	const agent = agentDefinition(root, "a", { tools: ["read", "mystery"] });
	const d = await decideAgentToolConfigs(agent, { maxDepth: 1 });
	assert.deepEqual(d.errors, []);
	assert.equal(d.diagnostics.filter((x) => x.tool === "mystery").length, 1);
});

test("unattributed tool next to a restricted tool is rejected exactly once", async () => {
	const root = mkTmpDir("vd-");
	const writeConfig = { blockedPaths: ["src/**"] } satisfies WriteTemplateConfig;
	agentDefinition(root, "a", { tools: ["write", "mystery"], toolConfigs: { write: writeConfig }, compactToolJson: true });
	const agent = agentDefinition(root, "a", { tools: ["write", "mystery"] });
	const d = await decideAgentToolConfigs(agent, { maxDepth: 1 });
	assert.equal(d.errors.filter((e) => e.includes('"mystery"')).length, 1, d.errors.join("\n"));
	assert.equal(d.diagnostics.filter((x) => x.tool === "mystery").length, 0);
	assert.ok(path.isAbsolute(agent.dir));
});
