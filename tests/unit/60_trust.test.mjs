import test from "node:test";
import assert from "node:assert/strict";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { mkTmpDir } from "../support/unit-harness.mjs";
import { importSrc } from "../support/src.mjs";

const { approveFlagPresent, isProjectAffirmativelyTrusted } = await importSrc("shared/trust.ts");

function setup(store) {
	const agentDir = mkTmpDir("trust-agent-");
	const cwd = mkTmpDir("trust-proj-");
	if (store !== null) new ProjectTrustStore(agentDir).set(cwd, store);
	return { agentDir, cwd };
}

test("approveFlagPresent recognises -a and --approve only", () => {
	assert.equal(approveFlagPresent(["node", "pi", "-a"]), true);
	assert.equal(approveFlagPresent(["node", "pi", "--approve"]), true);
	assert.equal(approveFlagPresent(["node", "pi", "--approved", "-ab"]), false);
	assert.equal(approveFlagPresent([]), false);
});

test("store true is trusted with or without -a and regardless of ctx", () => {
	const { agentDir, cwd } = setup(true);
	for (const argv of [[], ["-a"]]) {
		for (const ctxTrusted of [false, true]) {
			assert.equal(isProjectAffirmativelyTrusted({ cwd, isProjectTrusted: () => ctxTrusted }, agentDir, argv), true);
		}
	}
});

for (const [label, store] of [["null", null], ["false", false]]) {
	test(`store ${label}: without -a it is never trusted, even if ctx says trusted`, () => {
		const { agentDir, cwd } = setup(store);
		assert.equal(isProjectAffirmativelyTrusted({ cwd, isProjectTrusted: () => true }, agentDir, []), false);
		assert.equal(isProjectAffirmativelyTrusted({ cwd, isProjectTrusted: () => false }, agentDir, []), false);
	});

	test(`store ${label}: with -a it is trusted only when ctx.isProjectTrusted() is true`, () => {
		const { agentDir, cwd } = setup(store);
		assert.equal(isProjectAffirmativelyTrusted({ cwd, isProjectTrusted: () => true }, agentDir, ["-a"]), true);
		assert.equal(isProjectAffirmativelyTrusted({ cwd, isProjectTrusted: () => false }, agentDir, ["-a"]), false);
	});
}
