import test from "node:test";
import assert from "node:assert/strict";
import * as m from "../../extensions/subagent/cli/matcher.ts";
import type { CliConfig, CliSubcommand, MatchResult } from "../support/types.ts";

type MatcherConfig = Pick<CliConfig, "subcommands">;
type Accepted = Extract<MatchResult, { ok: true }>;
type Rejected = Extract<MatchResult, { ok: false }>;

type MatcherCase =
	| { readonly outcome: "ok"; readonly args: readonly string[]; readonly config?: MatcherConfig; readonly subcommand?: string; readonly argv?: readonly string[] }
	| { readonly outcome: "reject"; readonly args: readonly string[]; readonly token: string; readonly config?: MatcherConfig; readonly reason?: string | RegExp };

const asUntypedArgs = (v: unknown): Parameters<typeof m.matchArgv>[1] => v as Parameters<typeof m.matchArgv>[1];

const cfg = {
	subcommands: {
		"issue": { flags: { "--all": "boolean" }, positionals: { min: 0, max: 1 } },
		"issue view": {
			flags: { "--plain": "boolean", "--comments": "value", "-q": "value" },
			positionals: { min: 1, max: 2 },
			endOfOptions: true,
		},
		"strict": { positionals: { min: 1, max: 1 } },
		"": { flags: { "--version": "boolean" } },
	},
} as const satisfies MatcherConfig;
const noEmpty = { subcommands: { "issue view": cfg.subcommands["issue view"], strict: cfg.subcommands.strict } } as const satisfies MatcherConfig;

function accepted(r: MatchResult): Accepted {
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.ok(r.ok);
	return r;
}
function rejected(r: MatchResult, args: unknown, token: string): Rejected {
	assert.equal(r.ok, false, `expected rejection of ${JSON.stringify(args)}`);
	assert.ok(!r.ok);
	assert.equal(r.token, token);
	return r;
}
const ok = (args: readonly string[], c: MatcherConfig = cfg): Accepted => accepted(m.matchArgv(c, args));
const bad = (args: readonly string[], token: string, c: MatcherConfig = cfg): Rejected => rejected(m.matchArgv(c, args), args, token);
const badLoose = (args: unknown, token: string, c: MatcherConfig = cfg): Rejected => rejected(m.matchArgv(c, asUntypedArgs(args)), args, token);

function check(c: MatcherCase): void {
	const config = c.config ?? cfg;
	if (c.outcome === "ok") {
		const r = ok(c.args, config);
		if (c.subcommand !== undefined) assert.equal(r.subcommand, c.subcommand);
		if (c.argv !== undefined) assert.deepEqual(r.argv, c.argv);
		return;
	}
	const r = bad(c.args, c.token, config);
	if (typeof c.reason === "string") assert.equal(r.reason, c.reason);
	else if (c.reason !== undefined) assert.match(r.reason, c.reason);
}

test("longest subcommand path wins and argv is returned verbatim", () => {
	assert.equal(ok(["issue", "view", "ABC-1"]).subcommand, "issue view");
	assert.equal(ok(["issue", "ABC-1"]).subcommand, "issue");
	assert.deepEqual(ok(["issue", "view", "ABC-1"]).argv, ["issue", "view", "ABC-1"]);
});

test("empty path only if declared", () => {
	assert.equal(ok(["--version"]).subcommand, "");
	assert.equal(ok([]).subcommand, "");
	const r = bad([], "(no arguments)", noEmpty);
	assert.match(r.reason, /issue view, strict/);
});

test("no matching subcommand rejects the first token and lists allowed paths", () => {
	const r = bad(["pr", "list"], "pr", noEmpty);
	assert.match(r.reason, /allowed subcommands: issue view, strict/);
	bad(["view"], "view", noEmpty);
});

test("flags are exact-match only", () => {
	bad(["issue", "view", "--plai", "x"], "--plai");
	bad(["issue", "view", "--PLAIN", "x"], "--PLAIN");
	bad(["strict", "x", "-v"], "-v");
	const r = bad(["issue", "view", "--nope", "x"], "--nope");
	assert.match(r.reason, /--comments/);
	ok(["issue", "view", "--plain", "x"]);
});

test("inherited object keys are not flags", () => {
	bad(["strict", "--constructor", "x"], "--constructor");
	bad(["strict", "--__proto__", "x"], "--__proto__");
});

