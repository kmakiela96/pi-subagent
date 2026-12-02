import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizeToolInput, parseScaffoldArgs, runScaffoldTool, buildScaffoldContext, tokenize, type HostScaffoldEnv } from "../../extensions/subagent/scaffold/entry.ts";
import { mkTmpDir, type AbsDir } from "../support/paths.ts";
import { at } from "../support/at.ts";
import { isRecord } from "../support/events.ts";
import { FAKE_PI_ENV } from "../support/fake-pi-script.ts";
import { makeFakeCtx, requireTool, asToolContext, asCommandContext, type FakeCtx, type FakeExtensionApi } from "../support/unit-harness.ts";
import { makeDispatchEnv, fakePiOverlay, applyEnv, withEnv, loadExtension, readCaptures, extensionArgs } from "../support/dispatch-harness.ts";
import type { AgentToolResult, ScaffoldInput } from "../support/types.ts";

function snapshot(dir: string): string[] {
	const out: string[] = [];
	if (!fs.existsSync(dir)) return out;
	const walk = (d: string): void => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, e.name);
			if (e.isDirectory()) walk(full);
			else out.push(path.relative(dir, full) + ":" + fs.readFileSync(full, "utf-8"));
		}
	};
	walk(dir);
	return out.sort();
}

interface Host {
	readonly state: FakeExtensionApi["state"];
	readonly restore: () => void;
}

async function load(agentDir: AbsDir, extraEnv: Readonly<Record<string, string>> = {}): Promise<Host> {
	const restore = applyEnv(fakePiOverlay({ agentDir }, extraEnv));
	const { state } = await loadExtension();
	return { state, restore };
}

type Level = "info" | "warning" | "error";

interface CtxOptions {
	readonly hasUI?: boolean;
	readonly trusted?: boolean;
	readonly confirmAnswer?: boolean;
	readonly inputs?: (string | undefined)[];
}

interface Calls {
	readonly confirm: (readonly [string, string])[];
	readonly input: (readonly [string, string | undefined])[];
	readonly notify: (readonly [string, Level | undefined])[];
}

function ctxWith(cwd: string, { hasUI = false, trusted = true, confirmAnswer = true, inputs = [] }: CtxOptions = {}): { ctx: FakeCtx; calls: Calls } {
	const calls: Calls = { confirm: [], input: [], notify: [] };
	const ctx = makeFakeCtx({ cwd, isProjectTrusted: trusted, hasUI });
	const ui = {
		notify: (m: string, l?: Level): void => void calls.notify.push([m, l]),
		confirm: async (title: string, message: string): Promise<boolean> => {
			calls.confirm.push([title, message]);
			return confirmAnswer;
		},
		input: async (title: string, placeholder?: string): Promise<string | undefined> => {
			calls.input.push([title, placeholder]);
			return inputs.shift();
		},
	};
	ctx.ui = ui;
	return { ctx, calls };
}

interface HostDirs {
	readonly agentDir: AbsDir;
	readonly project: AbsDir;
	readonly host: Host;
	readonly userDir: string;
}

async function withHost<T>(fn: (h: HostDirs) => Promise<T>): Promise<T> {
	const agentDir = mkTmpDir("se-agent-");
	const project = mkTmpDir("se-proj-");
	const host = await load(agentDir);
	try {
		return await fn({ agentDir, project, host, userDir: path.join(agentDir, "agents") });
	} finally {
		host.restore();
	}
}

function registeredTool(host: Host, name: string): FakeExtensionApi["state"]["tools"][string] {
	const tool = host.state.tools[name];
	assert.ok(tool, `tool ${name} is not registered`);
	return tool;
}

function scaffoldCommand(host: Host, args: string, ctx: FakeCtx): Promise<void> {
	const command = host.state.commands["scaffold-agent"];
	assert.ok(command, "scaffold-agent command is not registered");
	return Promise.resolve(command.handler(args, asCommandContext(ctx)));
}

function textOf(out: AgentToolResult<unknown>): string {
	const first = out.content[0];
	assert.ok(first !== undefined && first.type === "text", "tool result has no text content");
	return first.text;
}

