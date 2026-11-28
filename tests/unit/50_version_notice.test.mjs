import test from "node:test";
import assert from "node:assert/strict";
import { importSrc } from "../support/src.mjs";

const { versionNotice } = await importSrc("index.ts");

test("mismatch gives a notice naming both versions", () => {
	const n = versionNotice("9.9.9", "1.4.0");
	assert.match(n, /running pi 9\.9\.9/);
	assert.match(n, /verified against 1\.4\.0/);
});

test("match gives none", () => {
	assert.equal(versionNotice("1.4.0", "1.4.0"), null);
});
