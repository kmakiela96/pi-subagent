import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { BudgetClient } from "../../extensions/subagent/process/budget-client.ts";
import { BudgetCoordinator } from "../../extensions/subagent/process/budget-coordinator.ts";
import { createBudgetOwner } from "../../extensions/subagent/process/budget-owner.ts";
import { BudgetLostError } from "../../extensions/subagent/process/budget-port.ts";
import type { BudgetHandle } from "../../extensions/subagent/shared/nesting.ts";
import { fromChild, moduleUrl, tmpDir, until } from "../support/budget-fixture.ts";

const sizing = (capacity: number) => ({ capacity, leafReserve: 0 });

test("concurrent callers share one start; the directory is private and short; shutdown closes, removes and allows a fresh generation", async () => {
	const owner = createBudgetOwner();
	assert.equal(owner.isStarted, false);
	const a = owner.get(sizing(2));
	const b = owner.get(sizing(2));
	assert.equal(a, b);
	const c = await a;
	assert.equal(owner.isStarted, true);
	assert.equal(await owner.get(sizing(2)), c);
	const dir = path.dirname(c.handle.socketPath);
	assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
	assert.ok(c.handle.socketPath.length < 104);
	const client = await BudgetClient.connect(c.handle);
	(await client.acquire("leaf")).release();

	await owner.shutdown();
	assert.ok(c.isClosed);
	assert.equal(owner.isStarted, false);
	assert.equal(fs.existsSync(dir), false);
	assert.ok((await client.lost) instanceof BudgetLostError);

	const again = await owner.get(sizing(2));
	assert.notEqual(again, c);
	assert.ok(fs.existsSync(path.dirname(again.handle.socketPath)));
	await owner.shutdown();
	assert.equal(fs.existsSync(path.dirname(again.handle.socketPath)), false);
});

test("a failed start rejects every caller and leaves no owner and no directory; the next call starts afresh", async () => {
	const root = tmpDir("sbo-");
	let attempts = 0;
	const owner = createBudgetOwner({
		root: () => root,
		start: (opts) => (++attempts === 1 ? Promise.reject(new Error("listen failed")) : BudgetCoordinator.start(opts)),
	});
	const first = owner.get(sizing(1));
	const second = owner.get(sizing(1));
	assert.equal(first, second);
	await assert.rejects(first, /listen failed/);
	assert.equal(owner.isStarted, false);
	assert.deepEqual(fs.readdirSync(root), []);
	await owner.get(sizing(1));
	assert.equal(attempts, 2);
	assert.equal(fs.readdirSync(root).length, 1);
	await owner.shutdown();
	assert.deepEqual(fs.readdirSync(root), []);
});

test("a directory that cannot be created is reported as a rejection and leaves no owner", async () => {
	const owner = createBudgetOwner({ root: () => path.join(tmpDir("sbo-"), "missing") });
	await assert.rejects(owner.get(sizing(1)));
	assert.equal(owner.isStarted, false);
});

test("shutting down while the start is still pending cancels it and removes the directory", async () => {
	const root = tmpDir("sbo-");
	const owner = createBudgetOwner({ root: () => root });
	const pending = owner.get(sizing(1));
	await owner.shutdown();
	await assert.rejects(pending);
	assert.equal(owner.isStarted, false);
	assert.deepEqual(fs.readdirSync(root), []);
});

test("a top-level session that is killed by a signal removes its socket directory and closes the coordinator", async () => {
	const script = `import { defaultBudgetOwner } from ${JSON.stringify(moduleUrl("process/budget-owner.ts"))};
const c = await defaultBudgetOwner.get({ capacity: 1, leafReserve: 0 });
console.log(JSON.stringify(c.handle));
setInterval(() => {}, 1000);`;
	const proc = await fromChild(script, "");
	const handle: BudgetHandle = JSON.parse(proc.firstLine);
	const dir = path.dirname(handle.socketPath);
	assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
	process.kill(proc.pid, "SIGTERM");
	await proc.exited;
	assert.equal(fs.existsSync(dir), false);
});

test("sizing is fixed at the first start: a later get with different sizing returns the same coordinator and keeps the original capacity", async () => {
	const owner = createBudgetOwner();
	const first = await owner.get({ capacity: 2, leafReserve: 1 });
	const later = await owner.get({ capacity: 6, leafReserve: 0 });
	assert.equal(later, first);
	const client = await BudgetClient.connect(first.handle);
	const l1 = await client.acquire("leaf");
	const l2 = await client.acquire("leaf");
	let third = false;
	const pending = client.acquire("leaf").then(() => (third = true));
	await until(() => first.waiting === 1, "the third leaf to queue");
	assert.equal(third, false);
	assert.equal(first.held, 2);
	l1.release();
	l2.release();
	client.close();
	await assert.rejects(pending);
	await owner.shutdown();
});
