import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { importSrc, SCAFFOLD_ENTRY } from "../support/src.mjs";
import { mkTmpDir, makeFakeCtx } from "../support/unit-harness.mjs";
import { messageScript, writeJson, fakePiOverlay, applyEnv, loadExtension, readCaptures, extensionArgs } from "../support/dispatch-harness.mjs";

const entry = await importSrc(SCAFFOLD_ENTRY);
const { tokenize, parseScaffoldArgs } = entry;

function snapshot(dir) {
	const out = [];
	if (!fs.existsSync(dir)) return out;
	const walk = (d) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, e.name);
			if (e.isDirectory()) walk(full);
			else out.push(path.relative(dir, full) + ":" + fs.readFileSync(full, "utf-8"));
		}
	};
	walk(dir);
	return out.sort();
}

async function load(agentDir, extraEnv = {}) {
	const restore = applyEnv(fakePiOverlay({ agentDir }, extraEnv));
	const { state } = await loadExtension();
	return { state, restore };
}

function ctxWith(cwd, { hasUI = false, trusted = true, confirmAnswer = true, inputs = [] } = {}) {
	const calls = { confirm: [], input: [], notify: [] };
	const ctx = makeFakeCtx({ cwd, isProjectTrusted: trusted, hasUI });
	ctx.ui = {
		notify: (m, l) => calls.notify.push([m, l]),
		confirm: async (...a) => {
			calls.confirm.push(a);
			return confirmAnswer;
		},
		input: async (...a) => {
			calls.input.push(a);
			return inputs.shift();
		},
	};
	return { ctx, calls };
}

async function withHost(fn) {
	const agentDir = mkTmpDir("se-agent-");
	const project = mkTmpDir("se-proj-");
	const host = await load(agentDir);
	try {
		return await fn({ agentDir, project, host, userDir: path.join(agentDir, "agents") });
	} finally {
		host.restore();
	}
}

const QA = {
	name: "qa",
	scope: "user",
	description: "QA agent",
	tools: ["read", "ls", "grep", "find", "write"],
	templateConfigs: { write: { blockedPaths: ["src/**"] } },
};
const QA_CMD = `qa --description "QA agent" --tools read,ls,grep,find,write --block-write 'src/**'`;

test("tokenizer: quotes, escapes, empties", () => {
	const t = (s) => tokenize(s).tokens.map((x) => x.text);
	assert.deepEqual(t(`a  "b c" 'd "e"' f\\ g`), ["a", "b c", 'd "e"', "f g"]);
	assert.deepEqual(t(`"a\\"b" "x\\\\y" ''`), ['a"b', "x\\y", ""]);
	assert.deepEqual(t(`--k="v w"`), ["--k=v w"]);
	assert.equal(tokenize(`"open`).ok, false);
	assert.equal(tokenize(`a\\`).ok, false);
});

test("parse: flags, = form, block-write, errors", () => {
	const ok = parseScaffoldArgs(`qa --scope project --tools a,b --description="x y" --model m --skills s --extensions e --block-write 'src/**,docs/x/**' --force`);
	assert.equal(ok.ok, true);
	assert.deepEqual(ok.args, {
		name: "qa",
		scope: "project",
		tools: ["a", "b"],
		description: "x y",
		model: "m",
		skills: ["s"],
		extensions: ["e"],
		blockWrite: ["src/**", "docs/x/**"],
		force: true,
	});
	const unknown = parseScaffoldArgs("qa --bogus 1");
	assert.equal(unknown.ok, false);
	assert.match(unknown.error, /unknown flag --bogus/);
	const missing = parseScaffoldArgs("qa --tools");
	assert.match(missing.error, /--tools requires a value/);
	assert.match(parseScaffoldArgs("qa --tools --force").error, /requires a value/);
	assert.match(parseScaffoldArgs("a b").error, /extra argument/);
	assert.match(parseScaffoldArgs("a --scope nope").error, /--scope/);
});

test("tool schema has exactly the ScaffoldInput fields and no path/dir field", async () => {
	await withHost(async ({ host }) => {
		const props = Object.keys(host.state.tools.scaffold_agent.parameters.properties).sort();
		assert.deepEqual(props, ["description", "extensions", "force", "model", "name", "scope", "skills", "systemPrompt", "templateConfigs", "tools"]);
		assert.equal(props.some((p) => /path|dir|root/i.test(p)), false);
		assert.ok(host.state.commands["scaffold-agent"]);
	});
});

