import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../../extensions/subagent/shared/config.ts";
import { mkTmpDir } from "../support/paths.ts";
import { cleanup } from "../support/helpers.ts";
import type { SubagentJson } from "../support/config.ts";
import { invalidJson, isRawJson, type RawJson } from "../support/agents.ts";
import type { LoadedConfig, Timeouts } from "../support/types.ts";

const TIMEOUT_KEYS = ["idleMs", "toolIdleMs", "toolAbsoluteMs", "batchAbsoluteMs"] as const satisfies readonly (keyof Timeouts)[];

function load(input: SubagentJson | RawJson): LoadedConfig {
	const root = mkTmpDir("cfgbounds-");
	try {
		const value: unknown = isRawJson(input) ? input.value : input;
		fs.mkdirSync(path.join(root, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(root, "extensions", "subagent.json"), JSON.stringify(value));
		return loadConfig(root);
	} finally {
		cleanup(root);
	}
}

for (const key of TIMEOUT_KEYS) {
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

function loadError(input: SubagentJson | RawJson): string {
	try {
		load(input);
	} catch (e) {
		assert.ok(e instanceof Error, "expected an Error");
		return e.message;
	}
	assert.fail("expected a ConfigError");
}

test("root timeout is named and suggests timeouts", () => {
	const m = loadError(invalidJson({ timeout: {} }));
	assert.match(m, /subagent\.json/);
	assert.match(m, /unrecognized key "timeout" \(did you mean "timeouts"\?\)/);
});

test("top-level toolIdleMs suggests timeouts.toolIdleMs, also under an agent", () => {
	assert.match(loadError(invalidJson({ toolIdleMs: 5 })), /unrecognized key "toolIdleMs" \(did you mean "timeouts\.toolIdleMs"\?\)/);
	assert.match(loadError(invalidJson({ agents: { x: { toolIdleMs: 5 } } })), /did you mean "agents\.x\.timeouts\.toolIdleMs"\?/);
});

test("agents.x.timeouts.idelMs suggests idleMs", () => {
	const m = loadError(invalidJson({ agents: { x: { timeouts: { idelMs: 5 } } } }));
	assert.match(m, /unrecognized key "idelMs" \(did you mean "idleMs"\?\)/);
});

test("agents.x typo suggests; record maps accept any key and never suggest", () => {
	assert.match(loadError(invalidJson({ agents: { x: { maxTask: 1 } } })), /did you mean "maxTasks"/);
	const cfg = load({ knownExtensionTools: { anythingGoes: ["t"] }, agents: { whatever: {} } });
	assert.deepEqual(cfg.base.knownExtensionTools, { anythingGoes: ["t"] });
	assert.doesNotMatch(loadError(invalidJson({ zzzzzzzz: 1 })), /did you mean/);
});

test("confirmProjectAgents defaults to true, can be set false, and rejects non-booleans", () => {
	assert.equal(load({}).base.confirmProjectAgents, true);
	assert.equal(load({ confirmProjectAgents: false }).base.confirmProjectAgents, false);
	assert.throws(() => load(invalidJson({ confirmProjectAgents: "no" })), /confirmProjectAgents/);
});