function errorOf(input: string): string {
	const r = parseScaffoldArgs(input);
	assert.ok(!r.ok, "expected parse failure");
	return r.error;
}

function runScaffold(host: Host, params: Partial<ScaffoldInput> & Readonly<Record<string, unknown>>, ctx: FakeCtx): Promise<AgentToolResult<unknown>> {
	return registeredTool(host, "scaffold_agent").execute("c", params, undefined, undefined, asToolContext(ctx));
}

const QA = {
	name: "qa",
	scope: "user",
	description: "QA agent",
	tools: ["read", "ls", "grep", "find", "write"],
	templateConfigs: { write: { blockedPaths: ["src/**"] } },
} satisfies Partial<ScaffoldInput>;
const QA_CMD = `qa --description "QA agent" --tools read,ls,grep,find,write --block-write 'src/**'`;

test("tokenizer: quotes, escapes, empties", () => {
	const t = (s: string): string[] => {
		const r = tokenize(s);
		assert.ok(r.ok);
		return r.tokens.map((x) => x.text);
	};
	assert.deepEqual(t(`a  "b c" 'd "e"' f\\ g`), ["a", "b c", 'd "e"', "f g"]);
	assert.deepEqual(t(`"a\\"b" "x\\\\y" ''`), ['a"b', "x\\y", ""]);
	assert.deepEqual(t(`--k="v w"`), ["--k=v w"]);
	assert.equal(tokenize(`"open`).ok, false);
	assert.equal(tokenize(`a\\`).ok, false);
});

test("parse: flags, = form, block-write, errors", () => {
	const ok = parseScaffoldArgs(`qa --scope project --tools a,b --description="x y" --model m --skills s --extensions e --block-write 'src/**,docs/x/**' --force`);
	assert.ok(ok.ok, "parse failed");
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
	assert.ok(!unknown.ok, "expected parse failure");
	assert.match(unknown.error, /unknown flag --bogus/);
	assert.match(errorOf("qa --tools"), /--tools requires a value/);
	assert.match(errorOf("qa --tools --force"), /requires a value/);
	assert.match(errorOf("a b"), /extra argument/);
	assert.match(errorOf("a --scope nope"), /--scope/);
});

test("tool schema has exactly the ScaffoldInput fields and no path/dir field", async () => {
	await withHost(async ({ host }) => {
		const parameters: unknown = registeredTool(host, "scaffold_agent").parameters;
		assert.ok(isRecord(parameters) && isRecord(parameters["properties"]));
		const props = Object.keys(parameters["properties"]).sort();
		assert.deepEqual(props, ["depth", "description", "extensions", "force", "model", "name", "scope", "skills", "systemPrompt", "templateConfigs", "tools"]);
		assert.equal(props.some((p) => /path|dir|root/i.test(p)), false);
		assert.ok(host.state.commands["scaffold-agent"]);
	});
});

test("tool and command produce byte-identical files", async () => {
	let a: string[] = [];
	let b: string[] = [];
	await withHost(async ({ host, project, userDir }) => {
		const { ctx } = ctxWith(project);
		const out = await runScaffold(host, QA, ctx);
		assert.equal(out.isError, false, textOf(out));
		assert.match(textOf(out), /next session start/);
		a = snapshot(userDir);
	});
	await withHost(async ({ host, project, userDir }) => {
		const { ctx, calls } = ctxWith(project);
		await scaffoldCommand(host, QA_CMD, ctx);
		assert.equal(at(calls.notify, 0)[1], "info", at(calls.notify, 0)[0]);
		b = snapshot(userDir);
	});
	assert.equal(a.length, 2);
	assert.deepEqual(a, b);
});

