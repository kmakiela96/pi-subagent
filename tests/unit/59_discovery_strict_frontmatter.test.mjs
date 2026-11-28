import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir } from "../support/unit-harness.mjs";
import { importSrc, AGENTS } from "../support/src.mjs";

const { discoverAgents } = await importSrc(AGENTS);
const { parseListStrict } = await importSrc("shared/frontmatter.ts");

function discover(frontmatterLines) {
	const root = mkTmpDir("disc-");
	const agentDir = path.join(root, "agent");
	const dir = path.join(agentDir, "agents", "x");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "AGENT.md"), `---\ndescription: "d"\n${frontmatterLines}\n---\nbody\n`);
	return discoverAgents(root, "user", agentDir);
}

test("parseListStrict: strings, nulls and lists of strings pass; others fail", () => {
	assert.deepEqual(parseListStrict(undefined), { ok: true, list: [] });
	assert.deepEqual(parseListStrict(null), { ok: true, list: [] });
	assert.deepEqual(parseListStrict("a, b"), { ok: true, list: ["a", "b"] });
	assert.deepEqual(parseListStrict(["a", " b "]), { ok: true, list: ["a", "b"] });
	assert.equal(parseListStrict(5).ok, false);
	assert.equal(parseListStrict({ a: 1 }).ok, false);
	assert.equal(parseListStrict(["x", 5]).ok, false);
});

for (const field of ["tools", "skills", "extensions"]) {
	for (const [label, line] of [
		["number", `${field}: 5`],
		["object", `${field}:\n  a: 1`],
		["list with a non-string", `${field}: [x, 5]`],
	]) {
		test(`discovery skips the agent when ${field} is a ${label}`, () => {
			const r = discover(line);
			assert.deepEqual(r.agents.map((a) => a.name), []);
			const reasons = r.diagnostics.map((d) => d.reason).join("\n");
			assert.match(reasons, new RegExp(`invalid frontmatter field ${field}`));
			assert.match(reasons, /agent skipped/);
		});
	}
}

test("discovery skips the agent when contextFiles is a non-boolean", () => {
	const r = discover('contextFiles: "true"');
	assert.deepEqual(r.agents, []);
	const reasons = r.diagnostics.map((d) => d.reason).join("\n");
	assert.match(reasons, /invalid frontmatter field contextFiles/);
	assert.match(reasons, /agent skipped/);
});

test("discovery skips the agent when name is not a string", () => {
	const r = discover("name: 5");
	assert.deepEqual(r.agents, []);
	const reasons = r.diagnostics.map((d) => d.reason).join("\n");
	assert.match(reasons, /invalid frontmatter field name/);
	assert.match(reasons, /agent skipped/);
});

test("discovery still loads well-formed agents", () => {
	const r = discover('tools: [read, grep]\nskills: "a, b"\nextensions: []\ncontextFiles: true');
	assert.equal(r.agents.length, 1);
	assert.deepEqual(r.agents[0].tools, ["read", "grep"]);
	assert.deepEqual(r.agents[0].skills, ["a", "b"]);
	assert.equal(r.agents[0].contextFiles, true);
});
