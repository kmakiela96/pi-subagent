import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { discoverAgents } from "../../extensions/subagent/agents/discovery.ts";
import { parseListStrict } from "../../extensions/subagent/shared/frontmatter.ts";
import { materializeAgent, agentDefinition, type FrontmatterValue } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { mkTmpDir } from "../support/paths.ts";
import type { AgentDiscoveryResult } from "../support/types.ts";

type Broken = { readonly extra: Readonly<Record<string, FrontmatterValue>> } | { readonly raw: string };

function discover(frontmatter: Broken): AgentDiscoveryResult {
	const root = mkTmpDir("disc-");
	const agentDir = path.join(root, "agent");
	const agentsDir = path.join(agentDir, "agents");
	if ("raw" in frontmatter) {
		materializeAgent(agentsDir, "x", { frontmatter: `description: "d"\n${frontmatter.raw}`, body: "body" });
	} else {
		agentDefinition(agentsDir, "x", { description: "d", body: "body", extraFrontmatter: frontmatter.extra });
	}
	return discoverAgents(root, "user", agentDir);
}

function reasonsOf(r: AgentDiscoveryResult): string {
	return r.diagnostics.map((d) => d.reason).join("\n");
}

test("parseListStrict: strings, nulls and lists of strings pass; others fail", () => {
	assert.deepEqual(parseListStrict(undefined), { ok: true, list: [] });
	assert.deepEqual(parseListStrict(null), { ok: true, list: [] });
	assert.deepEqual(parseListStrict("a, b"), { ok: true, list: ["a", "b"] });
	assert.deepEqual(parseListStrict(["a", " b "]), { ok: true, list: ["a", "b"] });
	assert.equal(parseListStrict(5).ok, false);
	assert.equal(parseListStrict({ a: 1 }).ok, false);
	assert.equal(parseListStrict(["x", 5]).ok, false);
});

const LIST_FIELDS = ["tools", "skills", "extensions"] as const;

for (const field of LIST_FIELDS) {
	const cases = [
		["number", { extra: { [field]: 5 } }],
		["object", { raw: `${field}:\n  a: 1` }],
		["list with a non-string", { raw: `${field}: [x, 5]` }],
	] as const satisfies readonly (readonly [string, Broken])[];
	for (const [label, broken] of cases) {
		test(`discovery skips the agent when ${field} is a ${label}`, () => {
			const r = discover(broken);
			assert.deepEqual(r.agents.map((a) => a.name), []);
			const reasons = reasonsOf(r);
			assert.match(reasons, new RegExp(`invalid frontmatter field ${field}`));
			assert.match(reasons, /agent skipped/);
		});
	}
}

test("discovery skips the agent when contextFiles is a non-boolean", () => {
	const r = discover({ extra: { contextFiles: "true" } });
	assert.deepEqual(r.agents, []);
	const reasons = reasonsOf(r);
	assert.match(reasons, /invalid frontmatter field contextFiles/);
	assert.match(reasons, /agent skipped/);
});

test("discovery skips the agent when name is not a string", () => {
	const r = discover({ extra: { name: 5 } });
	assert.deepEqual(r.agents, []);
	const reasons = reasonsOf(r);
	assert.match(reasons, /invalid frontmatter field name/);
	assert.match(reasons, /agent skipped/);
});

test("discovery still loads well-formed agents", () => {
	const r = discover({ extra: { tools: ["read", "grep"], skills: "a, b", extensions: [], contextFiles: true } });
	assert.equal(r.agents.length, 1);
	const agent = at(r.agents, 0);
	assert.deepEqual(agent.tools, ["read", "grep"]);
	assert.deepEqual(agent.skills, ["a", "b"]);
	assert.equal(agent.contextFiles, true);
});

test("discovery parses a bare single-item tools frontmatter form", () => {
	const r = discover({ raw: "tools: write" });
	assert.equal(r.agents.length, 1);
	assert.deepEqual(at(r.agents, 0).tools, ["write"]);
});
