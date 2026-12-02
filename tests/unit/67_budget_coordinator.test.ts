import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { BudgetClient } from "../../extensions/subagent/process/budget-client.ts";
import type { BudgetCoordinator } from "../../extensions/subagent/process/budget-coordinator.ts";
import { BudgetAbortedError, BudgetClosedError, BudgetLostError, type BudgetPort, type Lease } from "../../extensions/subagent/process/budget-port.ts";
import { MAX_BUDGET_LINE } from "../../extensions/subagent/process/budget-protocol.ts";
import { fromChild, moduleUrl, rawClient, refusal, startCoordinator, until } from "../support/budget-fixture.ts";

test("slots are granted first come first served, in-process and remote alike, and an explicit release hands the slot on", async () => {
	const c = await startCoordinator(1);
	const remote = await BudgetClient.connect(c.handle);
	const first = await c.acquire("dispatcher");
	const order: string[] = [];
	const second = remote.acquire("leaf").then((l) => (order.push("remote-1"), l));
	await until(() => c.waiting === 1, "first waiter");
	const third = c.acquire("dispatcher").then((l) => (order.push("local"), l));
	await until(() => c.waiting === 2, "second waiter");
	const fourth = remote.acquire("leaf").then((l) => (order.push("remote-2"), l));
	await until(() => c.waiting === 3, "three waiters");
	assert.equal(c.held, 1);

	first.release();
	first.release();
	(await second).release();
	(await third).release();
	(await fourth).release();
	assert.deepEqual(order, ["remote-1", "local", "remote-2"]);
	await until(() => c.held === 0 && c.waiting === 0, "all released");
	remote.close();
});

test("a burst never exceeds capacity and every request is eventually served", async () => {
	const c = await startCoordinator(3);
	const clients = await Promise.all(Array.from({ length: 20 }, () => BudgetClient.connect(c.handle)));
	let live = 0;
	let peak = 0;
	let done = 0;
	await Promise.all(
		clients.map(async (cl, i) => {
			const lease = i % 2 ? await cl.acquire("leaf") : await c.acquire("dispatcher");
			live++;
			peak = Math.max(peak, live, c.held);
			await new Promise((r) => setTimeout(r, 5));
			live--;
			lease.release();
			done++;
		}),
	);
	assert.equal(done, 20);
	assert.ok(peak <= 3, `peak ${peak}`);
	await until(() => c.held === 0, "all released");
	for (const cl of clients) cl.close();
});

test("a holder that is killed with SIGKILL frees its slot for the next waiter", async () => {
	const c = await startCoordinator(1);
	const script = `import { BudgetClient } from ${JSON.stringify(moduleUrl("process/budget-client.ts"))};
const c = await BudgetClient.connect(JSON.parse(process.argv[1]));
await c.acquire("dispatcher");
console.log("held");
setInterval(() => {}, 1000);`;
	const holder = await fromChild(script, JSON.stringify(c.handle));
	await until(() => c.held === 1, "child to hold the slot");
	const waiter = c.acquire("leaf");
	await until(() => c.waiting === 1, "waiter");
	process.kill(holder.pid, "SIGKILL");
	await holder.exited;
	(await waiter).release();
	await until(() => c.held === 0 && c.connections === 0, "slot and connection freed");
});

test("a connection destroyed abruptly releases everything it held or queued, leaving other clients untouched", async () => {
	const c = await startCoordinator(2);
	const doomed = await rawClient(c.handle);
	const steady = await BudgetClient.connect(c.handle);
	doomed.send({ op: "acquire", id: 1, kind: "leaf", token: c.handle.token });
	const keep = await steady.acquire("leaf");
	await until(() => c.held === 2, "full");
	doomed.send({ op: "acquire", id: 2, kind: "leaf", token: c.handle.token });
	await until(() => c.waiting === 1, "doomed request queued");
	doomed.destroy();
	await until(() => c.held === 1 && c.waiting === 0, "doomed slots released");
	assert.equal(steady.isLost, false);
	keep.release();
	await until(() => c.held === 0, "steady slot released");
	steady.close();
});

