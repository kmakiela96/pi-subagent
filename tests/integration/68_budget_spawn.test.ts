import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { agentDefinition } from "../support/agents.ts";
import { importSrc, SRC_FILES } from "../support/src.ts";
import { fakeInvocation, makeResolvedConfig } from "../support/unit-harness.ts";
import { fakePiEnvFor, makeDispatchEnv, withEnv, type DispatchEnv } from "../support/dispatch-harness.ts";
import type { AgentDefinition, TaskResult } from "../support/types.ts";
import type { RunOptions } from "../../extensions/subagent/dispatch.ts";
import type { DispatchNesting } from "../../extensions/subagent/run/nesting-context.ts";
import { BudgetLostError, type BudgetPort, type Lease } from "../../extensions/subagent/process/budget-port.ts";
import type { SlotKind } from "../../extensions/subagent/process/budget-pool.ts";
import type { BudgetAccess } from "../../extensions/subagent/run/budget-access.ts";
import { limitsFromConfig, DEFAULT_CONFIG, type LoadedConfig } from "../../extensions/subagent/shared/config.ts";

const mod = await importSrc<typeof import("../../extensions/subagent/dispatch.ts")>(SRC_FILES.DISPATCH);

function setup(): { env: DispatchEnv; agent: (depth?: number) => AgentDefinition } {
	const env = makeDispatchEnv("bsp", { capture: "capture.log" });
	return { env, agent: (depth = 0) => agentDefinition(env.root, `a${depth}`, { tools: ["read"], depth }) };
}

function spawned(env: DispatchEnv): number {
	return fs.readFileSync(env.capture ?? "", "utf8").split("\n").filter(Boolean).length;
}

interface FakeLease {
	readonly lease: Lease;
	readonly releases: () => number;
}

function fakeLease(kind: SlotKind, onRelease: () => void = () => undefined): FakeLease {
	let n = 0;
	return {
		lease: {
			kind,
			release() {
				n++;
				if (n === 1) onRelease();
			},
			lost: new Promise<BudgetLostError>(() => undefined),
		},
		releases: () => n,
	};
}

function accessFor(acquire: BudgetPort["acquire"], port?: () => Promise<BudgetPort>): BudgetAccess {
	const p: BudgetPort = { acquire, lost: new Promise<BudgetLostError>(() => undefined) };
	return {
		kind: "top-level",
		handle: async () => ({ socketPath: "/unused", token: "t" }),
		port: port ?? (async () => p),
	};
}

const NESTING: DispatchNesting = (() => {
	const cfg: LoadedConfig = { base: DEFAULT_CONFIG, overrides: {}, sourcePath: null, forAgent: () => DEFAULT_CONFIG };
	return { receivedDepth: 1, limits: limitsFromConfig(cfg), containmentRoot: "/r", restrictedByAllowlist: false, trusted: false, budget: null, containment: { kind: "top-level" }, parentProfile: null };
})();

function run(env: DispatchEnv, agent: AgentDefinition, extra: Partial<RunOptions>): Promise<TaskResult> {
	return withEnv(fakePiEnvFor(env), () => {
		const req = { agent: agent.name, task: "t" };
		return mod.runTask({
			invocation: fakeInvocation(),
			agent,
			request: req,
			index: 0,
			parentCwd: env.project,
			agentDir: env.agentDir,
			config: makeResolvedConfig(),
			result: mod.newRunningResult(0, req),
			...extra,
		});
	});
}

test("a budget that is required but missing refuses the task without spawning", async () => {
	const { env, agent } = setup();
	const r = await run(env, agent(), { budget: { kind: "none" } });
	assert.equal(r.status, "failed");
	assert.match(r.error ?? "", /no shared budget coordinator/);
	assert.equal(spawned(env), 0);
});

test("the coordinator being lost while the slot is requested aborts the task without spawning", async () => {
	const { env, agent } = setup();
	const r = await run(env, agent(), { budget: accessFor(() => Promise.reject(new BudgetLostError("gone"))) });
	assert.equal(r.status, "aborted");
	assert.match(r.error ?? "", /coordinator was lost \(gone\)/);
	assert.equal(spawned(env), 0);
});

test("a coordinator that cannot be started fails the task without spawning", async () => {
	const { env, agent } = setup();
	const r = await run(env, agent(), { budget: accessFor(() => Promise.reject(new Error("unused")), () => Promise.reject(new Error("no socket"))) });
	assert.equal(r.status, "failed");
	assert.match(r.error ?? "", /could not obtain a live-session slot/);
	assert.equal(spawned(env), 0);
});

test("a leaf child acquires a leaf slot, a child with depth above 0 a dispatcher slot, and each is released once after the run", async () => {
	for (const [depth, kind] of [[0, "leaf"], [1, "dispatcher"]] as const) {
		const { env, agent } = setup();
		const asked: SlotKind[] = [];
		const held = fakeLease(kind);
		const def = agent(depth);
		const r = await run(env, def, {
			...(depth > 0 ? { nesting: NESTING } : {}),
			budget: accessFor(async (k) => (asked.push(k), held.lease)),
		});
		assert.equal(r.status, "ok", r.error ?? "");
		assert.deepEqual(asked, [kind]);
		assert.equal(held.releases(), 1);
	}
});

test("the slot is released only after the run has finished, not while the child still counts as running", async () => {
	const { env, agent } = setup();
	const def = agent();
	const req = { agent: def.name, task: "t" };
	const result = mod.newRunningResult(0, req);
	let runningAtRelease: boolean | null = null;
	const held = fakeLease("leaf", () => (runningAtRelease = result.running));
	const r = await run(env, def, { result, budget: accessFor(async () => held.lease) });
	assert.equal(r.status, "ok", r.error ?? "");
	assert.equal(runningAtRelease, false);
	assert.equal(held.releases(), 1);
});

test("a spawn failure still releases the slot", async () => {
	const { env, agent } = setup();
	const held = fakeLease("leaf");
	const r = await run(env, agent(), { invocation: { command: "/nonexistent/pi-binary", prefixArgs: [], description: "missing" }, budget: accessFor(async () => held.lease) });
	assert.equal(r.status, "failed");
	assert.equal(held.releases(), 1);
});

test("a task still queued when the batch deadline passes releases its slot and reports the batch timeout without spawning", async () => {
	const { env, agent } = setup();
	const deadline = Date.now() + 50;
	const held = fakeLease("leaf");
	const r = await run(env, agent(), {
		batchDeadline: deadline,
		budget: accessFor(async () => {
			await new Promise((res) => setTimeout(res, 120));
			return held.lease;
		}),
	});
	assert.equal(r.status, "timeout:batchAbsoluteMs");
	assert.equal(spawned(env), 0);
	assert.equal(held.releases(), 1);
});

test("an unbudgeted access runs the child with no slot", async () => {
	const { env, agent } = setup();
	const r = await run(env, agent(), { budget: { kind: "unbudgeted" } });
	assert.equal(r.status, "ok", r.error ?? "");
	assert.equal(spawned(env), 1);
});
