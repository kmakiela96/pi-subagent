import test from "node:test";
import assert from "node:assert/strict";
import { deadlineBounds } from "../../extensions/subagent/policy/depth.ts";
import { buildChildContext, type DispatchNesting } from "../../extensions/subagent/run/nesting-context.ts";
import { DEFAULT_CONFIG, limitsFromConfig, type LoadedConfig } from "../../extensions/subagent/shared/config.ts";
import { type BudgetHandle, decodeNestingContext, encodeNestingContext } from "../../extensions/subagent/shared/nesting.ts";

const cfg: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
const handle: BudgetHandle = { socketPath: "/tmp/pi-sb-abc123/b.sock", token: "ab".repeat(24) };
const nesting: DispatchNesting = { receivedDepth: 1, limits: limitsFromConfig(cfg), containmentRoot: "/r", restrictedByAllowlist: false, trusted: true, budget: handle, containment: { kind: "top-level" }, parentProfile: null };
const profile = { tools: [], blockedSets: {}, cliConfigs: {}, skills: [], extensions: [], model: null };
const ctx = buildChildContext({ nesting, effectiveDepth: 1, parentPid: 77, tag: "t", deadline: deadlineBounds({ batchDeadline: 10_000, spawnAt: 0 }, { toolAbsoluteMs: 1_000_000_000, ownBatchMs: 1_000_000_000 }), toolIdleMs: 60_000, viaAllowlist: false, profile, budget: handle });
const bind = { parentPid: 77, tag: "t" };

function decodeWith(budget: unknown) {
	return decodeNestingContext(JSON.stringify({ ...ctx, budget }), bind);
}

test("buildChildContext carries the handle it is given and it round-trips", () => {
	assert.deepEqual(ctx.budget, handle);
	const ok = decodeNestingContext(encodeNestingContext(ctx), bind);
	assert.ok(ok.ok);
	assert.deepEqual(ok.context.budget, handle);
});

test("handle boundaries: path length 104 passes and 105 fails; token length 32 and 128 pass, 31 and 129 fail", () => {
	const hex = (n: number) => "a".repeat(n);
	const rows: Array<[string, BudgetHandle, boolean]> = [
		["path 104", { ...handle, socketPath: "/".padEnd(104, "x") }, true],
		["path 105", { ...handle, socketPath: "/".padEnd(105, "x") }, false],
		["token 31", { ...handle, token: hex(31) }, false],
		["token 32", { ...handle, token: hex(32) }, true],
		["token 128", { ...handle, token: hex(128) }, true],
		["token 129", { ...handle, token: hex(129) }, false],
		["token not hex", { ...handle, token: "Z".repeat(32) }, false],
	];
	for (const [name, budget, ok] of rows) {
		const r = decodeWith(budget);
		assert.equal(r.ok, ok, name);
		if (!r.ok) assert.ok(!r.error.includes(budget.token), name);
	}
});

test("a handle with an extra key, or the old placeholder shape, is rejected and encoding refuses an invalid one", () => {
	for (const budget of [{ ...handle, extra: 1 }, { handle: "x" }]) assert.equal(decodeWith(budget).ok, false);
	assert.throws(() => encodeNestingContext({ ...ctx, budget: { ...handle, token: "zz" } }));
});
