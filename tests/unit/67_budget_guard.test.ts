import test from "node:test";
import assert from "node:assert/strict";
import { BudgetLostError, type BudgetPort } from "../../extensions/subagent/process/budget-port.ts";
import type { BudgetAccess } from "../../extensions/subagent/run/budget-access.ts";
import { guardDispatch } from "../../extensions/subagent/run/budget-guard.ts";
import { newRunningResult } from "../../extensions/subagent/run/spawn.ts";
import type { TaskResult, TaskStatus } from "../../extensions/subagent/shared/types.ts";
import { deferred } from "../../extensions/subagent/process/budget-port.ts";

function fakeNested() {
	const lost = deferred<BudgetLostError>();
	const port: BudgetPort = { acquire: () => Promise.reject(new Error("unused")), lost: lost.promise };
	const access: BudgetAccess = { kind: "nested", handle: async () => ({ socketPath: "/x", token: "ab".repeat(24) }), port: async () => port };
	return { access, lose: () => lost.resolve(new BudgetLostError("gone")) };
}

function results(statuses: readonly TaskStatus[]): TaskResult[] {
	return statuses.map((status, i) => ({ ...newRunningResult(i, { agent: "a", task: "t" }), status, running: false, error: `own ${status}` }));
}

async function flush(): Promise<void> {
	await new Promise((r) => setImmediate(r));
}

test("a nested dispatcher with no budget handle is refused with a clear message", async () => {
	const r = await guardDispatch({ kind: "none" }, undefined);
	assert.ok(!r.ok);
	assert.match(r.message, /no budget coordinator handle/);
});

test("an unreachable coordinator is refused", async () => {
	const access: BudgetAccess = { kind: "nested", handle: async () => ({ socketPath: "/x", token: "ab".repeat(24) }), port: () => Promise.reject(new BudgetLostError("x")) };
	const r = await guardDispatch(access, undefined);
	assert.ok(!r.ok);
	assert.match(r.message, /unreachable/);
});

test("losing the coordinator aborts the dispatch and relabels only the aborted tasks; finished tasks keep their result", async () => {
	const { access, lose } = fakeNested();
	const r = await guardDispatch(access, undefined);
	assert.ok(r.ok);
	assert.equal(r.guard.signal.aborted, false);
	lose();
	await flush();
	assert.equal(r.guard.signal.aborted, true);
	const rs = results(["ok", "aborted", "failed", "timeout:batchAbsoluteMs"]);
	r.guard.annotate(rs);
	assert.deepEqual(rs.map((x) => x.error), ["own ok", "the shared budget coordinator was lost (gone); this task was aborted and its processes terminated", "own failed", "own timeout:batchAbsoluteMs"]);
});

test("a user abort that came first keeps its own status and message even if the coordinator is lost afterwards", async () => {
	const { access, lose } = fakeNested();
	const user = new AbortController();
	const r = await guardDispatch(access, user.signal);
	assert.ok(r.ok);
	user.abort();
	lose();
	await flush();
	const rs = results(["aborted"]);
	r.guard.annotate(rs);
	assert.equal(rs[0]?.error, "own aborted");
});

test("a disposed guard ignores a later loss, and the user signal still propagates", async () => {
	const { access, lose } = fakeNested();
	const user = new AbortController();
	const r = await guardDispatch(access, user.signal);
	assert.ok(r.ok);
	r.guard.dispose();
	lose();
	await flush();
	assert.equal(r.guard.signal.aborted, false);
	user.abort();
	assert.equal(r.guard.signal.aborted, true);
	const rs = results(["aborted"]);
	r.guard.annotate(rs);
	assert.equal(rs[0]?.error, "own aborted");
});

test("a top-level dispatch has no loss to watch and passes the user signal through", async () => {
	const user = new AbortController();
	const access: BudgetAccess = { kind: "top-level", handle: () => Promise.reject(new Error("unused")), port: () => Promise.reject(new Error("unused")) };
	const r = await guardDispatch(access, user.signal);
	assert.ok(r.ok);
	user.abort();
	assert.equal(r.guard.signal.aborted, true);
});
