import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { FIXTURES } from "../support/paths.ts";
import { at } from "../support/at.ts";
import { isRecord } from "../support/events.ts";

const PROBE = path.join(FIXTURES, "agent_dir_throws_probe.mjs");

function lastLine(out: string): unknown {
	const lines = out.trim().split("\n");
	return JSON.parse(at(lines, lines.length - 1));
}

function probe(args: readonly string[]): Record<string, unknown> {
	const out = execFileSync(process.execPath, [PROBE, ...args], { encoding: "utf8", timeout: 30_000 });
	const parsed = lastLine(out);
	assert.ok(isRecord(parsed), "probe output is not a JSON object");
	return parsed;
}

interface Notice {
	readonly message: string;
	readonly level: string | undefined;
}

function parseNotices(v: unknown): Notice[] {
	assert.ok(Array.isArray(v), "notices is not an array");
	return v.map((n: unknown) => {
		assert.ok(isRecord(n), "notice is not an object");
		const { message, level } = n;
		assert.ok(typeof message === "string");
		assert.ok(level === undefined || typeof level === "string");
		return { message, level };
	});
}

test("extension loads and refuses dispatch with a clear message when getAgentDir throws", () => {
	const { text, isError } = probe([]);
	assert.equal(isError, true);
	assert.ok(typeof text === "string");
	assert.match(text, /configuration is invalid, refusing to dispatch/);
	assert.match(text, /agent directory could not be resolved/);
	assert.match(text, /agent dir unavailable \(probe\)/);
});

test("session_start reports agent discovery failure instead of throwing when getAgentDir throws", () => {
	const { threw, notices: rawNotices } = probe(["session_start"]);
	assert.equal(threw, null);
	const notices = parseNotices(rawNotices);
	const failure = notices.find((n) => /agent discovery failed/.test(n.message));
	assert.ok(failure, JSON.stringify(notices));
	assert.equal(failure.level, "error");
	assert.match(failure.message, /agent dir unavailable \(probe\)/);
});
