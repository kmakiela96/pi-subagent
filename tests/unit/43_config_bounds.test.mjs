import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, cleanup } from "../support/helpers.mjs";
import { importSrc, CONFIG } from "../support/src.mjs";

const { loadConfig } = await importSrc(CONFIG);

function load(obj) {
	const root = mkTmpDir("cfgbounds-");
	try {
		fs.mkdirSync(path.join(root, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(root, "extensions", "subagent.json"), JSON.stringify(obj));
		return loadConfig(root);
	} finally {
		cleanup(root);
	}
}

for (const key of ["idleMs", "toolIdleMs", "toolAbsoluteMs", "batchAbsoluteMs"]) {
	test(`timeouts.${key} rejects 2147483648`, () => {
		assert.throws(() => load({ timeouts: { [key]: 2147483648 } }));
	});
	test(`agent override timeouts.${key} rejects 2147483648`, () => {
		assert.throws(() => load({ agents: { a: { timeouts: { [key]: 2147483648 } } } }));
	});
	test(`timeouts.${key} accepts 2147483647`, () => {
		const cfg = load({ timeouts: { [key]: 2147483647 } });
		assert.ok(JSON.stringify(cfg).includes("2147483647"));
	});
}

function loadError(obj) {
	try {
		load(obj);
	} catch (e) {
		return e.message;
	}
	assert.fail("expected a ConfigError");
}

test("root timeout is named and suggests timeouts", () => {
	const m = loadError({ timeout: {} });
	assert.match(m, /subagent\.json/);
	assert.match(m, /unrecognized key "timeout" \(did you mean "timeouts"\?\)/);
});

test("top-level toolIdleMs suggests timeouts.toolIdleMs, also under an agent", () => {
	assert.match(loadError({ toolIdleMs: 5 }), /unrecognized key "toolIdleMs" \(did you mean "timeouts\.toolIdleMs"\?\)/);
	assert.match(loadError({ agents: { x: { toolIdleMs: 5 } } }), /did you mean "agents\.x\.timeouts\.toolIdleMs"\?/);
});

test("agents.x.timeouts.idelMs suggests idleMs", () => {
	const m = loadError({ agents: { x: { timeouts: { idelMs: 5 } } } });
	assert.match(m, /unrecognized key "idelMs" \(did you mean "idleMs"\?\)/);
});

test("agents.x typo suggests; record maps accept any key and never suggest", () => {
	assert.match(loadError({ agents: { x: { maxTask: 1 } } }), /did you mean "maxTasks"/);
	const cfg = load({ knownExtensionTools: { anythingGoes: ["t"] }, agents: { whatever: {} } });
	assert.deepEqual(cfg.base.knownExtensionTools, { anythingGoes: ["t"] });
	assert.doesNotMatch(loadError({ zzzzzzzz: 1 }), /did you mean/);
});

test("confirmProjectAgents defaults to true, can be set false, and rejects non-booleans", () => {
	assert.equal(load({}).base.confirmProjectAgents, true);
	assert.equal(load({ confirmProjectAgents: false }).base.confirmProjectAgents, false);
	assert.throws(() => load({ confirmProjectAgents: "no" }), /confirmProjectAgents/);
});