test("tool and command produce byte-identical files", async () => {
	let a, b;
	await withHost(async ({ host, project, userDir }) => {
		const { ctx } = ctxWith(project);
		const out = await host.state.tools.scaffold_agent.execute("c", QA, undefined, undefined, ctx);
		assert.equal(out.isError, false, out.content[0].text);
		assert.match(out.content[0].text, /next session start/);
		a = snapshot(userDir);
	});
	await withHost(async ({ host, project, userDir }) => {
		const { ctx, calls } = ctxWith(project);
		await host.state.commands["scaffold-agent"].handler(QA_CMD, ctx);
		assert.equal(calls.notify[0][1], "info", calls.notify[0][0]);
		b = snapshot(userDir);
	});
	assert.equal(a.length, 2);
	assert.deepEqual(a, b);
});

test("command without UI writes the result to stdout on success and stderr on refusal", async () => {
	const out = [];
	const err = [];
	const o = process.stdout.write;
	const e = process.stderr.write;
	process.stdout.write = (s) => (out.push(String(s)), true);
	process.stderr.write = (s) => (err.push(String(s)), true);
	try {
		await withHost(async ({ host, project }) => {
			const { ctx } = ctxWith(project);
			await host.state.commands["scaffold-agent"].handler(QA_CMD, ctx);
			await host.state.commands["scaffold-agent"].handler(QA_CMD, ctx);
		});
	} finally {
		process.stdout.write = o;
		process.stderr.write = e;
	}
	assert.match(out.join(""), /scaffold-agent:/);
	assert.match(err.join(""), /scaffold-agent:/);
});

test("tool without force on existing agent fails without calling any ui", async () => {
	await withHost(async ({ host, project, userDir }) => {
		const { ctx, calls } = ctxWith(project, { hasUI: true });
		await host.state.tools.scaffold_agent.execute("c", QA, undefined, undefined, ctx);
		const before = snapshot(userDir);
		const out = await host.state.tools.scaffold_agent.execute("c", { ...QA, description: "other" }, undefined, undefined, ctx);
		assert.equal(out.isError, true);
		assert.match(out.content[0].text, /already exists.*force/);
		assert.deepEqual([calls.confirm.length, calls.input.length, calls.notify.length], [0, 0, 0]);
		assert.deepEqual(snapshot(userDir), before);
		const forced = await host.state.tools.scaffold_agent.execute("c", { ...QA, description: "other", force: true }, undefined, undefined, ctx);
		assert.equal(forced.isError, false);
	});
});

test("command asks confirm on existing agent and honours the answer", async () => {
	await withHost(async ({ host, project, userDir }) => {
		const first = ctxWith(project, { hasUI: true });
		await host.state.commands["scaffold-agent"].handler(QA_CMD, first.ctx);
		const before = snapshot(userDir);
		const no = ctxWith(project, { hasUI: true, confirmAnswer: false });
		await host.state.commands["scaffold-agent"].handler(`qa --description "changed"`, no.ctx);
		assert.equal(no.calls.confirm.length, 1);
		assert.equal(no.calls.notify[0][1], "error");
		assert.deepEqual(snapshot(userDir), before);
		const yes = ctxWith(project, { hasUI: true, confirmAnswer: true });
		await host.state.commands["scaffold-agent"].handler(`qa --description "changed"`, yes.ctx);
		assert.equal(yes.calls.confirm.length, 1);
		assert.equal(yes.calls.notify[0][1], "info");
		assert.match(fs.readFileSync(path.join(userDir, "qa", "AGENT.md"), "utf-8"), /changed/);
	});
});

test("command prompts for missing name/description; errors without UI; unknown flag errors", async () => {
	await withHost(async ({ host, project, userDir }) => {
		const ui = ctxWith(project, { hasUI: true, inputs: ["asked", "Asked desc"] });
		await host.state.commands["scaffold-agent"].handler("", ui.ctx);
		assert.equal(ui.calls.input.length, 2);
		assert.match(fs.readFileSync(path.join(userDir, "asked", "AGENT.md"), "utf-8"), /Asked desc/);
		const noui = ctxWith(project);
		await host.state.commands["scaffold-agent"].handler("x", noui.ctx);
		assert.equal(noui.calls.notify[0][1], "error");
		assert.match(noui.calls.notify[0][0], /missing --description/);
		assert.equal(fs.existsSync(path.join(userDir, "x")), false);
		const bad = ctxWith(project, { hasUI: true });
		await host.state.commands["scaffold-agent"].handler("x --nope 1", bad.ctx);
		assert.match(bad.calls.notify[0][0], /unknown flag/);
		assert.equal(bad.calls.input.length, 0);
	});
});

