import test from "node:test";
import assert from "node:assert/strict";
import { importSrc } from "../support/src.mjs";

const { checkCrossList } = await importSrc("policy/cross-list.ts");

test("same stem as .config.json and .cli.json: CLI attribution wins and no template clash is reported", () => {
	const r = checkCrossList({
		tools: ["grep"],
		extensions: ["pi-fff"],
		templateTools: ["grep"],
		cliTools: ["grep"],
		knownExtensionTools: { "pi-fff": ["grep"] },
	});
	assert.deepEqual(r.attributions.grep, { kind: "cli" });
	assert.deepEqual(r.errors, []);
});

test("template-only stem still reports the clash with a listed claimant", () => {
	const r = checkCrossList({
		tools: ["grep"],
		extensions: ["pi-fff"],
		templateTools: ["grep"],
		knownExtensionTools: { "pi-fff": ["grep"] },
	});
	assert.deepEqual(r.attributions.grep, { kind: "template" });
	assert.equal(r.errors.length, 1);
});
