import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { deadlineBounds } from "../../extensions/subagent/policy/depth.ts";
import { buildChildContext, type DispatchNesting } from "../../extensions/subagent/run/nesting-context.ts";
import { configFromLimits, DEFAULT_CONFIG, limitsFromConfig, loadConfig } from "../../extensions/subagent/shared/config.ts";
import { decodeNestingContext, encodeNestingContext } from "../../extensions/subagent/shared/nesting.ts";
import { mkTmpDir } from "../support/paths.ts";
import { cleanup } from "../support/helpers.ts";

function load(value: unknown) {
	const root = mkTmpDir("budgetcfg-");
	try {
		fs.mkdirSync(path.join(root, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(root, "extensions", "subagent.json"), JSON.stringify(value));
		return loadConfig(root);
	} finally {
		cleanup(root);
	}
}

function loadError(value: unknown): string {
	try {
		load(value);
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
	return assert.fail("expected the configuration to be rejected");
}

test("defaults are 8 live sessions and a reserve of 2", () => {
	const cfg = load({});
	assert.equal(cfg.base.maxLiveSessions, 8);
	assert.equal(cfg.base.leafReserve, 2);
	assert.equal(DEFAULT_CONFIG.maxLiveSessions, 8);
	assert.equal(DEFAULT_CONFIG.leafReserve, 2);
});

test("a reserve not smaller than the cap is rejected with a clear hint, also when only the cap is lowered", () => {
	const msg = loadError({ maxLiveSessions: 4, leafReserve: 4 });
	assert.match(msg, /leafReserve \(4\) must be smaller than maxLiveSessions \(4\)/);
	assert.match(msg, /Ways forward/);
	assert.match(loadError({ maxLiveSessions: 2 }), /leafReserve \(2\) must be smaller than maxLiveSessions \(2\)/);
});

test("bounds: cap at least 1, reserve at least 0, integers only, accepted edge values", () => {
	const rows: [object, string][] = [
		[{ maxLiveSessions: 0 }, "/maxLiveSessions"],
		[{ maxLiveSessions: 1.5 }, "/maxLiveSessions"],
		[{ leafReserve: -1 }, "/leafReserve"],
		[{ leafReserve: 0.5 }, "/leafReserve"],
	];
	for (const [bad, keyPath] of rows) {
		const msg = loadError(bad);
		assert.match(msg, /invalid configuration/);
		assert.ok(msg.includes(keyPath), `${keyPath} in: ${msg}`);
	}
	const edge = load({ maxLiveSessions: 1, leafReserve: 0 });
	assert.deepEqual([edge.base.maxLiveSessions, edge.base.leafReserve], [1, 0]);
});

test("the keys are global only: a per-agent override is rejected as unrecognized", () => {
	assert.match(loadError({ agents: { a: { maxLiveSessions: 3 } } }), /unrecognized key "maxLiveSessions"/);
	assert.match(loadError({ maxLiveSession: 3 }), /unrecognized key "maxLiveSession"/);
});

function ctxFor(config: object) {
	const nesting: DispatchNesting = { receivedDepth: 1, limits: limitsFromConfig(load(config)), containmentRoot: "/r", restrictedByAllowlist: false, trusted: true, budget: null, containment: { kind: "top-level" }, parentProfile: null };
	const profile = { tools: ["read", "subagent"], blockedSets: {}, cliConfigs: {}, skills: [], extensions: [], model: null };
	return buildChildContext({ nesting, effectiveDepth: 1, parentPid: 9, tag: "t", deadline: deadlineBounds({ batchDeadline: 10_000, spawnAt: 0 }, { toolAbsoluteMs: 1_000_000_000, ownBatchMs: 1_000_000_000 }), toolIdleMs: 60_000, viaAllowlist: false, profile, budget: null });
}

const BIND = { parentPid: 9, tag: "t" };

test("the limits are carried through the nesting context, so a nested dispatcher uses the top-level values", () => {
	const decoded = decodeNestingContext(encodeNestingContext(ctxFor({ maxLiveSessions: 5, leafReserve: 1 })), BIND);
	assert.ok(decoded.ok);
	const nested = configFromLimits(decoded.context.limits);
	assert.deepEqual([nested.base.maxLiveSessions, nested.base.leafReserve], [5, 1]);
});

test("a carried context whose reserve is not smaller than its cap is refused at decode", () => {
	const ctx = ctxFor({});
	const r = decodeNestingContext(JSON.stringify({ ...ctx, limits: { ...ctx.limits, leafReserve: 8 } }), BIND);
	assert.ok(!r.ok);
	assert.match(r.error, /leafReserve/);
});

test("a carried context from an older parent, missing either limit field, is refused at decode", () => {
	const ctx = ctxFor({});
	for (const key of ["maxLiveSessions", "leafReserve"] as const) {
		const { [key]: _omitted, ...limits } = ctx.limits;
		const r = decodeNestingContext(JSON.stringify({ ...ctx, limits }), BIND);
		assert.ok(!r.ok, key);
		assert.match(r.error, /malformed/, key);
	}
});
