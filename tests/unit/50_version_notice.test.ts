import test from "node:test";
import assert from "node:assert/strict";
import { importSrc, SRC_FILES } from "../support/src.ts";

const { versionNotice } = await importSrc<typeof import("../../extensions/subagent/index.ts")>(SRC_FILES.EXTENSION_ENTRY);

test("mismatch gives a notice naming both versions", () => {
	const n = versionNotice("9.9.9", "1.4.0");
	assert.ok(n !== null, "expected a notice");
	assert.match(n, /running pi 9\.9\.9/);
	assert.match(n, /verified against 1\.4\.0/);
});

test("match gives none", () => {
	assert.equal(versionNotice("1.4.0", "1.4.0"), null);
});
