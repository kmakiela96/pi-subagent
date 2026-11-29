import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsDefault from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { parseScaffoldArgs } from "../../extensions/subagent/scaffold/entry.ts";
import { planScaffold, writePlannedAgent, type PlannedAgent } from "../../extensions/subagent/scaffold/scaffold.ts";
import { at } from "../support/at.ts";
import { mkTmpDir } from "../support/paths.ts";
import type { ScaffoldContext, ScaffoldInput, ScaffoldResult } from "../support/types.ts";

test("parseScaffoldArgs refuses --block-write with no non-empty glob", () => {
	for (const input of ['qa --block-write ""', "qa --block-write ,", "qa --block-write=,", "qa --block-write=", 'qa --block-write " , "']) {
		const r = parseScaffoldArgs(input);
		assert.equal(r.ok, false, input);
		assert.ok(!r.ok);
		assert.ok(r.error.startsWith("--block-write requires at least one non-empty glob"), `${input}: ${r.error}`);
	}
});

test("parseScaffoldArgs accepts --block-write with globs, dropping empty parts", () => {
	const r = parseScaffoldArgs("qa --block-write=src/**,,docs/**");
	assert.equal(r.ok, true);
	assert.ok(r.ok);
	assert.deepEqual(r.args.blockWrite, ["src/**", "docs/**"]);
});

function ctx(): ScaffoldContext {
	const root = mkTmpDir("names-");
	return { userAgentsDir: path.join(root, "u", "agents"), projectAgentsDir: path.join(root, "p", ".pi", "agents") };
}

const base: ScaffoldInput = { name: "qa", scope: "user", description: "d", tools: ["read"], extensions: [], skills: [], templateConfigs: {} };

test("planScaffold rejects the dispatcher extension name case-insensitively", async () => {
	for (const e of ["subagent", "Subagent", "SUBAGENT", " subagent "]) {
		const r = await planScaffold({ ...base, extensions: [e] }, ctx());
		assert.equal(r.ok, false, e);
		assert.ok(!r.ok);
		assert.match(r.errors.join("\n"), /dispatcher itself/, e);
	}
});

test("planScaffold rejects path-unsafe skills and extensions entries", async () => {
	const bad = ["a/b", "a\\b", "a\0b", "..", "a..b", "../x", "/abs/path"];
	for (const v of bad) {
		for (const field of ["skills", "extensions"] as const) {
			const r = await planScaffold({ ...base, [field]: [v] }, ctx());
			assert.equal(r.ok, false, `${field} ${JSON.stringify(v)}`);
			assert.ok(!r.ok);
			assert.match(r.errors.join("\n"), /not a plain name/, `${field} ${JSON.stringify(v)}`);
		}
	}
});

test("planScaffold accepts plain skills and extension names", async () => {
	const r = await planScaffold({ ...base, skills: ["my-skill", "a.b"], extensions: ["pi-fff"] }, ctx());
	assert.equal(r.ok, true, JSON.stringify(r));
});

type PatchableFs = Pick<typeof fsDefault, "writeFileSync" | "rmSync">;

function patchFs<K extends keyof PatchableFs>(name: K, wrap: (orig: PatchableFs[K]) => PatchableFs[K]): () => void {
	const target: PatchableFs = fsDefault;
	const orig = target[name];
	target[name] = wrap(orig);
	syncBuiltinESMExports();
	return () => {
		target[name] = orig;
		syncBuiltinESMExports();
	};
}

function plannedAgent(agentsDir: string): PlannedAgent {
	return { name: "qa", agentsDir, files: [{ relPath: "AGENT.md", content: "x" }], warnings: [] };
}

test("rollback removes created parents bottom-up, keeps a sibling added to a created parent, never rm-recursives them", () => {
	const root = mkTmpDir("rb-");
	const created = path.join(root, "a");
	const mid = path.join(created, "b");
	const agentsDir = path.join(mid, "agents");
	const plan = plannedAgent(agentsDir);
	const rmCalls: string[] = [];
	const restoreW = patchFs("writeFileSync", (orig) => () => {
		orig(path.join(mid, "sibling.txt"), "keep");
		throw new Error("injected write failure");
	});
	const restoreR = patchFs("rmSync", (orig) => (p, ...rest) => {
		rmCalls.push(String(p));
		return orig(p, ...rest);
	});
	let r: ScaffoldResult;
	try {
		r = writePlannedAgent(plan, false);
	} finally {
		restoreW();
		restoreR();
	}
	assert.equal(r.ok, false);
	assert.ok(!r.ok);
	assert.match(at(r.errors, 0), /injected write failure/);
	assert.equal(fs.readFileSync(path.join(mid, "sibling.txt"), "utf-8"), "keep");
	assert.equal(fs.existsSync(agentsDir), false);
	assert.equal(fs.existsSync(created), true);
	for (const p of rmCalls) {
		assert.ok(path.basename(p).startsWith(".qa."), p);
	}
});

test("rollback removes every created empty parent when nothing else was added", () => {
	const root = mkTmpDir("rb-");
	const agentsDir = path.join(root, "a", "b", "agents");
	const plan = plannedAgent(agentsDir);
	const restoreW = patchFs("writeFileSync", () => () => {
		throw new Error("injected write failure");
	});
	let r: ScaffoldResult;
	try {
		r = writePlannedAgent(plan, false);
	} finally {
		restoreW();
	}
	assert.equal(r.ok, false);
	assert.equal(fs.existsSync(path.join(root, "a")), false);
	assert.equal(fs.existsSync(root), true);
});
