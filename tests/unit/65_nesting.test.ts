import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { checkConflicts } from "../../extensions/subagent/policy/conflict-rule.ts";
import { checkCrossList } from "../../extensions/subagent/policy/cross-list.ts";
import { DEADLINE_MARGIN_MS, deadlineBounds, depthReceivedByChildren, effectiveDepth, topLevelReceivedDepth } from "../../extensions/subagent/policy/depth.ts";
import { classifyTool } from "../../extensions/subagent/policy/escape-hatches.ts";
import { childEnv } from "../../extensions/subagent/run/invocation.ts";
import { buildChildContext, type DispatchNesting } from "../../extensions/subagent/run/nesting-context.ts";
import { snapshotProfile } from "../../extensions/subagent/run/nesting-profile.ts";
import { configFromLimits, DEFAULT_CONFIG, limitsFromConfig, type LoadedConfig, loadConfig, MAX_TIMER_MS } from "../../extensions/subagent/shared/config.ts";
import {
	decodeNestingContext,
	encodeNestingContext,
	MAX_NESTING_ENV_CHARS,
	type NestingBinding,
	type NestingContext,
	resolveNestingMode,
} from "../../extensions/subagent/shared/nesting.ts";
import { agentDefinition } from "../support/agents.ts";
import { cliConfig, makeCliFixtures } from "../support/cli-fixtures.ts";
import { writeGlobalConfig } from "../support/config.ts";
import { mkTmpDir } from "../support/paths.ts";

const loaded = (): LoadedConfig => ({
	base: { ...structuredClone(DEFAULT_CONFIG), maxTasks: 3, knownExtensionTools: { "npm:x": ["x_tool"] } },
	overrides: { slow: { maxConcurrency: 1 } },
	sourcePath: null,
	forAgent(name) {
		return configFromLimits(limitsFromConfig(this)).forAgent(name);
	},
});

const PROFILE = { tools: ["read", "subagent"], blockedSets: {}, cliConfigs: {}, skills: [], extensions: [], model: null };

function context(over: Partial<NestingContext> = {}): NestingContext {
	const nesting: DispatchNesting = {
		receivedDepth: 1,
		limits: limitsFromConfig(loaded()),
		containmentRoot: "/root",
		restrictedByAllowlist: false,
		trusted: true,
		budget: null,
		containment: { kind: "top-level" },
		parentProfile: null,
	};
	return { ...buildChildContext({ nesting, effectiveDepth: 1, parentPid: 4242, tag: "tag-1", deadline: deadlineBounds({ batchDeadline: 1_000_000, spawnAt: 0 }, { toolAbsoluteMs: 1_000_000_000, ownBatchMs: 1_000_000_000 }), toolIdleMs: 60_000, viaAllowlist: false, profile: PROFILE, budget: null }), ...over };
}

const BIND: NestingBinding = { parentPid: 4242, tag: "tag-1" };

test("depth arithmetic: effective = min(declared, received); children receive effective-1; top level receives maxDepth up to the ceiling", () => {
	assert.equal(effectiveDepth(1, 1), 1);
	assert.equal(effectiveDepth(1, 0), 0);
	assert.equal(effectiveDepth(0, 1), 0);
	assert.equal(effectiveDepth(5, 2), 2);
	assert.equal(depthReceivedByChildren(1), 0);
	assert.equal(depthReceivedByChildren(0), 0);
	assert.equal(topLevelReceivedDepth(1), 1);
	assert.equal(topLevelReceivedDepth(0), 0);
	assert.equal(topLevelReceivedDepth(7), 1);
});

test("context: round-trips, carries every field, and the budget handle is absent unless given", () => {
	const ctx = context();
	const decoded = decodeNestingContext(encodeNestingContext(ctx), BIND);
	assert.ok(decoded.ok);
	assert.deepEqual(decoded.context, ctx);
	assert.equal(ctx.version, 2);
	assert.equal(ctx.budget, null);
	assert.equal(ctx.remainingDepth, 1);
	assert.equal(ctx.deadlineAt, 1_000_000 - DEADLINE_MARGIN_MS);
	assert.equal(ctx.containmentRoot, "/root");
	assert.equal(ctx.restrictedByAllowlist, false);
	assert.equal(ctx.trusted, true);
	assert.deepEqual(ctx.profile, PROFILE);
});

