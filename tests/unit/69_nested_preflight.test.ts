import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentDefinition } from "../../extensions/subagent/agents/discovery.ts";
import { nestedPreflight, type NestedPreflightInput, type NestedPreflightResult } from "../../extensions/subagent/host/nested-preflight.ts";
import { DEFAULT_CONFIG, limitsFromConfig, type LoadedConfig } from "../../extensions/subagent/shared/config.ts";
import type { NestingContext, RestrictionProfile } from "../../extensions/subagent/shared/nesting.ts";
import type { TaskRequest } from "../../extensions/subagent/shared/types.ts";
import { agentDefinition, type AgentSpec } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { makeResolvedConfig } from "../support/config.ts";
import { mkTmpDir } from "../support/paths.ts";

const ROOT = fs.realpathSync(mkTmpDir("pf-root-"));
const OUTSIDE = fs.realpathSync(mkTmpDir("pf-outside-"));
const AGENTS = mkTmpDir("pf-agents-");

const PARENT_PROFILE: RestrictionProfile = Object.freeze({ tools: ["read", "write", "subagent"], blockedSets: { write: ["src/**"] }, cliConfigs: {}, skills: [], extensions: [], model: "p/m" });

function context(profile: RestrictionProfile = PARENT_PROFILE): NestingContext {
	const loaded: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
	return {
		version: 2,
		parentPid: 4242,
		tag: "t",
		remainingDepth: 1,
		budget: null,
		deadlineAt: Date.now() + 60_000,
		toolIdleMs: 60_000,
		containmentRoot: ROOT,
		restrictedByAllowlist: false,
		trusted: true,
		profile,
		limits: limitsFromConfig(loaded),
	};
}

let counter = 0;
function agent(spec: AgentSpec = { tools: ["read"] }): AgentDefinition {
	return agentDefinition(AGENTS, `a${counter++}`, spec);
}

function run(agents: readonly AgentDefinition[], requests: readonly TaskRequest[], over: Partial<NestedPreflightInput> = {}): NestedPreflightResult {
	return nestedPreflight({
		nesting: context(),
		requests,
		resolved: new Map(agents.map((a) => [a.name, a])),
		configFor: () => makeResolvedConfig(),
		cwd: ROOT,
		fallbackModel: "p/m",
		...over,
	});
}

function refusal(r: NestedPreflightResult): string {
	assert.equal(r.kind, "refused");
	return r.kind === "refused" ? r.message : "";
}

const lines = (text: string, re: RegExp): number => text.split("\n").filter((l) => re.test(l)).length;

test("an accepted batch hands back one checked profile per request, carrying the model the spawn will use", () => {
	const a = agent();
	const withOwn = agent({ tools: ["read"], model: "p/m" });
	const reqs: TaskRequest[] = [{ agent: a.name, task: "t" }, { agent: withOwn.name, task: "t", model: "p/m" }];
	const r = run([a, withOwn], reqs);
	assert.equal(r.kind, "ok");
	if (r.kind !== "ok") return;
	assert.equal(r.profiles.size, 2);
	assert.equal(r.profiles.get(at(reqs, 0))?.model, "p/m");
	assert.deepEqual(r.profiles.get(at(reqs, 1))?.tools, ["read"]);
});

test("model: the session fallback is what the child runs with when nothing else declares one, so a mismatch is refused", () => {
	const none = agent();
	assert.match(refusal(run([none], [{ agent: none.name, task: "t" }], { fallbackModel: "p/other" })), /dimension model: .*"p\/other".*"p\/m"/);
	assert.match(refusal(run([none], [{ agent: none.name, task: "t" }], { fallbackModel: undefined })), /dimension model: the child would use none/);
	const declared = agent({ tools: ["read"], model: "p/m" });
	assert.equal(run([declared], [{ agent: declared.name, task: "t" }], { fallbackModel: "p/other" }).kind, "ok");
	assert.equal(run([none], [{ agent: none.name, task: "t", model: "p/m" }], { fallbackModel: "p/other" }).kind, "ok");
});

test("an unreadable child configuration refuses as profile-unusable instead of throwing", () => {
	const broken = agent({ tools: ["write"], rawToolFiles: { "write.config.json": "{ not json" } });
	const text = refusal(run([broken], [{ agent: broken.name, task: "t" }]));
	assert.match(text, /dimension profile: the child's own restrictions \(.*write\.config\.json: not valid JSON\)/);
});

test("a cwd resolution that throws refuses with a cwd violation instead of throwing", () => {
	const a = agent();
	const text = refusal(run([a], [{ agent: a.name, task: "t" }], { configFor: () => { throw new Error("config exploded"); } }));
	assert.match(text, new RegExp(`agent "${a.name}": dimension cwd containment: cwd could not be resolved \\(config exploded\\)`));
});

test("identical (agent, model) pairs are examined once; different models for one agent are examined separately", () => {
	const greedy = agent({ tools: ["read", "bash"] });
	const same = refusal(run([greedy], [{ agent: greedy.name, task: "1" }, { agent: greedy.name, task: "2" }]));
	assert.equal(lines(same, /dimension tools: "bash"/), 1);
	const split = refusal(run([greedy], [{ agent: greedy.name, task: "1" }, { agent: greedy.name, task: "2", model: "p/m" }, { agent: greedy.name, task: "3", model: "p/x" }]));
	assert.equal(lines(split, /dimension tools: "bash"/), 2);
});

test("a request for an agent that was not resolved is skipped, not refused", () => {
	const a = agent();
	const reqs: TaskRequest[] = [{ agent: "ghost", task: "t" }, { agent: a.name, task: "t" }];
	const r = run([a], reqs);
	assert.equal(r.kind, "ok");
	if (r.kind === "ok") {
		assert.equal(r.profiles.has(at(reqs, 0)), false);
		assert.equal(r.profiles.has(at(reqs, 1)), true);
	}
});

test("two requests for the same agent that differ only in cwd are each checked: only the one outside the root is refused", () => {
	const a = agent();
	const inside = path.join(ROOT, "inside");
	fs.mkdirSync(inside, { recursive: true });
	const text = refusal(run([a], [{ agent: a.name, task: "t", cwd: inside }, { agent: a.name, task: "t", cwd: OUTSIDE }]));
	assert.equal(lines(text, /dimension cwd containment/), 1);
	assert.match(text, new RegExp(`cwd ${OUTSIDE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is outside the containment root`));
	assert.match(text, /1 privilege violation/);
});