test("project scope: refused without trust/UI, confirmed with UI, written under the project root", async () => {
	await withHost(async ({ host, project }) => {
		const target = path.join(project, ".pi", "agents");
		const input = { ...QA, scope: "project" };
		const untrusted = ctxWith(project, { trusted: false });
		const out = await host.state.tools.scaffold_agent.execute("c", input, undefined, undefined, untrusted.ctx);
		assert.equal(out.isError, true);
		assert.match(out.content[0].text, /always need user approval/);
		assert.equal(fs.existsSync(target), false);
		await host.state.commands["scaffold-agent"].handler(QA_CMD + " --scope project", untrusted.ctx);
		assert.equal(untrusted.calls.notify[0][1], "error");
		assert.equal(fs.existsSync(target), false);
		const denied = ctxWith(project, { trusted: false, hasUI: true, confirmAnswer: false });
		const d = await host.state.tools.scaffold_agent.execute("c", input, undefined, undefined, denied.ctx);
		assert.equal(d.isError, true);
		assert.equal(denied.calls.confirm.length, 1);
		assert.equal(fs.existsSync(target), false);
		const ok = ctxWith(project, { trusted: false, hasUI: true });
		const g = await host.state.tools.scaffold_agent.execute("c", input, undefined, undefined, ok.ctx);
		assert.equal(g.isError, false, g.content[0].text);
		assert.ok(fs.existsSync(path.join(target, "qa", "AGENT.md")));
	});
});

test("refused write+bash via the tool leaves no files and returns the shared message", async () => {
	await withHost(async ({ host, project, agentDir }) => {
		const { ctx } = ctxWith(project);
		const out = await host.state.tools.scaffold_agent.execute("c", { ...QA, tools: [...QA.tools, "bash"] }, undefined, undefined, ctx);
		assert.equal(out.isError, true);
		assert.match(out.content[0].text, /nothing was written/);
		assert.match(out.content[0].text, /write/);
		assert.match(out.content[0].text, /bash/);
		assert.equal(fs.existsSync(path.join(agentDir, "agents")), false);
	});
});

test("scaffolded qa agent is dispatchable through the fake-pi seam", async () => {
	const agentDir = mkTmpDir("se-dispatch-agent-");
	const project = mkTmpDir("se-dispatch-proj-");
	const capture = path.join(project, "capture.log");
	fs.writeFileSync(capture, "");
	const script = writeJson(path.join(project, "script.json"), messageScript());
	const host = await load(agentDir, { FAKE_PI_SCRIPT: script, FAKE_PI_CAPTURE: capture });
	try {
		const { ctx } = ctxWith(project);
		const made = await host.state.tools.scaffold_agent.execute("c", QA, undefined, undefined, ctx);
		assert.equal(made.isError, false, made.content[0].text);
		assert.match(made.content[0].text, /scaffold_agent: created/);
		const out = await host.state.tools.subagent.execute("c", { tasks: [{ agent: "qa", task: "t" }] }, undefined, undefined, ctx);
		const caps = readCaptures(capture);
		assert.equal(caps.length, 1, out.content[0].text);
		const es = extensionArgs(caps[0].argv);
		assert.ok(es.some((p) => p.endsWith("subagent-runtime.ts")));
		assert.equal(caps[0].env.PI_SUBAGENT_DIR, path.join(agentDir, "agents", "qa"));
	} finally {
		host.restore();
	}
});

test("tool project scope always confirms, even when trusted; refused without UI", async () => {
	await withHost(async ({ host, project }) => {
		const target = path.join(project, ".pi", "agents");
		const input = { ...QA, scope: "project" };
		const noui = ctxWith(project, { trusted: true, hasUI: false });
		const r = await host.state.tools.scaffold_agent.execute("c", input, undefined, undefined, noui.ctx);
		assert.equal(r.isError, true);
		assert.equal(fs.existsSync(target), false);
		const no = ctxWith(project, { trusted: true, hasUI: true, confirmAnswer: false });
		const n = await host.state.tools.scaffold_agent.execute("c", input, undefined, undefined, no.ctx);
		assert.equal(n.isError, true);
		assert.equal(no.calls.confirm.length, 1);
		assert.match(no.calls.confirm[0][1], /repo-controlled/);
		assert.match(no.calls.confirm[0][1], /gitignored/);
		assert.equal(fs.existsSync(target), false);
		const yes = ctxWith(project, { trusted: true, hasUI: true });
		const y = await host.state.tools.scaffold_agent.execute("c", input, undefined, undefined, yes.ctx);
		assert.equal(y.isError, false, y.content[0].text);
		assert.equal(yes.calls.confirm.length, 1);
		assert.ok(fs.existsSync(path.join(target, "qa", "AGENT.md")));
	});
});