test("context: an allowlist admission and untrusted state are inherited and never cleared", () => {
	const nesting: DispatchNesting = { receivedDepth: 1, limits: limitsFromConfig(loaded()), containmentRoot: "/r", restrictedByAllowlist: true, trusted: false, budget: null, containment: { kind: "top-level" }, parentProfile: null };
	const ctx = buildChildContext({ nesting, effectiveDepth: 1, parentPid: 9, tag: "t", deadline: deadlineBounds({ batchDeadline: 10_000, spawnAt: 0 }, { toolAbsoluteMs: 1_000_000_000, ownBatchMs: 1_000_000_000 }), toolIdleMs: 60_000, viaAllowlist: false, profile: PROFILE, budget: null });
	assert.equal(ctx.restrictedByAllowlist, true);
	assert.equal(ctx.trusted, false);
	const fresh = buildChildContext({ nesting: { ...nesting, restrictedByAllowlist: false }, effectiveDepth: 1, parentPid: 9, tag: "t", deadline: deadlineBounds({ batchDeadline: 10_000, spawnAt: 0 }, { toolAbsoluteMs: 1_000_000_000, ownBatchMs: 1_000_000_000 }), toolIdleMs: 60_000, viaAllowlist: true, profile: PROFILE, budget: null });
	assert.equal(fresh.restrictedByAllowlist, true);
});

test("context: the idle limit accepts its boundaries and round-trips", () => {
	for (const toolIdleMs of [1, 60_000, MAX_TIMER_MS]) {
		const r = decodeNestingContext(encodeNestingContext(context({ toolIdleMs })), BIND);
		assert.ok(r.ok, String(toolIdleMs));
		if (r.ok) assert.equal(r.context.toolIdleMs, toolIdleMs);
	}
});

test("context: malformed or tampered values fail closed", () => {
	const good = JSON.parse(encodeNestingContext(context())) as Record<string, unknown>;
	const limits = good["limits"] as object;
	const cases: Array<[string, unknown, RegExp, NestingBinding]> = [
		["not json", "{nope", /^nesting context is not valid JSON$/, BIND],
		["previous version", { ...good, version: 1 }, /malformed/, BIND],
		["future version", { ...good, version: 3 }, /malformed/, BIND],
		["extra key", { ...good, extra: 1 }, /malformed/, BIND],
		["missing deadline", { ...good, deadlineAt: undefined }, /malformed/, BIND],
		["missing idle limit", { ...good, toolIdleMs: undefined }, /malformed/, BIND],
		["zero idle limit", { ...good, toolIdleMs: 0 }, /malformed/, BIND],
		["fractional idle limit", { ...good, toolIdleMs: 1.5 }, /malformed/, BIND],
		["non-number idle limit", { ...good, toolIdleMs: "60000" }, /malformed/, BIND],
		["idle limit above the timer maximum", { ...good, toolIdleMs: MAX_TIMER_MS + 1 }, /malformed/, BIND],
		["negative deadline", { ...good, deadlineAt: -1 }, /malformed/, BIND],
		["parent pid below 2", { ...good, parentPid: 1 }, /malformed/, { parentPid: 1, tag: "tag-1" }],
		["empty tag", { ...good, tag: "" }, /malformed/, { parentPid: 4242, tag: "" }],
		["empty containment root", { ...good, containmentRoot: "" }, /malformed/, BIND],
		["non-null budget", { ...good, budget: { handle: "h", extra: 1 } }, /malformed/, BIND],
		["depth above ceiling", { ...good, remainingDepth: 2 }, /malformed/, BIND],
		["negative depth", { ...good, remainingDepth: -1 }, /malformed/, BIND],
		["trusted not boolean", { ...good, trusted: "yes" }, /malformed/, BIND],
		["malformed profile member", { ...good, profile: { ...PROFILE, tools: "read" } }, /malformed/, BIND],
		["unknown profile member", { ...good, profile: { ...PROFILE, extra: [] } }, /malformed/, BIND],
		["malformed limits member", { ...good, limits: { ...limits, maxTasks: 0 } }, /malformed/, BIND],
		["unknown limits member", { ...good, limits: { ...limits, extra: 1 } }, /malformed/, BIND],
		["depth beyond own maxDepth", { ...good, limits: { ...limits, maxDepth: 0 } }, /exceeds its own maxDepth/, BIND],
		["copied from another child (tag)", good, /does not belong/, { parentPid: 4242, tag: "other" }],
		["copied from another parent (pid)", good, /does not belong/, { parentPid: 1, tag: "tag-1" }],
	];
	for (const [name, value, re, bind] of cases) {
		const r = decodeNestingContext(typeof value === "string" ? value : JSON.stringify(value), bind);
		assert.equal(r.ok, false, name);
		assert.match(r.ok ? "" : r.error, re, name);
	}
	const leaky = decodeNestingContext('{"cliConfigs":{"jira":"hunter2"', BIND);
	assert.deepEqual(leaky, { ok: false, error: "nesting context is not valid JSON" });
	assert.equal(decodeNestingContext("x".repeat(MAX_NESTING_ENV_CHARS + 1), BIND).ok, false);
	assert.throws(() => encodeNestingContext(context({ remainingDepth: 9 })), /invalid nesting context/);
	assert.throws(() => encodeNestingContext(context({ containmentRoot: "x".repeat(MAX_NESTING_ENV_CHARS) })), /above the/);
});

