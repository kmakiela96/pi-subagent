import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { FIXTURES } from "../support/paths.mjs";

test("extension loads and refuses dispatch with a clear message when getAgentDir throws", () => {
	const out = execFileSync(process.execPath, [path.join(FIXTURES, "agent_dir_throws_probe.mjs")], { encoding: "utf8", timeout: 30_000 });
	const { text, isError } = JSON.parse(out.trim().split("\n").pop());
	assert.equal(isError, true);
	assert.match(text, /configuration is invalid, refusing to dispatch/);
	assert.match(text, /agent directory could not be resolved/);
	assert.match(text, /agent dir unavailable \(probe\)/);
});

test("session_start reports agent discovery failure instead of throwing when getAgentDir throws", () => {
	const out = execFileSync(process.execPath, [path.join(FIXTURES, "agent_dir_throws_probe.mjs"), "session_start"], { encoding: "utf8", timeout: 30_000 });
	const { threw, notices } = JSON.parse(out.trim().split("\n").pop());
	assert.equal(threw, null);
	const failure = notices.find((n) => /agent discovery failed/.test(n.message));
	assert.ok(failure, JSON.stringify(notices));
	assert.equal(failure.level, "error");
	assert.match(failure.message, /agent dir unavailable \(probe\)/);
});