test("command project scope: trusted proceeds without confirm; untrusted no UI refused", async () => {
	await withHost(async ({ host, project }) => {
		const target = path.join(project, ".pi", "agents");
		const bad = ctxWith(project, { trusted: false, hasUI: false });
		await host.state.commands["scaffold-agent"].handler(QA_CMD + " --scope project", bad.ctx);
		assert.equal(bad.calls.notify[0][1], "error");
		assert.equal(fs.existsSync(target), false);
		const good = ctxWith(project, { trusted: true, hasUI: false });
		await host.state.commands["scaffold-agent"].handler(QA_CMD + " --scope project", good.ctx);
		assert.equal(good.calls.notify[0][1], "info", good.calls.notify[0][0]);
		assert.equal(good.calls.confirm.length, 0);
		assert.ok(fs.existsSync(path.join(target, "qa", "AGENT.md")));
	});
});

test("symlinked .pi escaping the project is refused and nothing is written outside", async () => {
	await withHost(async ({ host, project }) => {
		const outside = mkTmpDir("se-outside-");
		fs.symlinkSync(outside, path.join(project, ".pi"));
		const { ctx } = ctxWith(project, { trusted: true, hasUI: true });
		const out = await host.state.tools.scaffold_agent.execute("c", { ...QA, scope: "project" }, undefined, undefined, ctx);
		assert.equal(out.isError, true);
		assert.match(out.content[0].text, /outside/);
		assert.deepEqual(fs.readdirSync(outside), []);
	});
});

test("symlinked user agents dir escaping the user root is refused", async () => {
	await withHost(async ({ host, project, agentDir }) => {
		const outside = mkTmpDir("se-outside-user-");
		fs.symlinkSync(outside, path.join(agentDir, "agents"));
		const { ctx } = ctxWith(project);
		const out = await host.state.tools.scaffold_agent.execute("c", QA, undefined, undefined, ctx);
		assert.equal(out.isError, true);
		assert.deepEqual(fs.readdirSync(outside), []);
	});
});

test("duplicate flags are rejected; usage mentions block-write comma separation", () => {
	const d = parseScaffoldArgs("qa --tools a --tools b");
	assert.equal(d.ok, false);
	assert.match(d.error, /duplicate flag --tools/);
	assert.match(parseScaffoldArgs("qa --force --force").error, /duplicate flag --force/);
	assert.match(parseScaffoldArgs("qa --bogus").error, /comma-separated, no escaping/);
});

test("tool schema forbids additional properties; extra field is dropped by normalizeToolInput", async () => {
	await withHost(async ({ host, project, userDir }) => {
		assert.equal(host.state.tools.scaffold_agent.parameters.additionalProperties, false);
		const n = entry.normalizeToolInput({ ...QA, bogus: "x" });
		assert.equal("bogus" in n, false);
		const { ctx } = ctxWith(project);
		const out = await host.state.tools.scaffold_agent.execute("c", { ...QA, bogus: "x" }, undefined, undefined, ctx);
		assert.equal(out.isError, false, out.content[0].text);
		assert.doesNotMatch(fs.readFileSync(path.join(userDir, "qa", "AGENT.md"), "utf-8"), /bogus/);
	});
});

test("tool force overwrite asks for confirmation when a UI exists; decline writes nothing", async () => {
	const { runScaffoldTool, buildScaffoldContext } = await importSrc(SCAFFOLD_ENTRY);
	const os = await import("node:os");
	const fsm = await import("node:fs");
	const pathm = await import("node:path");
	const root = fsm.mkdtempSync(pathm.join(os.tmpdir(), "sc-force-"));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = pathm.join(root, "pi");
	try {
		let asked = 0;
		const env = { cwd: root, hasUI: true, isProjectTrusted: () => true, ui: { confirm: async () => (asked++, false) } };
		const params = { name: "a", scope: "user", description: "d", tools: ["read"] };
		assert.equal((await runScaffoldTool(params, env)).isError, false);
		const file = pathm.join(buildScaffoldContext(env).userAgentsDir, "a", "AGENT.md");
		const before = fsm.readFileSync(file, "utf-8");
		const out = await runScaffoldTool({ ...params, description: "changed", force: true }, env);
		assert.equal(asked, 1);
		assert.equal(out.isError, true);
		assert.equal(fsm.readFileSync(file, "utf-8"), before);
		const noUi = await runScaffoldTool({ ...params, description: "changed", force: true }, { ...env, hasUI: false });
		assert.equal(noUi.isError, false);
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		fsm.rmSync(root, { recursive: true, force: true });
	}
});
