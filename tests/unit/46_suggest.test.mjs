import test from "node:test";
import assert from "node:assert/strict";
import { importSrc } from "../support/src.mjs";

const { closest, levenshtein, didYouMean, schemaNodeAt } = await importSrc("shared/suggest.ts");

test("levenshtein basics", () => {
	assert.equal(levenshtein("kitten", "sitting"), 3);
	assert.equal(levenshtein("", "abc"), 3);
});

test("acceptance suggestions", () => {
	assert.equal(closest("blockedPath", ["blockedPaths"]), "blockedPaths");
	assert.equal(closest("timeout", ["timeouts", "maxTasks"]), "timeouts");
	assert.equal(closest("zzz", ["idleMs", "maxTasks"]), undefined);
});

test("case-insensitive, never the word itself, ties give nothing", () => {
	assert.equal(closest("BLOCKEDPATHS", ["blockedPaths"]), "blockedPaths");
	assert.equal(closest("abc", ["abc"]), undefined);
	assert.equal(closest("abc", ["abd", "abe"]), undefined);
});

test("threshold is max(1, floor(len/3))", () => {
	assert.equal(closest("ab", ["cd"]), undefined);
	assert.equal(closest("ab", ["ac"]), "ac");
	assert.equal(closest("abcdefghi", ["abcdefxyz"]), "abcdefxyz");
	assert.equal(closest("abcdefghi", ["abcdwxyz!"]), undefined);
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
	};
	assert.equal(schemaNodeAt(schema, "/a~1b/c"), inner);
	assert.deepEqual(schemaNodeAt(schema, "/list/3"), { properties: { x: { type: "number" } } });
	assert.equal(schemaNodeAt(schema, "/list/3/x").type, "number");
	assert.equal(schemaNodeAt(schema, "/map/anything/k"), inner);
	assert.equal(schemaNodeAt(schema, "/list/notindex"), undefined);
	assert.equal(schemaNodeAt(schema, "/missing"), undefined);
	assert.equal(schemaNodeAt(schema, ""), schema);
});
