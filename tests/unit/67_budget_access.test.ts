import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { BudgetClient } from "../../extensions/subagent/process/budget-client.ts";
import { BudgetLostError } from "../../extensions/subagent/process/budget-port.ts";
import { childBudgetHandle, createClientCache, errorCode, nestedBudget, NO_BUDGET } from "../../extensions/subagent/run/budget-access.ts";
import type { BudgetHandle } from "../../extensions/subagent/shared/nesting.ts";
import { startCoordinator, tmpDir, until } from "../support/budget-fixture.ts";

test("the client cache hands out one client per socket path", async () => {
	const c = await startCoordinator(1);
	const cache = createClientCache();
	const access = nestedBudget(c.handle, cache);
	assert.ok(access.kind === "nested");
	const first = await access.port();
	assert.equal(await access.port(), first);
	assert.equal(await cache.client(c.handle), first);
	(first as BudgetClient).close();
});

test("a failed connect is evicted so the next request connects again", async () => {
	const c = await startCoordinator(1);
	let calls = 0;
	const cache = createClientCache((h) => {
		calls++;
		return calls === 1 ? Promise.reject(new BudgetLostError("budget coordinator is unreachable")) : BudgetClient.connect(h);
	});
	await assert.rejects(cache.client(c.handle), BudgetLostError);
	const client = await cache.client(c.handle);
	assert.equal(calls, 2);
	assert.equal(await cache.client(c.handle), client);
	assert.equal(calls, 2);
	client.close();
});

test("a lost client is evicted; a later request fails clearly while the coordinator is gone and reconnects once it is back", async () => {
	const socketPath = path.join(tmpDir(), "b.sock");
	const first = await startCoordinator(1, { socketPath });
	const handle: BudgetHandle = first.handle;
	const cache = createClientCache();
	const client = await cache.client(handle);
	first.close();
	await client.lost;
	await assert.rejects(cache.client(handle), BudgetLostError);
	const second = await startCoordinator(1, { socketPath, token: handle.token });
	const again = await cache.client(handle);
	assert.notEqual(again, client);
	const lease = await again.acquire("leaf");
	assert.equal(second.held, 1);
	lease.release();
	await until(() => second.held === 0, "released");
	again.close();
});

test("a child handle is resolved from the access, refused for none, and a failure carries only a sanitised code", async () => {
	const handle: BudgetHandle = { socketPath: "/tmp/x/b.sock", token: "ab".repeat(24) };
	const ok = await childBudgetHandle(nestedBudget(handle, createClientCache()), "a");
	assert.deepEqual(ok, { ok: true, handle });
	for (const access of [NO_BUDGET, undefined]) {
		const r = await childBudgetHandle(access, "a");
		assert.ok(!r.ok);
		assert.match(r.error, /no shared budget coordinator/);
	}
	const failing = { kind: "top-level", handle: () => Promise.reject(Object.assign(new Error(`secret ${handle.token} ${handle.socketPath}`), { code: "EACCES" })), port: () => Promise.reject(new Error("x")) } as const;
	const r = await childBudgetHandle(failing, "a");
	assert.ok(!r.ok);
	assert.match(r.error, /could not be started \(EACCES\)/);
	assert.ok(!r.error.includes(handle.token) && !r.error.includes(handle.socketPath));
	assert.equal(errorCode(new Error("m")), "Error");
	assert.equal(errorCode("not an error"), "unknown");
	assert.equal(errorCode(Object.assign(new Error("m"), { code: "bad code!" })), "unknown");
});