test("command without UI writes the result to stdout on success and stderr on refusal", async () => {
	const out: string[] = [];
	const err: string[] = [];
	const o = process.stdout.write;
	const e = process.stderr.write;
	Reflect.set(process.stdout, "write", (s: string | Uint8Array): boolean => (out.push(String(s)), true));
	Reflect.set(process.stderr, "write", (s: string | Uint8Array): boolean => (err.push(String(s)), true));
	try {
		await withHost(async ({ host, project }) => {
			const { ctx } = ctxWith(project);
			await scaffoldCommand(host, QA_CMD, ctx);
			await scaffoldCommand(host, QA_CMD, ctx);
		});
	} finally {
		Reflect.set(process.stdout, "write", o);
		Reflect.set(process.stderr, "write", e);
	}
	assert.match(out.join(""), /scaffold-agent:/);
	assert.match(err.join(""), /scaffold-agent:/);
});

test("tool without force on existing agent fails without calling any ui", async () => {
	await withHost(async ({ host, project, userDir }) => {
		const { ctx, calls } = ctxWith(project, { hasUI: true });
		await runScaffold(host, QA, ctx);
		const before = snapshot(userDir);
		const out = await runScaffold(host, { ...QA, description: "other" }, ctx);
		assert.equal(out.isError, true);
		assert.match(textOf(out), /already exists.*force/);
		assert.deepEqual([calls.confirm.length, calls.input.length, calls.notify.length], [0, 0, 0]);
		assert.deepEqual(snapshot(userDir), before);
		const forced = await runScaffold(host, { ...QA, description: "other", force: true }, ctx);
		assert.equal(forced.isError, false);
	});
});

test("command asks confirm on existing agent and honours the answer", async () => {
	await withHost(async ({ host, project, userDir }) => {
		const first = ctxWith(project, { hasUI: true });
		await scaffoldCommand(host, QA_CMD, first.ctx);
		const before = snapshot(userDir);
		const no = ctxWith(project, { hasUI: true, confirmAnswer: false });
		await scaffoldCommand(host, `qa --description "changed"`, no.ctx);
		assert.equal(no.calls.confirm.length, 1);
		assert.equal(at(no.calls.notify, 0)[1], "error");
		assert.deepEqual(snapshot(userDir), before);
		const yes = ctxWith(project, { hasUI: true, confirmAnswer: true });
		await scaffoldCommand(host, `qa --description "changed"`, yes.ctx);
		assert.equal(yes.calls.confirm.length, 1);
		assert.equal(at(yes.calls.notify, 0)[1], "info");
		assert.match(fs.readFileSync(path.join(userDir, "qa", "AGENT.md"), "utf-8"), /changed/);
	});
});

test("command prompts for missing name/description; errors without UI; unknown flag errors", async () => {
	await withHost(async ({ host, project, userDir }) => {
		const ui = ctxWith(project, { hasUI: true, inputs: ["asked", "Asked desc"] });
		await scaffoldCommand(host, "", ui.ctx);
		assert.equal(ui.calls.input.length, 2);
		assert.match(fs.readFileSync(path.join(userDir, "asked", "AGENT.md"), "utf-8"), /Asked desc/);
		const noui = ctxWith(project);
		await scaffoldCommand(host, "x", noui.ctx);
		assert.equal(at(noui.calls.notify, 0)[1], "error");
		assert.match(at(noui.calls.notify, 0)[0], /missing --description/);
		assert.equal(fs.existsSync(path.join(userDir, "x")), false);
		const bad = ctxWith(project, { hasUI: true });
		await scaffoldCommand(host, "x --nope 1", bad.ctx);
		assert.match(at(bad.calls.notify, 0)[0], /unknown flag/);
		assert.equal(bad.calls.input.length, 0);
	});
});