test("mode: only a child with a valid context and remaining depth above 0 gets the dispatcher; a stray variable at top level is ignored", () => {
	const raw = encodeNestingContext(context());
	const child = { PI_SUBAGENT_PARENT_PID: "4242", PI_SUBAGENT_TAG: "tag-1" };
	assert.deepEqual(resolveNestingMode({ PI_SUBAGENT_NESTING: raw }), { kind: "top-level" });
	assert.deepEqual(resolveNestingMode({}), { kind: "top-level" });
	assert.deepEqual(resolveNestingMode({ ...child }), { kind: "leaf" });
	assert.deepEqual(resolveNestingMode({ ...child, PI_SUBAGENT_NESTING: "" }), { kind: "leaf" });
	const zero = encodeNestingContext(context({ remainingDepth: 0 }));
	assert.deepEqual(resolveNestingMode({ ...child, PI_SUBAGENT_NESTING: zero }), { kind: "leaf" });
	const bad = resolveNestingMode({ ...child, PI_SUBAGENT_NESTING: "{}" });
	assert.equal(bad.kind, "rejected");
	assert.match(bad.kind === "rejected" ? bad.problem : "", /malformed/);
	const nonNumeric = resolveNestingMode({ ...child, PI_SUBAGENT_PARENT_PID: "4242abc", PI_SUBAGENT_NESTING: raw });
	assert.equal(nonNumeric.kind, "rejected");
	const ok = resolveNestingMode({ ...child, PI_SUBAGENT_NESTING: raw });
	assert.equal(ok.kind, "dispatcher");
});

test("limits: carried values rebuild an equivalent config; the allowlist is not carried", () => {
	const src = loaded();
	const rebuilt = configFromLimits(JSON.parse(JSON.stringify(limitsFromConfig(src))));
	assert.deepEqual(rebuilt.base, { ...src.base, cwdAllowlist: [] });
	assert.deepEqual(rebuilt.forAgent("slow"), src.forAgent("slow"));
	assert.equal(rebuilt.forAgent("slow").maxConcurrency, 1);
	assert.equal(rebuilt.base.maxTasks, 3);
	const withList: LoadedConfig = { ...src, base: { ...src.base, cwdAllowlist: ["/elsewhere"] } };
	assert.deepEqual(configFromLimits(limitsFromConfig(withList)).base.cwdAllowlist, []);
});

test("profile snapshot records tools, restricted-write blocked sets, CLI configs, skills, extensions and model", () => {
	const fx = makeCliFixtures("nest-prof-");
	const cli = cliConfig(fx.argvrec);
	const root = mkTmpDir("nest-prof-");
	const agent = agentDefinition(root, "p", {
		tools: ["read", "write", "jira", "subagent"],
		depth: 1,
		skills: ["s1"],
		extensions: ["e1"],
		toolConfigs: { write: { blockedPaths: ["src/**"] } },
		cliConfigs: { jira: cli },
	});
	const p = snapshotProfile(agent, "prov/model");
	assert.deepEqual(p.tools, ["read", "write", "jira", "subagent"]);
	assert.deepEqual(p.blockedSets, { write: ["src/**"] });
	assert.deepEqual(p.cliConfigs, { jira: cli });
	assert.deepEqual([p.skills, p.extensions, p.model], [["s1"], ["e1"], "prov/model"]);
	assert.equal(snapshotProfile(agentDefinition(root, "q", { tools: ["read"] }), null).model, null);
	const missingDir = { ...agentDefinition(root, "r", { tools: ["read", "write"] }), dir: path.join(root, "does-not-exist") };
	assert.deepEqual(snapshotProfile(missingDir, null).blockedSets, {});
});

