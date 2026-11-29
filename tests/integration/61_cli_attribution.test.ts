import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runScaffoldTool, type HostScaffoldEnv } from "../../extensions/subagent/scaffold/entry.ts";
import { formatProvenance } from "../../extensions/subagent/host/render.ts";
import { agentDefinition, type AgentSpec } from "../support/agents.ts";
import { at } from "../support/at.ts";
import { makeCliFixtures, cliConfig } from "../support/cli-fixtures.ts";
import { withEnv } from "../support/env.ts";
import { makeDispatchEnv, openSession, spawnCount, type DispatchEnv } from "../support/dispatch-harness.ts";

const fx = makeCliFixtures("cli-attr-");
const CLI = cliConfig(fx.argvrec);

function build(agents: Readonly<Record<string, AgentSpec>>): DispatchEnv {
	const env = makeDispatchEnv("cliattr", { log: true });
	for (const [name, spec] of Object.entries(agents)) {
		agentDefinition(env.root, name, {
			description: `${name} desc`,
			...spec,
			cliConfigs: { jira: CLI },
		});
	}
	return env;
}

const unattributed = (notes: readonly string[], tool: string): string[] => notes.filter((n) => n.includes(`tool "${tool}" is not attributable`));

function logOf(env: DispatchEnv): NonNullable<DispatchEnv["log"]> {
	assert.ok(env.log);
	return env.log;
}

test("session start and dispatch: CLI-only agent has no unattributed diagnostic and reports kind cli", async () => {
	const env = build({ only: { tools: ["jira"] } });
	const s = await openSession(env);
	assert.equal(unattributed(s.notes, "jira").length, 0, s.notes.join("\n"));
	assert.equal(s.notes.filter((n) => n.includes("quarantined")).length, 0, s.notes.join("\n"));
	const out = await s.run([{ agent: "only", task: "t" }]);
	assert.equal(out.out.isError, false, out.text);
	assert.equal(spawnCount(logOf(env)), 1);
	const r = at(out.details.results, 0);
	assert.deepEqual(r.toolProvenance, { jira: "cli" });
	assert.equal(formatProvenance(r), "Provenance: jira=cli");
	assert.deepEqual(r.cliBinaries, { jira: fs.realpathSync(fx.argvrec) });
});

test("mixed agent: CLI tool is its own kind next to built-in and template-override tools", async () => {
	const env = build({ mixed: { tools: ["read", "write", "jira"], toolConfigs: { write: { blockedPaths: ["src/**"] } } } });
	const s = await openSession(env);
	assert.equal(unattributed(s.notes, "jira").length, 0, s.notes.join("\n"));
	assert.equal(s.notes.filter((n) => n.includes("quarantined")).length, 0, s.notes.join("\n"));
	const out = await s.run([{ agent: "mixed", task: "t" }]);
	assert.equal(out.out.isError, false, out.text);
	assert.deepEqual(at(out.details.results, 0).toolProvenance, { read: "builtin", write: "template", jira: "cli" });
	assert.equal(formatProvenance(at(out.details.results, 0)), "Provenance: read=builtin, write=template, jira=cli");
});

test("unknown tool next to a CLI tool is refused as an exec conflict, never attributed to the CLI kind", async () => {
	const env = build({ bad: { tools: ["read", "jira", "mystery"] } });
	const s = await openSession(env);
	assert.equal(s.notes.filter((n) => n.includes("quarantined")).length, 1, s.notes.join("\n"));
	assert.equal(unattributed(s.notes, "jira").length, 0);
});

test("scaffold warnings: no unattributed warning for a CLI tool, unknown tool refused", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-attr-sc-"));
	const env: HostScaffoldEnv = { cwd: root, hasUI: true, isProjectTrusted: () => true, ui: { confirm: async () => true } };
	try {
		await withEnv({ PI_CODING_AGENT_DIR: path.join(root, "pi") }, async () => {
			const only = await runScaffoldTool({ name: "a", scope: "user", description: "d", tools: ["jira"], templateConfigs: { jira: CLI } }, env);
			assert.equal(only.isError, false, only.text);
			assert.doesNotMatch(only.text, /not attributable/);
			const mixed = await runScaffoldTool({ name: "b", scope: "user", description: "d", tools: ["read", "write", "jira"], templateConfigs: { write: { blockedPaths: ["src/**"] }, jira: CLI } }, env);
			assert.equal(mixed.isError, false, mixed.text);
			assert.doesNotMatch(mixed.text, /not attributable/);
			const unknown = await runScaffoldTool({ name: "c", scope: "user", description: "d", tools: ["read", "jira", "mystery"], templateConfigs: { jira: CLI } }, env);
			assert.equal(unknown.isError, true);
			assert.match(unknown.text, /mystery/);
		});
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
