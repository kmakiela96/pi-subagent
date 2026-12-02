import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { discoverAgents } from "../../extensions/subagent/agents/discovery.ts";
import { validateAgentToolConfigs } from "../../extensions/subagent/agents/validation.ts";
import { loadConfig } from "../../extensions/subagent/shared/config.ts";
import { argsToInput, normalizeToolInput, parseScaffoldArgs } from "../../extensions/subagent/scaffold/entry.ts";
import { planScaffold } from "../../extensions/subagent/scaffold/scaffold.ts";
import { agentDefinition, writeRawAgentMd, type AgentSpec } from "../support/agents.ts";
import { cliConfig, makeCliFixtures } from "../support/cli-fixtures.ts";
import { mkTmpDir } from "../support/paths.ts";
import { at } from "../support/at.ts";
import type { ScaffoldInput } from "../support/types.ts";

function discoverRaw(frontmatterDepthLine: string, tools = "[read, subagent]") {
	const root = mkTmpDir("depth-");
	const agentDir = path.join(root, "agent");
	writeRawAgentMd(path.join(agentDir, "agents"), "x", `---\ndescription: d\ntools: ${tools}\n${frontmatterDepthLine}\n---\nbody\n`);
	return at(discoverAgents(root, "user", agentDir).agents, 0);
}

async function problems(depth: number | undefined, tools: readonly string[], maxDepth = 1, extra: AgentSpec = {}): Promise<string> {
	const root = mkTmpDir("depth-");
	const agent = agentDefinition(root, "x", { tools, depth, extensions: ["npm:known"], ...extra });
	return (await validateAgentToolConfigs(agent, { maxDepth, knownExtensionTools: { "npm:known": ["known_tool"] } })).join("\n");
}

test("depth: only a missing key is absent; every invalid value quarantines with exactly one depth error", async () => {
	assert.deepEqual(discoverRaw("other: 1").depth, { kind: "valid", value: 0 });
	assert.deepEqual(discoverRaw("depth: 1").depth, { kind: "valid", value: 1 });
	for (const bad of ["x", "true", "null", "", "-1"]) {
		const agent = discoverRaw(`depth: ${bad}`);
		assert.equal(agent.depth.kind, "invalid", bad);
		const errors = await validateAgentToolConfigs(agent, { maxDepth: 1 });
		assert.equal(errors.length, 1, `${bad}: ${errors.join("\n")}`);
		assert.match(errors.join(""), /invalid frontmatter field depth: must be a non-negative integer/);
	}
});

