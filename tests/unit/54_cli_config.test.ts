import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as cli from "../../extensions/subagent/cli/config.ts";
import { invalidJson, isRawJson, type RawJson } from "../support/agents.ts";
import { mkTmpDir } from "../support/paths.ts";
import type { CliConfig as CliConfigInput, CliSubcommand } from "../support/types.ts";
const tmp = mkTmpDir("cli-");

const prog = path.join(tmp, "jira");
fs.writeFileSync(prog, "#!/bin/true\n");
fs.chmodSync(prog, 0o755);
const plain = path.join(tmp, "plain");
fs.writeFileSync(plain, "x");
fs.chmodSync(plain, 0o644);
const shLink = path.join(tmp, "harmless");
fs.symlinkSync("/bin/sh", shLink);
const py = path.join(tmp, "python3.12");
fs.writeFileSync(py, "#!/bin/true\n");
fs.chmodSync(py, 0o755);

function good(): CliConfigInput {
	return {
		binary: prog,
		subcommands: {
			"issue view": { flags: { "--plain": "boolean", "--comments": "value" }, positionals: { min: 1, max: 1 } },
			"issue list": { flags: { "-q": "value" }, positionals: { min: 0, max: 0 } },
		},
	} satisfies CliConfigInput;
}
function subOf(config: CliConfigInput, name: string): CliSubcommand {
	const sub = config.subcommands[name];
	assert.ok(sub, `subcommand ${name}`);
	return sub;
}
const ctx = (over: Partial<cli.CliValidationContext> = {}): cli.CliValidationContext => ({
	agentTools: ["jira", "read"],
	templateNames: ["write"],
	knownExtensionTools: { fff: ["fffgrep"] },
	...over,
});
const run = (data: CliConfigInput | RawJson, over: Partial<cli.CliValidationContext> = {}, file = "/a/tools/jira.cli.json"): cli.CliValidationResult =>
	cli.validateCliConfig(file, isRawJson(data) ? data.value : data, ctx(over));
const errs = (data: CliConfigInput | RawJson, over?: Partial<cli.CliValidationContext>, file?: string): string => run(data, over, file).errors.join("\n");
function manySubcommands(): Record<string, CliSubcommand> {
	const subs: Record<string, CliSubcommand> = {};
	for (let i = 0; i < 80; i++) subs[`sub${i}`] = { flags: { "--flag": "boolean" } };
	return subs;
}

test("valid config passes with defaults and prompt", () => {
	const r = run(good());
	assert.deepEqual(r.errors, []);
	assert.deepEqual(r.limits, { timeoutMs: 60000, maxOutputBytes: 65536, killGraceMs: 5000, timeoutSlackMs: 5000 });
	assert.equal(r.realpath, fs.realpathSync(prog));
	assert.ok(r.prompt);
	assert.ok(r.prompt.length <= 2000);
});

test("strict schema: unknown keys at every level, with did-you-mean", () => {
	assert.match(errs(invalidJson({ ...good(), binry: 1 })), /unrecognized key "binry"/);
	assert.match(errs(invalidJson({ ...good(), timeoutMss: 5 })), /unrecognized key "timeoutMss"/);
	const g = good();
	Object.assign(subOf(g, "issue view"), { extra: 1 });
	assert.match(errs(invalidJson(g)), /unrecognized key "subcommands.issue view.extra"/);
	const h = good();
	const hp = subOf(h, "issue view").positionals;
	assert.ok(hp);
	Object.assign(hp, { maxx: 1 });
	assert.match(errs(invalidJson(h)), /unrecognized key "subcommands.issue view.positionals.maxx"/);
	const d = { binary: prog, subcommands: { a: { flags: {}, positionals: { min: 0, max: 1 } } }, subcommand: {} };
	assert.match(errs(invalidJson(d)), /did you mean "subcommands"/);
	assert.match(errs(invalidJson({ ...good(), passEnv: [] })), /unrecognized key "passEnv"/);
});

test("file name is named in errors; non-object and missing binary rejected", () => {
	assert.match(errs(invalidJson("x")), /jira\.cli\.json/);
	assert.match(errs(invalidJson({ subcommands: good().subcommands })), /missing required key "binary"/);
});