test("tearing the coordinator down rejects pending acquires and signals every live lease and client", async () => {
	const c = await startCoordinator(1);
	const remote = await BudgetClient.connect(c.handle);
	const remoteLease: Lease = await remote.acquire("dispatcher");
	const pendingRemote = remote.acquire("leaf");
	const pendingLocal = c.acquire("leaf");
	await until(() => c.waiting === 2, "two waiters");
	const localAfter = c.acquire("leaf");
	localAfter.catch(() => undefined);
	c.close();
	await assert.rejects(pendingLocal, BudgetLostError);
	await assert.rejects(localAfter, BudgetLostError);
	await assert.rejects(pendingRemote, BudgetLostError);
	assert.ok((await remoteLease.lost) instanceof BudgetLostError);
	assert.ok((await remote.lost) instanceof BudgetLostError);
	assert.ok((await c.lost) instanceof BudgetLostError);
	await assert.rejects(remote.acquire("leaf"), BudgetLostError);
	await assert.rejects(c.acquire("leaf"), BudgetLostError);
	assert.equal(fs.existsSync(c.handle.socketPath), false);
});

test("a closed client rejects with the closed kind and a pending acquire is failed with it", async () => {
	const c = await startCoordinator(1);
	const held = await c.acquire("leaf");
	const remote = await BudgetClient.connect(c.handle);
	const pending = remote.acquire("leaf");
	await until(() => c.waiting === 1, "waiter");
	remote.close();
	await assert.rejects(pending, (e: unknown) => e instanceof BudgetClosedError && e.kind === "closed");
	await assert.rejects(remote.acquire("leaf"), BudgetClosedError);
	await until(() => c.waiting === 0 && c.connections === 0, "client gone");
	held.release();
	await until(() => c.held === 0, "released");
});

async function ports(): Promise<Array<{ name: string; c: BudgetCoordinator; port: BudgetPort }>> {
	const local = await startCoordinator(1);
	const remote = await startCoordinator(1);
	const client = await BudgetClient.connect(remote.handle);
	test.after(() => client.close());
	return [
		{ name: "in-process", c: local, port: local },
		{ name: "remote", c: remote, port: client },
	];
}

async function idle(c: BudgetCoordinator): Promise<void> {
	await until(() => c.held === 0 && c.waiting === 0, "held and waiting back to 0");
}

for (const kind of ["in-process", "remote"] as const) {
	const pick = async () => {
		const found = (await ports()).find((p) => p.name === kind);
		assert.ok(found);
		return found;
	};

	test(`${kind}: an already-aborted signal is rejected without queueing anything`, async () => {
		const { c, port } = await pick();
		await assert.rejects(port.acquire("leaf", AbortSignal.abort()), (e: unknown) => e instanceof BudgetAbortedError && e.kind === "aborted");
		await idle(c);
		(await port.acquire("leaf")).release();
		await idle(c);
	});

	test(`${kind}: aborting while queued removes the waiter and the next waiter is served`, async () => {
		const { c, port } = await pick();
		const first = await port.acquire("leaf");
		const ac = new AbortController();
		const queued = port.acquire("leaf", ac.signal);
		await until(() => c.waiting === 1, "queued");
		const next = port.acquire("leaf");
		await until(() => c.waiting === 2, "next queued");
		ac.abort();
		await assert.rejects(queued, BudgetAbortedError);
		await until(() => c.waiting === 1, "aborted waiter removed");
		first.release();
		(await next).release();
		await idle(c);
	});

	test(`${kind}: aborting after the grant leaves the lease valid until it is released`, async () => {
		const { c, port } = await pick();
		const ac = new AbortController();
		const lease = await port.acquire("leaf", ac.signal);
		ac.abort();
		assert.equal(c.held, 1);
		const waiter = port.acquire("leaf");
		await until(() => c.waiting === 1, "waiter");
		lease.release();
		(await waiter).release();
		await idle(c);
	});

	test(`${kind}: an abort racing the grant ends with either a lease or an abort and no leaked slot`, async () => {
		const { c, port } = await pick();
		const first = await port.acquire("leaf");
		const ac = new AbortController();
		const racing = port.acquire("leaf", ac.signal).then(
			(l) => l,
			(e: unknown) => e,
		);
		await until(() => c.waiting === 1, "queued");
		const follower = port.acquire("leaf");
		await until(() => c.waiting === 2, "follower queued");
		first.release();
		ac.abort();
		const outcome = await racing;
		if (outcome instanceof Error) assert.ok(outcome instanceof BudgetAbortedError);
		else (outcome as Lease).release();
		(await follower).release();
		await idle(c);
	});
}

