import test from "node:test";
import assert from "node:assert/strict";
import { type SlotKind, SlotPool, slotKindFor, type Ticket } from "../../extensions/subagent/process/budget-pool.ts";

interface Req {
	readonly name: string;
	readonly kind: SlotKind;
	granted: boolean;
	ticket: Ticket | null;
}

function harness(capacity: number, reserve: number) {
	const pool = new SlotPool({ capacity, leafReserve: reserve });
	const grants: string[] = [];
	const reqs = new Map<string, Req>();
	return {
		pool,
		grants,
		ask(name: string, kind: SlotKind): Req {
			const req: Req = { name, kind, granted: false, ticket: null };
			reqs.set(name, req);
			req.ticket = pool.request(kind, () => {
				req.granted = true;
				grants.push(name);
			});
			return req;
		},
		release(name: string): void {
			reqs.get(name)?.ticket?.release();
		},
	};
}

test("pool constructor rows: capacity must be an integer of at least 1, the reserve an integer in [0, capacity)", () => {
	const rows: [number, number, RegExp | null][] = [
		[2, 2, /smaller than the budget capacity/],
		[2, 3, /smaller than the budget capacity/],
		[2, -1, /leaf reserve must be an integer/],
		[3, 0.5, /leaf reserve must be an integer/],
		[3, NaN, /leaf reserve must be an integer/],
		[0, 0, /budget capacity must be an integer of at least 1/],
		[NaN, 0, /budget capacity must be an integer of at least 1/],
		[1.5, 0, /budget capacity must be an integer of at least 1/],
		[1, 0, null],
		[8, 7, null],
	];
	for (const [capacity, leafReserve, message] of rows) {
		const build = () => new SlotPool({ capacity, leafReserve });
		if (message) assert.throws(build, message, `${capacity}/${leafReserve}`);
		else assert.doesNotThrow(build, `${capacity}/${leafReserve}`);
	}
});

test("slotKindFor maps depth 0 to a leaf slot and a deeper child to a dispatcher slot", () => {
	assert.equal(slotKindFor(0), "leaf");
	assert.equal(slotKindFor(1), "dispatcher");
});

test("capacity 3 / reserve 1: dispatchers stop at 2, a leaf takes the reserved slot and overtakes a blocked dispatcher, which waits until held drops below 2", () => {
	const h = harness(3, 1);
	h.ask("d1", "dispatcher");
	h.ask("d2", "dispatcher");
	const d3 = h.ask("d3", "dispatcher");
	assert.deepEqual(h.grants, ["d1", "d2"]);
	assert.equal(d3.granted, false);
	h.ask("l1", "leaf");
	const l2 = h.ask("l2", "leaf");
	assert.deepEqual(h.grants, ["d1", "d2", "l1"]);
	assert.equal(l2.granted, false);
	assert.equal(h.pool.heldCount, 3);
	h.release("d1");
	assert.equal(h.pool.heldCount, 3);
	assert.deepEqual(h.grants, ["d1", "d2", "l1", "l2"]);
	h.release("l1");
	h.release("l2");
	assert.equal(h.pool.heldCount, 2);
	assert.deepEqual(h.grants, ["d1", "d2", "l1", "l2", "d3"]);
});

test("an eligible leaf passes a dispatcher that is not yet eligible, and dispatchers are then served in arrival order", () => {
	const h = harness(2, 1);
	h.ask("l0", "leaf");
	h.ask("la", "leaf");
	h.ask("da", "dispatcher");
	h.ask("lb", "leaf");
	h.ask("db", "dispatcher");
	h.release("l0");
	assert.deepEqual(h.grants, ["l0", "la", "lb"]);
	h.release("la");
	assert.deepEqual(h.grants, ["l0", "la", "lb"]);
	h.release("lb");
	assert.deepEqual(h.grants, ["l0", "la", "lb", "da"]);
	h.release("da");
	assert.deepEqual(h.grants, ["l0", "la", "lb", "da", "db"]);
});

test("leaves are served first come first served among themselves", () => {
	const h = harness(1, 0);
	h.ask("a", "leaf");
	h.ask("b", "leaf");
	h.ask("c", "leaf");
	h.ask("d", "leaf");
	for (const n of ["a", "b", "c", "d"]) h.release(n);
	assert.deepEqual(h.grants, ["a", "b", "c", "d"]);
	assert.equal(h.pool.heldCount, 0);
});

test("releasing a queued request frees nothing; releasing twice frees once", () => {
	const h = harness(1, 0);
	h.ask("a", "leaf");
	h.ask("b", "leaf");
	h.ask("c", "leaf");
	h.release("b");
	assert.equal(h.pool.heldCount, 1);
	assert.equal(h.pool.waitingCount, 1);
	h.release("a");
	h.release("a");
	assert.deepEqual(h.grants, ["a", "c"]);
	assert.equal(h.pool.heldCount, 1);
});

test("a burst never exceeds capacity, a dispatcher never occupies the reserve, and a final drain leaves nothing held or waiting", () => {
	const capacity = 5;
	const reserve = 2;
	const pool = new SlotPool({ capacity, leafReserve: reserve });
	let seed = 12345;
	const rnd = (n: number): number => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return seed % n;
	};
	interface Entry {
		readonly kind: SlotKind;
		ticket: Ticket;
		granted: boolean;
	}
	const all: Entry[] = [];
	const granted = (): Entry[] => all.filter((e) => e.granted);
	const waiting = (): Entry[] => all.filter((e) => !e.granted);
	const drop = (e: Entry): void => {
		all.splice(all.indexOf(e), 1);
		e.ticket.release();
	};
	const grantedDispatchers = (): number => granted().filter((e) => e.kind === "dispatcher").length;
	let grantedCount = 0;
	let cancelled = 0;
	for (let i = 0; i < 400; i++) {
		const roll = rnd(6);
		if (roll < 3 || all.length === 0) {
			const kind: SlotKind = rnd(2) === 0 ? "dispatcher" : "leaf";
			const entry: Entry = { kind, ticket: { release: () => undefined }, granted: false };
			all.push(entry);
			entry.ticket = pool.request(kind, (t) => {
				grantedCount++;
				entry.granted = true;
				entry.ticket = t;
			});
		} else if (roll === 3 && waiting().length > 0) {
			const w = waiting();
			drop(w[rnd(w.length)]);
			cancelled++;
		} else if (granted().length > 0) {
			const g = granted();
			drop(g[rnd(g.length)]);
		}
		assert.ok(pool.heldCount <= capacity);
		assert.ok(grantedDispatchers() <= capacity - reserve);
		assert.equal(pool.heldCount, granted().length);
		assert.equal(pool.waitingCount, waiting().length);
	}
	assert.ok(grantedCount > 50);
	assert.ok(cancelled > 0);
	for (const e of waiting()) drop(e);
	for (const e of granted()) drop(e);
	assert.equal(pool.heldCount, 0);
	assert.equal(pool.waitingCount, 0);
});