test("maxDepth: default 1, global only, ceiling 1, did-you-mean for typos", () => {
	const load = (cfg: object): ReturnType<typeof loadConfig> => {
		const root = mkTmpDir("depthcfg-");
		fs.mkdirSync(path.join(root, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(root, "extensions", "subagent.json"), JSON.stringify(cfg));
		return loadConfig(root);
	};
	assert.equal(load({}).base.maxDepth, 1);
	assert.equal(load({ maxDepth: 0 }).base.maxDepth, 0);
	assert.throws(() => load({ maxDepth: 2 }), /maxDepth.*(<=|maximum|at most|must be)/i);
	assert.throws(() => load({ maxDepth: 0.5 }), /maxDepth.*integer/i);
	assert.throws(() => load({ agents: { a: { maxDepth: 0 } } }), /unrecognized key "maxDepth"/);
	assert.throws(() => load({ maxDepht: 1 }), /did you mean "maxDepth"/);
});

test("validation: consistency, ceiling and escape-hatch rules; a plain agent is clean", async () => {
	assert.equal(await problems(undefined, ["read", "bash"]), "");
	assert.equal(await problems(1, ["read", "subagent"]), "");
	assert.match(await problems(undefined, ["read", "subagent"]), /"subagent" \(the dispatcher\) requires depth above 0/);
	assert.match(await problems(1, ["read"]), /depth 1 requires the dispatcher tool "subagent"/);
	assert.match(await problems(2, ["subagent"]), /depth 2 exceeds the supported maximum of 1 \(nesting deeper/);
	assert.match(await problems(1, ["subagent"], 0), /depth 1 exceeds the supported maximum of 0 \(maxDepth in the configuration\)/);
	assert.match(await problems(1, ["subagent", "bash"]), /tool "bash" is an escape hatch/);
	assert.match(await problems(1, ["subagent", "mystery"]), /tool "mystery" is unknown/);
	assert.equal(await problems(1, ["subagent", "read", "write", "edit", "known_tool"]), "");
});

test("validation: a depth-1 agent may hold CLI-backed and template-backed tools", async () => {
	const fx = makeCliFixtures("depth-cli-");
	const cli = await problems(1, ["subagent", "jira"], 1, { cliConfigs: { jira: cliConfig(fx.argvrec) } });
	assert.equal(cli, "");
	const tpl = await problems(1, ["subagent", "write"], 1, { toolConfigs: { write: { blockedPaths: ["src/**"] } } });
	assert.equal(tpl, "");
});

const BASE: ScaffoldInput = { name: "n", scope: "user", description: "d", tools: ["read", "subagent"], extensions: [], skills: [], templateConfigs: {} };

async function plan(input: Parameters<typeof planScaffold>[0], config?: ReturnType<typeof loadConfig>) {
	const root = mkTmpDir("depthscaf-");
	return planScaffold(input, { userAgentsDir: path.join(root, "u"), projectAgentsDir: path.join(root, "p"), config });
}

test("scaffold: command and tool produce byte-identical files with depth; without depth output is unchanged", async () => {
	const parsed = parseScaffoldArgs("n --description d --tools read,subagent --depth 1");
	assert.ok(parsed.ok);
	const fromCommand = await plan(argsToInput(parsed.args, "n", "d", false));
	const fromTool = await plan(normalizeToolInput({ ...BASE, tools: ["read", "subagent"], depth: 1 }));
	assert.ok(fromCommand.ok && fromTool.ok);
	assert.deepEqual(fromCommand.plan.files, fromTool.plan.files);
	assert.match(at(fromTool.plan.files, 0).content, /\ndepth: 1\n/);

	const zero = await plan({ ...BASE, tools: ["read"], depth: 0 });
	const absent = await plan({ ...BASE, tools: ["read"] });
	assert.ok(zero.ok && absent.ok);
	assert.deepEqual(zero.plan.files, absent.plan.files);
	assert.ok(!at(absent.plan.files, 0).content.includes("depth"));
});

test("scaffold refuses bad depth, ceiling, consistency and escape hatches, with nothing planned", async () => {
	const refusal = async (tools: string[], depth: number | undefined, config?: Parameters<typeof plan>[1]): Promise<string> => {
		const r = await plan({ ...BASE, tools, depth }, config);
		assert.equal(r.ok, false);
		assert.ok(!("plan" in r));
		return r.ok ? "" : r.errors.join("\n");
	};
	assert.equal(await refusal(["subagent"], -1), "depth must be a non-negative integer when given, got -1");
	assert.match(await refusal(["subagent"], 2), /depth 2 exceeds the supported maximum of 1/);
	assert.match(await refusal(["subagent"], undefined), /requires depth above 0/);
	assert.match(await refusal(["read"], 1), /requires the dispatcher tool/);
	assert.match(await refusal(["subagent", "bash"], 1), /"bash" is an escape hatch/);
	assert.match(await refusal(["subagent", "mystery"], 1), /"mystery" is unknown/);
	const cfgRoot = mkTmpDir("depthscafcfg-");
	fs.mkdirSync(path.join(cfgRoot, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(cfgRoot, "extensions", "subagent.json"), JSON.stringify({ maxDepth: 0 }));
	assert.match(await refusal(["subagent"], 1, loadConfig(cfgRoot)), /depth 1 exceeds the supported maximum of 0 \(maxDepth in the configuration\)/);
});

test("scaffold CLI parsing rejects a non-integer or negative --depth", () => {
	for (const bad of ["x", "-1", "1.5"]) {
		const parsed = parseScaffoldArgs(`n --depth ${bad}`);
		assert.equal(parsed.ok, false, bad);
		assert.match(parsed.ok ? "" : parsed.error, /--depth must be a non-negative integer/);
	}
});
