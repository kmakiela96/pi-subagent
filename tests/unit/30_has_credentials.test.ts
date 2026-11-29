import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { hasCredentials, mkTmpDir, cleanup } from "../support/helpers.ts";
import type { AbsDir } from "../support/paths.ts";

function withAuth(content?: string): AbsDir {
	const dir = mkTmpDir("hc-");
	if (content !== undefined) fs.writeFileSync(path.join(dir, "auth.json"), content);
	return dir;
}

test("hasCredentials: arbitrary *_TOKEN and *_API_KEY variables do not count", () => {
	const dir = withAuth();
	try {
		assert.equal(hasCredentials({ GITHUB_TOKEN: "x", FOO_API_KEY: "y", PI_CODING_AGENT_DIR: dir }), false);
	} finally {
		cleanup(dir);
	}
});

test("hasCredentials: allowlisted provider variables count when non-empty", () => {
	const dir = withAuth();
	try {
		assert.equal(hasCredentials({ ANTHROPIC_API_KEY: "k", PI_CODING_AGENT_DIR: dir }), true);
		assert.equal(hasCredentials({ OPENAI_API_KEY: "", PI_CODING_AGENT_DIR: dir }), false);
		assert.equal(hasCredentials({ AWS_PROFILE: "p", PI_CODING_AGENT_DIR: dir }), true);
	} finally {
		cleanup(dir);
	}
});

test("hasCredentials: auth.json must be a non-empty JSON object", () => {
	const cases = [
		{ content: "{}", expected: false },
		{ content: "[1]", expected: false },
		{ content: "not json", expected: false },
		{ content: undefined, expected: false },
		{ content: '{"anthropic":{"type":"api_key"}}', expected: true },
	] as const satisfies readonly { readonly content: string | undefined; readonly expected: boolean }[];
	const dirs = cases.map((c) => withAuth(c.content));
	try {
		const got = dirs.map((d) => hasCredentials({ PI_CODING_AGENT_DIR: d }));
		assert.deepEqual(got, cases.map((c) => c.expected));
	} finally {
		cleanup(...dirs);
	}
});