test("project scope: refused without trust/UI, confirmed with UI, written under the project root", async () => {
	await withHost(async ({ host, project }) => {
		const target = path.join(project, ".pi", "agents");
		const input = { ...QA, scope: "project" } satisfies Partial<ScaffoldInput>;
		const untrusted = ctxWith(project, { trusted: false });
		const out = await runScaffold(host, input, untrusted.ctx);
		assert.equal(out.isError, true);
		assert.match(textOf(out), /always need user approval/);
		assert.equal(fs.existsSync(target), false);
		await scaffoldCommand(host, QA_CMD + " --scope project", untrusted.ctx);
		assert.equal(at(untrusted.calls.notify, 0)[1], "error");
		assert.equal(fs.existsSync(target), false);
		const denied = ctxWith(project, { trusted: false, hasUI: true, confirmAnswer: false });
		const d = await runScaffold(host, input, denied.ctx);
		assert.equal(d.isError, true);
		assert.equal(denied.calls.confirm.length, 1);
		assert.equal(fs.existsSync(target), false);
		const ok = ctxWith(project, { trusted: false, hasUI: true });
		const g = await runScaffold(host, input, ok.ctx);
		assert.equal(g.isError, false, textOf(g));
		assert.ok(fs.existsSync(path.join(target, "qa", "AGENT.md")));
	});
});

test("refused write+bash via the tool leaves no files and returns the shared message", async () => {
	await withHost(async ({ host, project, agentDir }) => {
		const { ctx } = ctxWith(project);
		const out = await runScaffold(host, { ...QA, tools: [...QA.tools, "bash"] }, ctx);
		assert.equal(out.isError, true);
		assert.match(textOf(out), /nothing was written/);
		assert.match(textOf(out), /write/);
		assert.match(textOf(out), /bash/);
		assert.equal(fs.existsSync(path.join(agentDir, "agents")), false);
	});
});

test("scaffolded qa agent is dispatchable through the fake-pi seam", async () => {
	const env = makeDispatchEnv("se-dispatch", { capture: "capture.log" });
	assert.ok(env.capture);
	const host = await load(env.agentDir, { [FAKE_PI_ENV.SCRIPT]: env.script, [FAKE_PI_ENV.CAPTURE]: env.capture });
	try {
		const { ctx } = ctxWith(env.project);
		const made = await runScaffold(host, QA, ctx);
		assert.equal(made.isError, false, textOf(made));
		assert.match(textOf(made), /scaffold_agent: created/);
		const out = await requireTool(host.state).execute("c", { tasks: [{ agent: "qa", task: "t" }] }, undefined, undefined, asToolContext(ctx));
		const caps = readCaptures(env.capture);
		assert.equal(caps.length, 1, textOf(out));
		const es = extensionArgs(at(caps, 0).argv);
		assert.ok(es.some((p) => p.endsWith("subagent-runtime.ts")));
		assert.equal(at(caps, 0).env["PI_SUBAGENT_DIR"], path.join(env.agentDir, "agents", "qa"));
	} finally {
		host.restore();
	}
});

test("tool project scope always confirms, even when trusted; refused without UI", async () => {
	await withHost(async ({ host, project }) => {
		const target = path.join(project, ".pi", "agents");
		const input = { ...QA, scope: "project" } satisfies Partial<ScaffoldInput>;
		const noui = ctxWith(project, { trusted: true, hasUI: false });
		const r = await runScaffold(host, input, noui.ctx);
		assert.equal(r.isError, true);
		assert.equal(fs.existsSync(target), false);
		const no = ctxWith(project, { trusted: true, hasUI: true, confirmAnswer: false });
		const n = await runScaffold(host, input, no.ctx);
		assert.equal(n.isError, true);
		assert.equal(no.calls.confirm.length, 1);
		assert.match(at(no.calls.confirm, 0)[1], /repo-controlled/);
		assert.match(at(no.calls.confirm, 0)[1], /gitignored/);
		assert.equal(fs.existsSync(target), false);
		const yes = ctxWith(project, { trusted: true, hasUI: true });
		const y = await runScaffold(host, input, yes.ctx);
		assert.equal(y.isError, false, textOf(y));
		assert.equal(yes.calls.confirm.length, 1);
		assert.ok(fs.existsSync(path.join(target, "qa", "AGENT.md")));
	});
});