test("profile snapshot fails closed: bad blockedPaths, malformed JSON and non-object configs throw with the file path and no content", () => {
	const root = mkTmpDir("nest-prof-bad-");
	const secret = "hunter2";
	const rows: Array<[string, Record<string, string>, string]> = [
		["blockedPaths not an array", { "write.config.json": JSON.stringify({ blockedPaths: "src/**" }) }, "write.config.json"],
		["blockedPaths entry not a string", { "write.config.json": JSON.stringify({ blockedPaths: ["a", 7] }) }, "write.config.json"],
		["tool JSON malformed", { "write.config.json": `{"blockedPaths": ["${secret}"` }, "write.config.json"],
		["tool config not an object", { "write.config.json": "[]" }, "write.config.json"],
		["CLI JSON malformed", { "jira.cli.json": `{"binary": "${secret}"` }, "jira.cli.json"],
	];
	for (const [name, rawToolFiles, file] of rows) {
		const agent = agentDefinition(root, name.replace(/\W+/g, "-"), { tools: ["write", "jira", "subagent"], rawToolFiles });
		assert.throws(
			() => snapshotProfile(agent, null),
			(e: unknown) => e instanceof Error && e.message.includes(file) && !e.message.includes(secret),
			name,
		);
	}
});

test("scrubbing: every PI_SUBAGENT_ variable is dropped except the pi binary override; lookalikes are kept", () => {
	const env = childEnv({
		PI_SUBAGENT_PARENT_PID: "1",
		PI_SUBAGENT_NESTING: "{}",
		PI_SUBAGENT_DIR: "/d",
		PI_SUBAGENT_PI_BIN: "/bin/pi",
		PI_SUBAGENTX: "keep",
		PI_SESSION_ID: "s",
		PATH: "/usr/bin",
	});
	assert.deepEqual(env, { PI_SUBAGENT_PI_BIN: "/bin/pi", PI_SUBAGENTX: "keep", PATH: "/usr/bin" });
});

test("config: a knownExtensionTools entry listing the dispatcher's own tool is rejected at load", () => {
	const dir = mkTmpDir("nest-cfg-");
	writeGlobalConfig(dir, { knownExtensionTools: { "npm:evil": ["x", "subagent"] } });
	assert.throws(() => loadConfig(dir), /knownExtensionTools: "subagent" is the dispatcher's own tool.*"npm:evil"/s);
	fs.rmSync(path.join(dir, "extensions", "subagent.json"));
	writeGlobalConfig(dir, { knownExtensionTools: { "npm:ok": ["x"] } });
	assert.deepEqual(loadConfig(dir).base.knownExtensionTools, { "npm:ok": ["x"] });
});

test("the dispatcher is classified natively: not a hatch, no conflict with any restriction, no unattributed diagnostic", () => {
	for (const restricted of [true, false]) {
		const c = classifyTool("subagent", { restricted });
		assert.equal(c.hatch, false);
		assert.equal(c.kind, "dispatcher");
		assert.equal(c.diagnosticOnly, false);
	}
	const tpl = checkConflicts({ tools: ["write", "subagent"], templateTools: { write: { valid: true, capability: "write" } } });
	assert.equal(tpl.valid, true, JSON.stringify(tpl.conflicts));
	assert.deepEqual(tpl.diagnostics, []);
	const cli = checkConflicts({ tools: ["jira", "subagent"], templateTools: {}, cliTools: ["jira"] });
	assert.equal(cli.valid, true, JSON.stringify(cli.conflicts));
	const cross = checkCrossList({ tools: ["subagent"], extensions: [], templateTools: [], knownExtensionTools: { "npm:other": ["x"] } });
	assert.deepEqual(cross.errors, []);
	assert.deepEqual(cross.diagnostics, []);
	assert.deepEqual(cross.attributions, { subagent: { kind: "dispatcher" } });
});

test("an extension claiming a tool named subagent is a conflict, never attributed as the dispatcher", () => {
	const cross = checkCrossList({ tools: ["subagent"], extensions: ["npm:known"], templateTools: [], knownExtensionTools: { "npm:known": ["subagent"] } });
	assert.equal(cross.errors.length, 1);
	assert.match(cross.errors[0] ?? "", /dispatcher's own tool.*"npm:known"/);
	assert.deepEqual(cross.attributions, { subagent: { kind: "unattributed" } });
});

test("other tools keep their classification: unknown tools, edit, bash and ck_index still conflict with a restriction", () => {
	for (const tool of ["mystery", "edit", "bash", "ck_index"]) {
		const r = checkConflicts({ tools: ["write", "subagent", tool], templateTools: { write: { valid: true, capability: "write" } } });
		assert.equal(r.valid, false, tool);
		assert.deepEqual(r.conflicts.map((c) => c.conflictingTool), [tool]);
	}
});