test("unbounded grammar rejected", () => {
	assert.match(errs({ binary: prog, subcommands: {} }), /subcommands.*at least one/);
	for (const key of ["*", "is[sue]", "a?b", "a|b", "a;b", "$(x)", "a  b", "../x", "a b "]) {
		assert.match(errs({ binary: prog, subcommands: { [key]: {} } }), /plain tokens/, key);
	}
	for (const flag of ["*", "--a*", "--", "-", "--a b", "a", "--a=b"]) {
		assert.match(errs({ binary: prog, subcommands: { x: { flags: { [flag]: "boolean" } } } }), /plain flag name/, flag);
	}
	const badType = run(invalidJson({ binary: prog, subcommands: { x: { flags: { "--a": "string" } } } }));
	assert.notEqual(badType.errors.length, 0);
	assert.equal(badType.config, undefined);
	assert.match(badType.errors.join("\n"), /"string"|boolean|value/);
	const over = errs({ binary: prog, subcommands: { x: { positionals: { min: 0, max: 33 } } } });
	assert.match(over, /33|maximum|32/);
	assert.match(errs({ binary: prog, subcommands: { x: { positionals: { min: 3, max: 2 } } } }), /min not greater than max/);
	assert.deepEqual(run({ binary: prog, subcommands: { "": {} } }).errors, []);
	assert.deepEqual(run({ binary: prog, subcommands: { x: { positionals: { min: 0, max: 32 } } } }).errors, []);
});

test("limit bounds: out of range refused, never clamped", () => {
	const limitCases = [
		["timeoutMs", [0, 300001, 1.5], 300000],
		["maxOutputBytes", [0, 1048577], 1048576],
		["killGraceMs", [999, 30001], 30000],
		["timeoutSlackMs", [999, 60001], 60000],
	] as const satisfies readonly (readonly [keyof cli.CliLimits, readonly number[], number])[];
	for (const [k, bad, okv] of limitCases) {
		for (const v of bad) assert.ok(errs(invalidJson({ ...good(), [k]: v })).includes(k), `${k}=${v}`);
		assert.deepEqual(run({ ...good(), [k]: okv }).errors, [], k);
	}
	assert.deepEqual(cli.effectiveLimits({ timeoutMs: 10 }), { timeoutMs: 10, maxOutputBytes: 65536, killGraceMs: 5000, timeoutSlackMs: 5000 });
});

test("timeout margin is strict and parent-side only", () => {
	assert.deepEqual(run(good(), { toolIdleMs: 70001 }).errors, []);
	assert.match(errs(good(), { toolIdleMs: 70000 }), /strictly less than.*toolIdleMs.*70000/);
	assert.match(errs(good(), { toolIdleMs: 30000 }), /60000 \+ 5000 \+ 5000 = 70000/);
	assert.deepEqual(run(good(), {}).errors, []);
	assert.deepEqual(run({ ...good(), timeoutMs: 1000, killGraceMs: 1000, timeoutSlackMs: 1000 }, { toolIdleMs: 3001 }).errors, []);
	assert.notEqual(run({ ...good(), timeoutMs: 1000, killGraceMs: 1000, timeoutSlackMs: 1000 }, { toolIdleMs: 3000 }).errors.length, 0);
});

test("binary checks", () => {
	assert.match(errs({ ...good(), binary: "jira" }), /absolute path/);
	assert.match(errs({ ...good(), binary: path.join(tmp, "nope") }), /existing file/);
	const missing = errs({ ...good(), binary: path.join(tmp, "nope") });
	assert.match(missing, /found "[^"]*nope" \(ENOENT[^"]*\)/);
	assert.doesNotMatch(missing, /nope \(/);
	assert.match(errs({ ...good(), binary: tmp }), /regular file/);
	assert.match(errs({ ...good(), binary: plain }), /executable/);
	assert.match(errs({ ...good(), binary: shLink }), /interpreter denylist/);
	assert.match(errs({ ...good(), binary: py }), /interpreter denylist/);
	assert.deepEqual(run(good(), { checkBinary: false }).errors, []);
});

test("binary that is a symlink to a directory or non-executable file", () => {
	const dl = path.join(tmp, "dirlink");
	fs.symlinkSync(tmp, dl);
	assert.match(errs({ ...good(), binary: dl }), /regular file/);
	const fl = path.join(tmp, "filelink");
	fs.symlinkSync(plain, fl);
	assert.match(errs({ ...good(), binary: fl }), /not executable/);
});

test("errors from several categories are reported together", () => {
	const m = errs({ binary: "rel", subcommands: { "a*": { positionals: { min: 3, max: 2 } } } }, { agentTools: ["read"], toolIdleMs: 10 });
	for (const re of [/listed in tools/, /plain tokens/, /min not greater than max/, /strictly less than/, /absolute path/]) assert.match(m, re);
});

test("schema error and name error are both surfaced", () => {
	const m = errs(invalidJson({ ...good(), binry: 1 }), { agentTools: ["read"] });
	assert.match(m, /unrecognized key "binry"/);
	assert.match(m, /listed in tools/);
});

