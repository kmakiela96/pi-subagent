import test from "node:test";
import assert from "node:assert/strict";
import { closest, levenshtein, didYouMean, schemaNodeAt } from "../../extensions/subagent/shared/suggest.ts";

interface ClosestCase {
	readonly word: string;
	readonly candidates: readonly string[];
	readonly expected: string | undefined;
}

function assertClosest(c: ClosestCase): void {
	assert.equal(closest(c.word, c.candidates), c.expected);
}

test("levenshtein basics", () => {
	assert.equal(levenshtein("kitten", "sitting"), 3);
	assert.equal(levenshtein("", "abc"), 3);
});

test("acceptance suggestions", () => {
	const cases = [
		{ word: "blockedPath", candidates: ["blockedPaths"], expected: "blockedPaths" },
		{ word: "timeout", candidates: ["timeouts", "maxTasks"], expected: "timeouts" },
		{ word: "zzz", candidates: ["idleMs", "maxTasks"], expected: undefined },
	] as const satisfies readonly ClosestCase[];
	for (const c of cases) assertClosest(c);
});

test("case-insensitive, never the word itself, ties give nothing", () => {
	const cases = [
		{ word: "BLOCKEDPATHS", candidates: ["blockedPaths"], expected: "blockedPaths" },
		{ word: "abc", candidates: ["abc"], expected: undefined },
		{ word: "abc", candidates: ["abd", "abe"], expected: undefined },
	] as const satisfies readonly ClosestCase[];
	for (const c of cases) assertClosest(c);
});

test("threshold is max(1, floor(len/3))", () => {
	const cases = [
		{ word: "ab", candidates: ["cd"], expected: undefined },
		{ word: "ab", candidates: ["ac"], expected: "ac" },
		{ word: "abcdefghi", candidates: ["abcdefxyz"], expected: "abcdefxyz" },
		{ word: "abcdefghi", candidates: ["abcdwxyz!"], expected: undefined },
	] as const satisfies readonly ClosestCase[];
	for (const c of cases) assertClosest(c);
});

test("didYouMean formats or is empty", () => {
	assert.equal(didYouMean("blockedPath", ["blockedPaths"]), ' (did you mean "blockedPaths"?)');
	assert.equal(didYouMean("zzz", ["blockedPaths"]), "");
});

test("schemaNodeAt resolves ~1 escaped segments, array indexes and patternProperties; unknown paths give undefined", () => {
	const inner = { type: "string" };
	const schema = {
		properties: {
			"a/b": { properties: { c: inner } },
			list: { items: { properties: { x: { type: "number" } } } },
			map: { patternProperties: { "^.*$": { properties: { k: inner } } } },
		},
	} as const;
	assert.equal(schemaNodeAt(schema, "/a~1b/c"), inner);
	assert.deepEqual(schemaNodeAt(schema, "/list/3"), { properties: { x: { type: "number" } } });
	assert.equal(schemaNodeAt(schema, "/list/3/x")?.type, "number");
	assert.equal(schemaNodeAt(schema, "/map/anything/k"), inner);
	assert.equal(schemaNodeAt(schema, "/list/notindex"), undefined);
	assert.equal(schemaNodeAt(schema, "/missing"), undefined);
	assert.equal(schemaNodeAt(schema, ""), schema);
});
