import test from "node:test";
import assert from "node:assert/strict";
import type { AgentDefinition } from "../../extensions/subagent/agents/discovery.ts";
import { isBudgetEngaged } from "../../extensions/subagent/run/budget-access.ts";

const agent = (depth: AgentDefinition["depth"]): Pick<AgentDefinition, "depth"> => ({ depth });
const valid = (value: number) => agent({ kind: "valid", value });
const NESTING = { budget: null };

test("engagement: one reason per row", () => {
	const rows: [string, object | undefined, number, Pick<AgentDefinition, "depth">[], boolean][] = [
		["no agent can dispatch", undefined, 1, [valid(0), valid(0)], false],
		["no agents at all", undefined, 1, [], false],
		["maxDepth 0 switches it off despite a depth-1 agent", undefined, 0, [valid(1)], false],
		["an agent with an invalid depth does not count", undefined, 1, [agent({ kind: "invalid", problem: "x" })], false],
		["a depth-1 agent at the top level", undefined, 1, [valid(0), valid(1)], true],
		["a nested dispatcher is always engaged", NESTING, 1, [valid(0)], true],
		["a nested dispatcher stays engaged even with maxDepth 0", NESTING, 0, [], true],
	];
	for (const [why, nesting, maxDepth, agents, expected] of rows) {
		assert.equal(isBudgetEngaged(nesting, { maxDepth }, agents), expected, why);
	}
});

test("engagement is decided per dispatch: a depth-1 agent appearing later turns it on from then on", () => {
	const cfg = { maxDepth: 1 };
	assert.equal(isBudgetEngaged(undefined, cfg, [valid(0)]), false);
	assert.equal(isBudgetEngaged(undefined, cfg, [valid(0), valid(1)]), true);
	assert.equal(isBudgetEngaged(undefined, cfg, [valid(0), valid(1)]), true);
});