test("inline =value only for declared value flags", () => {
	ok(["issue", "view", "--comments=5", "x"]);
	ok(["issue", "view", "-q=abc", "x"]);
	assert.match(bad(["issue", "view", "--plain=1", "x"], "--plain=1").reason, /takes no value/);
	bad(["issue", "view", "--other=1", "x"], "--other=1");
});

test("inline value beginning with a dash is rejected with the whole token", () => {
	const cases = [
		[["issue", "view", "--comments=-5", "x"], "--comments=-5", "--comments"],
		[["issue", "view", "-q=-x", "x"], "-q=-x", "-q"],
		[["issue", "view", "--comments=--", "x"], "--comments=--", "--comments"],
	] as const satisfies readonly (readonly [readonly string[], string, string])[];
	for (const [args, token, name] of cases) {
		check({ outcome: "reject", args, token, reason: `value for ${name} must not begin with "-"` });
	}
});

test("empty inline value is rejected with name= as the token", () => {
	assert.equal(bad(["issue", "view", "-q=", "x"], "-q=").reason, "value for -q must not be empty");
	assert.equal(bad(["issue", "view", "--comments=", "x"], "--comments=").reason, "value for --comments must not be empty");
});

test("value flags consume the next token; dash-leading value rejected", () => {
	const r = ok(["issue", "view", "--comments", "5", "x"]);
	assert.equal(r.subcommand, "issue view");
	bad(["issue", "view", "x", "--comments", "--plain"], "--plain");
	bad(["issue", "view", "x", "-q", "-"], "-");
	bad(["issue", "view", "--comments", "-x", "y"], "-x");
	bad(["issue", "view", "--comments", "--", "x"], "--");
	assert.match(bad(["issue", "view", "x", "--comments"], "--comments").reason, /requires a value/);
});

test("separate empty-string value token is accepted", () => {
	ok(["issue", "view", "--comments", "", "x"]);
	ok(["issue", "view", "-q", "", "x"]);
});

test("value consumed by a flag is not counted as a positional", () => {
	bad(["issue", "view", "a", "b", "--comments", "5", "c"], "c");
});

test("positionals counted against min and max", () => {
	bad(["issue", "view"], "(end of arguments)");
	bad(["issue", "view", "a", "b", "c"], "c");
	ok(["issue", "view", "a", "b"]);
	bad(["strict"], "(end of arguments)", noEmpty);
	assert.match(bad(["strict", "a", "b"], "b", noEmpty).reason, /allowed: 1/);
});

test("subcommand without positionals declared allows none", () => {
	bad(["--version", "x"], "x");
});

test("a lone dash is a rejected flag, not a positional", () => {
	bad(["strict", "-"], "-");
});

test("bare -- rejected unless end-of-options declared", () => {
	bad(["strict", "--", "x"], "--", noEmpty);
	const r = ok(["issue", "view", "--", "--plain", "-x"]);
	assert.equal(r.subcommand, "issue view");
	bad(["issue", "view", "--", "a", "b", "c"], "c");
	bad(["issue", "view", "--"], "(end of arguments)");
});

test("NUL and oversized tokens rejected", () => {
	bad(["strict", "a\0b"], "a\0b");
	const big = "x".repeat(4097);
	bad(["strict", big], big);
	ok(["strict", "x".repeat(4096)], noEmpty);
	const multi = "é".repeat(2049);
	bad(["strict", multi], multi);
	assert.match(m.describeMatchFailure(bad(["strict", "a\0b"], "a\0b")), /\\0/);
});

test("argument count bounded", () => {
	const args = ["issue", "view", ...Array<string>(m.MAX_ARGS).fill("--plain")];
	const r = bad(args, "--plain");
	assert.match(r.reason, /too many arguments/);
	const fine = ["issue", "view", "a", ...Array<string>(10).fill("--plain")];
	ok(fine);
});

test("non-string tokens and non-array args rejected", () => {
	badLoose(["strict", 5], "5");
	badLoose("strict a", "strict a");
});

test("shell metacharacters, substitutions and assignments are literal positionals", () => {
	for (const t of ["a;b", "$(id)", "FOO=bar", "> out"]) {
		check({ outcome: "ok", args: ["strict", t], config: noEmpty, argv: ["strict", t] });
	}
});