test("the coordinator refuses each malformed or unauthorised request with its specific reason and leaves other clients untouched", async () => {
	const c = await startCoordinator(2);
	const good = await BudgetClient.connect(c.handle);
	const held = await good.acquire("dispatcher");
	const tok = c.handle.token;
	const acq = (over: object) => `${JSON.stringify({ op: "acquire", id: 1, kind: "leaf", token: tok, ...over })}\n`;
	const rows: Array<[string, string, string]> = [
		["wrong token", acq({ token: "0".repeat(tok.length) }), "unauthorized"],
		["missing token", `{"op":"acquire","id":1,"kind":"leaf"}\n`, "unauthorized"],
		["not json", "\u0000\u0001 not json\n", "malformed message"],
		["terminated line over the limit", `{"op":"acquire","pad":"${"a".repeat(MAX_BUDGET_LINE)}"}\n`, "message too large"],
		["unterminated data over the limit", "b".repeat(MAX_BUDGET_LINE * 4), "message too large"],
		["multi-byte line within the character limit but over the byte limit", `{"pad":"${"é".repeat(MAX_BUDGET_LINE / 2)}"}\n`, "message too large"],
		["unknown kind", acq({ kind: "admin" }), "unknown kind"],
		["unknown op", `{"op":"steal","token":"${tok}"}\n`, "unknown operation"],
		["negative id", acq({ id: -5 }), "bad id"],
		["fractional id", acq({ id: 1.5 }), "bad id"],
		["out-of-range id", acq({ id: 2 ** 31 }), "bad id"],
		["string id", acq({ id: "1" }), "bad id"],
		["duplicate id on one connection", acq({}) + acq({}), "bad id"],
		["release before any acquire", `{"op":"release","id":1}\n`, "unauthorized"],
	];
	for (const [name, data, reason] of rows) {
		assert.equal(await refusal(c.handle, data), reason, name);
		await until(() => c.connections === 1 && c.held === 1 && c.waiting === 0, `${name}: refused connection dropped, held unchanged`);
	}
	(await c.acquire("leaf")).release();
	held.release();
	good.close();
});

test("a connection that exceeds maxOutstanding is refused and everything it queued is released", async () => {
	const c = await startCoordinator(1, { maxOutstanding: 2 });
	const raw = await rawClient(c.handle);
	for (const id of [1, 2, 3]) raw.send({ op: "acquire", id, kind: "leaf", token: c.handle.token });
	await raw.closed;
	assert.deepEqual(raw.lines.filter((l) => l.includes("error")), [`{"op":"error","reason":"too many outstanding requests"}`]);
	await until(() => c.held === 0 && c.waiting === 0 && c.connections === 0, "released");
});

test("a release of an unknown id, or of an id owned by another connection, is ignored and releases nothing", async () => {
	const c = await startCoordinator(2);
	const owner = await rawClient(c.handle);
	const other = await rawClient(c.handle);
	owner.send({ op: "acquire", id: 1, kind: "leaf", token: c.handle.token });
	other.send({ op: "acquire", id: 2, kind: "leaf", token: c.handle.token });
	await until(() => c.held === 2, "both held");
	other.send({ op: "release", id: 1 });
	other.send({ op: "release", id: 99 });
	other.send({ op: "release", id: 2 });
	await until(() => c.held === 1, "only the connection's own id was released");
	assert.equal(c.connections, 2);
	assert.ok(!other.isClosed() && !owner.isClosed());
	assert.ok(other.lines.every((l) => !l.includes('"error"')));
	owner.send({ op: "release", id: 1 });
	await until(() => c.held === 0, "owner released");
});

test("connections over the cap are closed at once without disturbing the authenticated ones", async () => {
	const c = await startCoordinator(2, { maxConnections: 2 });
	const a = await rawClient(c.handle);
	const b = await rawClient(c.handle);
	a.send({ op: "acquire", id: 1, kind: "leaf", token: c.handle.token });
	b.send({ op: "acquire", id: 1, kind: "leaf", token: c.handle.token });
	await until(() => c.held === 2 && c.connections === 2, "two authenticated connections");
	const third = await rawClient(c.handle).catch(() => null);
	if (third) {
		await third.closed;
		assert.deepEqual(third.lines, []);
	}
	assert.equal(c.connections, 2);
	assert.equal(c.held, 2);
	assert.ok(!a.isClosed() && !b.isClosed());
});

test("a connection that never authenticates is dropped after the handshake window while an authenticated one stays", async () => {
	const c = await startCoordinator(1, { handshakeMs: 50 });
	const authed = await rawClient(c.handle);
	authed.send({ op: "acquire", id: 1, kind: "leaf", token: c.handle.token });
	await until(() => c.held === 1, "authenticated and granted");
	const silent = await rawClient(c.handle);
	await silent.closed;
	assert.equal(c.connections, 1);
	assert.equal(c.held, 1);
	assert.ok(!authed.isClosed());
});
