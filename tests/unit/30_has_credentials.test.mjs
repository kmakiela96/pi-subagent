import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { hasCredentials, mkTmpDir, cleanup } from "../support/helpers.mjs";

function withAuth(content) {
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
	const dirs = [withAuth("{}"), withAuth("[1]"), withAuth("not json"), withAuth(), withAuth('{"anthropic":{"type":"api_key"}}')];
	try {
		const got = dirs.map((d) => hasCredentials({ PI_CODING_AGENT_DIR: d }));
		assert.deepEqual(got, [false, false, false, false, true]);
	} finally {
		cleanup(...dirs);
	}
});