test("absolute path or assignment in place of a subcommand is rejected", () => {
	const cases = [
		{ outcome: "reject", args: ["/bin/sh", "-c", "id"], token: "/bin/sh", config: noEmpty },
		{ outcome: "reject", args: ["FOO=bar", "strict", "x"], token: "FOO=bar", config: noEmpty },
		{ outcome: "reject", args: [";", "strict", "x"], token: ";", config: noEmpty },
		{ outcome: "reject", args: ["$(id)"], token: "$(id)", config: noEmpty },
	] as const satisfies readonly MatcherCase[];
	for (const c of cases) check(c);
});

test("metacharacters in flag position are rejected, not passed through", () => {
	const cases = [
		{ outcome: "reject", args: ["strict", "-c", "id"], token: "-c" },
		{ outcome: "reject", args: ["strict", "--exec=id", "x"], token: "--exec=id" },
		{ outcome: "reject", args: ["strict", "--$(id)", "x"], token: "--$(id)" },
	] as const satisfies readonly MatcherCase[];
	for (const c of cases) check(c);
});

test("empty-path subcommand turns a stray token into a positional only if declared", () => {
	const c = { subcommands: { "": { positionals: { min: 0, max: 1 } } } } as const satisfies MatcherConfig;
	const r = ok(["/bin/sh"], c);
	assert.deepEqual(r.argv, ["/bin/sh"]);
	bad(["/bin/sh", "x"], "x", c);
});

test("exact MAX_ARGS boundary", () => {
	const c = { subcommands: { "": { flags: { "--v": "boolean" } } } } as const satisfies MatcherConfig;
	ok(Array<string>(m.MAX_ARGS).fill("--v"), c);
	const r = bad(Array<string>(m.MAX_ARGS + 1).fill("--v"), "--v", c);
	assert.match(r.reason, /too many arguments/);
});

test("repeated flags are accepted", () => {
	ok(["issue", "view", "--plain", "--plain", "--comments", "1", "--comments", "2", "x"]);
});

test("__proto__ and inherited names are not subcommands", () => {
	bad(["__proto__"], "__proto__", noEmpty);
	bad(["constructor"], "constructor", noEmpty);
	const protoSubs: Record<string, CliSubcommand> = {};
	Object.defineProperty(protoSubs, "__proto__", { value: { positionals: { min: 0, max: 0 } }, enumerable: true, writable: true, configurable: true });
	const parsed: MatcherConfig = { subcommands: protoSubs };
	assert.equal(m.matchArgv(parsed, ["toString"]).ok, false);
	assert.doesNotThrow(() => m.matchArgv(parsed, ["__proto__"]));
	assert.doesNotThrow(() => m.matchArgv(parsed, []));
});

test("unicode lookalike dash is a literal positional", () => {
	for (const t of ["\u2013v", "\u2212x", "\u2010x"]) {
		assert.deepEqual(ok(["strict", t], noEmpty).argv, ["strict", t]);
	}
});

test("input array is not mutated and result argv is a copy", () => {
	const args = ["issue", "view", "--comments", "5", "x"];
	const copy = [...args];
	const r = ok(args);
	assert.deepEqual(args, copy);
	assert.notEqual(r.argv, args);
	assert.equal(Object.isFrozen(args), false);
	ok(Object.freeze([...args]));
});

test("non-string tokens are rejected without throwing", () => {
	const hostile: unknown = { toString() { throw new Error("boom"); } };
	const bare: unknown = Object.create(null);
	const tokens: readonly unknown[] = [hostile, bare, Symbol("s"), null, undefined, 1n, () => 1, {}, []];
	for (const t of tokens) {
		let r: MatchResult | undefined;
		assert.doesNotThrow(() => { r = m.matchArgv(noEmpty, asUntypedArgs(["strict", t])); });
		assert.ok(r);
		assert.equal(r.ok, false);
		assert.ok(!r.ok);
		assert.equal(typeof r.token, "string");
		const failure = r;
		assert.doesNotThrow(() => m.describeMatchFailure(failure));
	}
	assert.doesNotThrow(() => m.matchArgv(noEmpty, asUntypedArgs(Symbol("x"))));
	const over: readonly unknown[] = [...Array<string>(m.MAX_ARGS).fill("a"), hostile];
	assert.doesNotThrow(() => m.matchArgv(noEmpty, asUntypedArgs(over)));
});