test("command project scope: trusted proceeds without confirm; untrusted no UI refused", async () => {
	await withHost(async ({ host, project }) => {
		const target = path.join(project, ".pi", "agents");
		const bad = ctxWith(project, { trusted: false, hasUI: false });
		await scaffoldCommand(host, QA_CMD + " --scope project", bad.ctx);
		assert.equal(at(bad.calls.notify, 0)[1], "error");
		assert.equal(fs.existsSync(target), false);
		const good = ctxWith(project, { trusted: true, hasUI: false });
		await scaffoldCommand(host, QA_CMD + " --scope project", good.ctx);
		assert.equal(at(good.calls.notify, 0)[1], "info", at(good.calls.notify, 0)[0]);
		assert.equal(good.calls.confirm.length, 0);
		assert.ok(fs.existsSync(path.join(target, "qa", "AGENT.md")));
	});
});

test("symlinked .pi escaping the project is refused and nothing is written outside", async () => {
	await withHost(async ({ host, project }) => {
		const outside = mkTmpDir("se-outside-");
		fs.symlinkSync(outside, path.join(project, ".pi"));
		const { ctx } = ctxWith(project, { trusted: true, hasUI: true });
		const out = await runScaffold(host, { ...QA, scope: "project" }, ctx);
		assert.equal(out.isError, true);
		assert.match(textOf(out), /outside/);
		assert.deepEqual(fs.readdirSync(outside), []);
	});
});

test("symlinked user agents dir escaping the user root is refused", async () => {
	await withHost(async ({ host, project, agentDir }) => {
		const outside = mkTmpDir("se-outside-user-");
		fs.symlinkSync(outside, path.join(agentDir, "agents"));
		const { ctx } = ctxWith(project);
		const out = await runScaffold(host, QA, ctx);
		assert.equal(out.isError, true);
		assert.deepEqual(fs.readdirSync(outside), []);
	});
});

test("duplicate flags are rejected; usage mentions block-write comma separation", () => {
	const d = parseScaffoldArgs("qa --tools a --tools b");
	assert.ok(!d.ok, "expected parse failure");
	assert.match(d.error, /duplicate flag --tools/);
	assert.match(errorOf("qa --force --force"), /duplicate flag --force/);
	assert.match(errorOf("qa --bogus"), /comma-separated, no escaping/);
});

test("tool schema forbids additional properties; extra field is dropped by normalizeToolInput", async () => {
	await withHost(async ({ host, project, userDir }) => {
		const parameters: unknown = registeredTool(host, "scaffold_agent").parameters;
		assert.ok(isRecord(parameters));
		assert.equal(parameters["additionalProperties"], false);
		const withBogus = { ...QA, bogus: "x" };
		const n = normalizeToolInput(withBogus);
		assert.equal("bogus" in n, false);
		const { ctx } = ctxWith(project);
		const out = await runScaffold(host, withBogus, ctx);
		assert.equal(out.isError, false, textOf(out));
		assert.doesNotMatch(fs.readFileSync(path.join(userDir, "qa", "AGENT.md"), "utf-8"), /bogus/);
	});
});

test("tool force overwrite asks for confirmation when a UI exists; decline writes nothing", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "sc-force-"));
	try {
		await withEnv({ PI_CODING_AGENT_DIR: path.join(root, "pi") }, async () => {
			let asked = 0;
			const env: HostScaffoldEnv = {
				cwd: root,
				hasUI: true,
				isProjectTrusted: () => true,
				ui: {
					confirm: async () => {
						asked++;
						return false;
					},
				},
			};
			const params: Partial<ScaffoldInput> = { name: "a", scope: "user", description: "d", tools: ["read"] };
			assert.equal((await runScaffoldTool(params, env)).isError, false);
			const file = path.join(buildScaffoldContext(env).userAgentsDir, "a", "AGENT.md");
			const before = fs.readFileSync(file, "utf-8");
			const out = await runScaffoldTool({ ...params, description: "changed", force: true }, env);
			assert.equal(asked, 1);
			assert.equal(out.isError, true);
			assert.equal(fs.readFileSync(file, "utf-8"), before);
			const noUi = await runScaffoldTool({ ...params, description: "changed", force: true }, { ...env, hasUI: false });
			assert.equal(noUi.isError, false);
		});
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
