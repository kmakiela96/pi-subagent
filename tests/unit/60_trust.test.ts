import test from "node:test";
import assert from "node:assert/strict";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { approveFlagPresent, isProjectAffirmativelyTrusted } from "../../extensions/subagent/shared/trust.ts";
import { mkTmpDir, type AbsDir } from "../support/paths.ts";

type StoreState = boolean | null;

function setup(store: StoreState): { agentDir: AbsDir; cwd: AbsDir } {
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
	const argvs: readonly (readonly string[])[] = [[], ["-a"]];
	for (const argv of argvs) {
		for (const ctxTrusted of [false, true]) {
			assert.equal(isProjectAffirmativelyTrusted({ cwd, isProjectTrusted: () => ctxTrusted }, agentDir, argv), true);
		}
	}
});

const STORE_CASES = [
	["null", null],
	["false", false],
] as const satisfies readonly (readonly [string, StoreState])[];

for (const [label, store] of STORE_CASES) {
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
