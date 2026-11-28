import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { REPO_ROOT } from "../support/helpers.mjs";
import { registerTmpCleanup } from "../support/paths.mjs";
import { mkTmpDir, makeAgentDefinition, makeFakeExtensionApi } from "../support/unit-harness.mjs";
import { importSrc, SRC } from "../support/src.mjs";

const { resolveResources, resolvesToSelf } = await importSrc("dispatch.ts");
const SELF_DIR = SRC();
const SELF_ENTRY = path.join(SELF_DIR, "index.ts");

async function resolveExt(setup, names) {
	const agentsRoot = mkTmpDir("agents-");
	const project = mkTmpDir("project-");
	const extRoot = path.join(agentsRoot, "extensions");
	mkdirSync(extRoot, { recursive: true });
	setup(extRoot, agentsRoot);
	const agent = makeAgentDefinition(agentsRoot, "a", { extensions: names });
	return resolveResources(agent, project, agentsRoot);
}

test("self name is rejected case-insensitively", async () => {
	const r = await resolveExt(() => {}, ["SubAgent"]);
	assert.equal(r.extensionPaths.length, 0);
	assert.match(r.errors.join(";"), /dispatcher itself/);
});

test("directory symlink to the dispatcher is rejected", async () => {
	const r = await resolveExt((ext) => symlinkSync(SELF_DIR, path.join(ext, "alias")), ["alias"]);
	assert.equal(r.extensionPaths.length, 0);
	assert.match(r.errors.join(";"), /dispatcher itself/);
});

test("case-variant path to a symlinked dispatcher is rejected", async () => {
	const r = await resolveExt((ext) => symlinkSync(SELF_DIR, path.join(ext, "Alias")), ["alias"]);
	assert.equal(r.extensionPaths.length, 0);
});

test("hard link to the dispatcher entry is rejected", async () => {
	let linked = true;
	const r = await resolveExt((ext) => {
		try {
			linkSync(SELF_ENTRY, path.join(ext, "hard.ts"));
		} catch {
			linked = false;
		}
	}, ["hard"]);
	if (!linked) return;
	assert.equal(r.extensionPaths.length, 0);
	assert.match(r.errors.join(";"), /dispatcher itself/);
});

test("package directory whose pi.extensions points at the dispatcher is detected", () => {
	const dir = mkTmpDir("pkg-");
	writeFileSync(path.join(dir, "package.json"), JSON.stringify({ pi: { extensions: [SELF_ENTRY] } }));
	assert.equal(resolvesToSelf(dir), true);
	assert.equal(resolvesToSelf(REPO_ROOT), true);
});

test("the root entry and modules in a subfolder of the extension dir count as self", () => {
	assert.equal(resolvesToSelf(SELF_ENTRY), true);
	assert.equal(resolvesToSelf(path.join(SELF_DIR, "run", "spawn.ts")), true);
	assert.equal(resolvesToSelf(path.join(SELF_DIR, "run")), true);
});

test("extension names with path traversal are never joined onto a root", async () => {
	const r = await resolveExt((ext, root) => {
		const evil = path.join(root, "..", "evil-ext-" + process.pid);
		registerTmpCleanup(evil);
		mkdirSync(evil, { recursive: true });
		writeFileSync(path.join(evil, "index.ts"), "export default function(){}\n");
	}, ["../../evil-ext-" + process.pid]);
	assert.equal(r.extensionPaths.length, 0);
	assert.match(r.errors.join(";"), /not a plain name/);
});

test("a wrapper that loads the dispatcher inside a subagent child registers nothing", async () => {
	const prev = process.env.PI_SUBAGENT_PARENT_PID;
	process.env.PI_SUBAGENT_PARENT_PID = String(process.pid);
	try {
		const mod = await importSrc("index.ts");
		const { pi, state } = makeFakeExtensionApi();
		mod.default(pi);
		assert.equal(state.tool, null);
		assert.equal(state.sessionStartHandlers.length, 0);
	} finally {
		if (prev === undefined) delete process.env.PI_SUBAGENT_PARENT_PID;
		else process.env.PI_SUBAGENT_PARENT_PID = prev;
	}
});
