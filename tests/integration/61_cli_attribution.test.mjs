import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { makeFakeCtx } from "../support/unit-harness.mjs";
import { importSrc, SCAFFOLD_ENTRY } from "../support/src.mjs";
import { makeCliFixtures, cliConfig } from "../support/cli-fixtures.mjs";
import { makeDispatchEnv, writeAgentWithConfigs, fakePiOverlay, withEnv, loadExtension, startSession, spawnCount } from "../support/dispatch-harness.mjs";

const scaffold = await importSrc(SCAFFOLD_ENTRY);
const render = await importSrc("host/render.ts");
const fx = makeCliFixtures("cli-attr-");
const CLI = cliConfig(fx.argvrec);

function build(agents) {
	const env = makeDispatchEnv("cliattr", { log: true });
	for (const [name, spec] of Object.entries(agents)) {
		writeAgentWithConfigs(env.root, name, { tools: spec.tools, description: `${name} desc`, configs: spec.configs, raw: { "jira.cli.json": JSON.stringify(CLI) } });
	}
	return env;
}

async function session(env) {
	const overlay = fakePiOverlay(env);
	return withEnv(overlay, async () => {
		const { state } = await loadExtension();
		const notes = [];
		const ctx = makeFakeCtx({ cwd: env.project });
		ctx.ui.notify = (m) => notes.push(m);
		await startSession(state, ctx);
		const run = (tasks) => withEnv(overlay, () => state.tool.execute("c", { tasks }, undefined, undefined, ctx));
		return { state, notes, run };
	});
}

const unattributed = (notes, tool) => notes.filter((n) => n.includes(`tool "${tool}" is not attributable`));

test("session start and dispatch: CLI-only agent has no unattributed diagnostic and reports kind cli", async () => {
	const env = build({ only: { tools: ["jira"] } });
	const s = await session(env);
	assert.equal(unattributed(s.notes, "jira").length, 0, s.notes.join("\n"));
	assert.equal(s.notes.filter((n) => n.includes("quarantined")).length, 0, s.notes.join("\n"));
	const out = await s.run([{ agent: "only", task: "t" }]);
	assert.equal(out.isError, false, out.content[0].text);
	assert.equal(spawnCount(env.log), 1);
	const r = out.details.results[0];
	assert.deepEqual(r.toolProvenance, { jira: "cli" });
	assert.equal(render.formatProvenance(r), "Provenance: jira=cli");
	assert.deepEqual(r.cliBinaries, { jira: fs.realpathSync(fx.argvrec) });
});

test("mixed agent: CLI tool is its own kind next to built-in and template-override tools", async () => {
	const env = build({ mixed: { tools: ["read", "write", "jira"], configs: { write: { blockedPaths: ["src/**"] } } } });
	const s = await session(env);
	assert.equal(unattributed(s.notes, "jira").length, 0, s.notes.join("\n"));
	assert.equal(s.notes.filter((n) => n.includes("quarantined")).length, 0, s.notes.join("\n"));
	const out = await s.run([{ agent: "mixed", task: "t" }]);
	assert.equal(out.isError, false, out.content[0].text);
	assert.deepEqual(out.details.results[0].toolProvenance, { read: "builtin", write: "template", jira: "cli" });
	assert.equal(render.formatProvenance(out.details.results[0]), "Provenance: read=builtin, write=template, jira=cli");
});

test("unknown tool next to a CLI tool is refused as an exec conflict, never attributed to the CLI kind", async () => {
	const env = build({ bad: { tools: ["read", "jira", "mystery"] } });
	const s = await session(env);
	assert.equal(s.notes.filter((n) => n.includes("quarantined")).length, 1, s.notes.join("\n"));
	assert.equal(unattributed(s.notes, "jira").length, 0);
});

test("scaffold warnings: no unattributed warning for a CLI tool, unknown tool refused", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-attr-sc-"));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "pi");
	const env = { cwd: root, hasUI: true, isProjectTrusted: () => true, ui: { confirm: async () => true, input: async () => undefined, notify: () => {} } };
	try {
		const only = await scaffold.runScaffoldTool({ name: "a", scope: "user", description: "d", tools: ["jira"], templateConfigs: { jira: CLI } }, env);
		assert.equal(only.isError, false, only.text);
		assert.doesNotMatch(only.text, /not attributable/);
		const mixed = await scaffold.runScaffoldTool({ name: "b", scope: "user", description: "d", tools: ["read", "write", "jira"], templateConfigs: { write: { blockedPaths: ["src/**"] }, jira: CLI } }, env);
		assert.equal(mixed.isError, false, mixed.text);
		assert.doesNotMatch(mixed.text, /not attributable/);
		const unknown = await scaffold.runScaffoldTool({ name: "c", scope: "user", description: "d", tools: ["read", "jira", "mystery"], templateConfigs: { jira: CLI } }, env);
		assert.equal(unknown.isError, true);
		assert.match(unknown.text, /mystery/);
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		fs.rmSync(root, { recursive: true, force: true });
	}
});