test("overflow is reported alongside other errors", () => {
	const subs = manySubcommands();
	const r = run({ binary: "rel", subcommands: subs });
	const m = r.errors.join("\n");
	assert.match(m, /absolute path/);
	assert.match(m, /at most 2000 characters/);
	assert.equal(r.prompt, undefined);
});

test("whitespace-only description is treated as absent; empty path rendered", () => {
	const base = cli.buildPromptContribution("jira", good());
	const ws = cli.buildPromptContribution("jira", { ...good(), description: "   \n " });
	assert.equal(ws.description, base.description);
	assert.ok(!ws.description.startsWith(" "));
	const e = cli.buildPromptContribution("jira", { binary: prog, subcommands: { "": {} } });
	assert.match(e.description, /\(no subcommand\); positionals: 0/);
});

test("interpreter matching", () => {
	for (const n of ["sh", "bash-5", "python", "python3.12", "pythonw", "Python3.EXE", "node20", "pwsh.exe", "CMD.EXE", "Bash", "nodejs", "busybox", "bun", "deno", "tclsh8.6", "expect", "wish"]) {
		assert.equal(cli.isInterpreterBinary("/usr/bin/" + n), true, n);
	}
	for (const n of ["jira", "git", "shellcheck", "bashful", "nodemon", "envsubst", "bunyan", "denoise", "wishlist", "expectations"]) {
		assert.equal(cli.isInterpreterBinary("/usr/bin/" + n), false, n);
	}
});

test("tool-name rules", () => {
	assert.match(errs(good(), { agentTools: ["read"] }), /listed in tools/);
	for (const t of ["read", "bash", "write", "subagent", "scaffold_agent", "fffgrep", "cli", "edit", "tool_search"]) {
		const r = run(good(), { agentTools: [t], templateNames: ["write"] }, `/a/tools/${t}.cli.json`);
		assert.match(r.errors.join("\n"), /not (a pi built-in|a template name|a reserved extension tool|a knownExtensionTools name)/, t);
	}
	assert.match(errs(good(), { knownExtensionTools: { x: ["JIRA"] } }), /knownExtensionTools name/);
	assert.match(errs(good(), {}, "/a/tools/Jira.cli.json"), /file name/);
	assert.match(errs(good(), {}, "/a/tools/jira.config.json"), /file name/);
	assert.match(errs(good(), {}, "/a/tools/.cli.json"), /file name/);
	assert.equal(cli.cliToolNameFromFile("jira.cli.json"), "jira");
	assert.equal(cli.cliToolNameFromFile("a/jira.cli.json"), undefined);
});

test("prompt contribution: deterministic, names tool, bounded, never truncated", () => {
	const a = cli.buildPromptContribution("jira", good());
	const reordered: CliConfigInput = {
		subcommands: { "issue list": subOf(good(), "issue list"), "issue view": subOf(good(), "issue view") },
		binary: prog,
	};
	assert.deepEqual(cli.buildPromptContribution("jira", reordered), a);
	assert.match(a.description, /issue view/);
	assert.match(a.description, /issue list/);
	assert.ok(a.promptGuidelines.length > 0);
	for (const g of a.promptGuidelines) assert.ok(g.includes("jira"));
	assert.ok(a.promptSnippet.includes("jira"));
	const withDesc = cli.buildPromptContribution("jira", { ...good(), description: "Read Jira issues." });
	assert.ok(withDesc.description.includes("Read Jira issues."));
	assert.equal(withDesc.length, withDesc.description.length + withDesc.promptSnippet.length + withDesc.promptGuidelines.reduce((n, g) => n + g.length, 0));
	assert.ok(withDesc.length > a.length);

	const subs = manySubcommands();
	const big = errs({ binary: prog, subcommands: subs });
	assert.match(big, /at most 2000 characters/);
	assert.equal(run({ binary: prog, subcommands: subs }).prompt, undefined);
	const longDesc = errs({ ...good(), description: "x".repeat(2000) });
	assert.match(longDesc, /at most 2000 characters/);
});

test("error shape names file and field with expected vs found", () => {
	const m = errs({ ...good(), binary: "rel/jira" });
	assert.match(m, /jira\.cli\.json: field "binary": expected .*; found "rel\/jira"/);
});

test("subcommand path depth is capped at three tokens", () => {
	assert.equal(cli.MAX_SUBCOMMAND_DEPTH, 3);
	const g = good();
	g.subcommands["a b c"] = { positionals: { min: 0, max: 0 } };
	assert.deepEqual(run(g).errors, []);
	g.subcommands["a b c d"] = { positionals: { min: 0, max: 0 } };
	const e = errs(g);
	assert.match(e, /jira\.cli\.json/);
	assert.match(e, /subcommands\.a b c d/);
	assert.match(e, /at most 3 tokens/);
	assert.match(e, /4 tokens/);
});
