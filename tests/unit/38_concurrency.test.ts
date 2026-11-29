import test from "node:test";
import assert from "node:assert/strict";
import { mapWithConcurrency } from "../../extensions/subagent/run/concurrency.ts";

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("concurrency: results keep input order regardless of completion order", async () => {
	const out: string[] = await mapWithConcurrency([30, 5, 15, 0], 2, async (ms, i) => {
		await delay(ms);
		return `r${i}`;
	});
	assert.deepEqual(out, ["r0", "r1", "r2", "r3"]);
});

test("concurrency: one rejecting item is isolated and siblings still report in order", async () => {
	const started: number[] = [];
	const out: string[] = await mapWithConcurrency(
		["a", "b", "c", "d"],
		2,
		async (x, i) => {
			started.push(i);
			await delay(5);
			if (x === "b") throw new Error("boom");
			return x.toUpperCase();
		},
		{ onError: (_x, i, e) => `err${i}:${e instanceof Error ? e.message : String(e)}` },
	);
	assert.deepEqual(out, ["A", "err1:boom", "C", "D"]);
	assert.deepEqual([...started].sort(), [0, 1, 2, 3]);
});
