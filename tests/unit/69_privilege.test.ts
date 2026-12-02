import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { CLI_DEFAULTS } from "../../extensions/subagent/cli/config.ts";
import { checkPrivilege, renderPrivilegeRefusal, type PrivilegeViolation } from "../../extensions/subagent/policy/privilege.ts";
import { effectiveModel } from "../../extensions/subagent/run/effective-model.ts";
import { assessPrivilege } from "../../extensions/subagent/run/privilege-edge.ts";
import type { RestrictionProfile } from "../../extensions/subagent/shared/nesting.ts";
import { at } from "../support/at.ts";
import { mkTmpDir } from "../support/paths.ts";
import type { CliConfig } from "../support/types.ts";

const BIN = process.execPath;

function cli(over: Partial<CliConfig> = {}): CliConfig {
	return {
		binary: BIN,
		subcommands: {
			"": { flags: { "--plain": "boolean", "--name": "value" }, positionals: { min: 1, max: 4 }, endOfOptions: true },
			"pr list": { flags: { "--state": "value" }, positionals: { min: 0, max: 2 } },
		},
		...over,
	};
}

function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null) {
		for (const inner of Object.values(value)) deepFreeze(inner);
		Object.freeze(value);
	}
	return value;
}

function profile(over: Partial<RestrictionProfile> = {}): RestrictionProfile {
	return { tools: ["read", "write", "jira", "subagent"], blockedSets: { write: ["src/**", "dist/**"] }, cliConfigs: { jira: cli() }, skills: ["a", "b"], extensions: ["e1"], model: "p/m", ...over };
}

const PARENT = deepFreeze(profile());

function violations(child: Partial<RestrictionProfile>, parent: RestrictionProfile | null = PARENT): readonly PrivilegeViolation[] {
	return assessPrivilege("kid", parent, profile(child));
}

function kinds(child: Partial<RestrictionProfile>, parent: RestrictionProfile | null = PARENT): string[] {
	return violations(child, parent).map((v) => v.kind);
}

function withCli(config: unknown): Partial<RestrictionProfile> {
	return { cliConfigs: { jira: config } };
}

const sub = (name: string, def: NonNullable<CliConfig["subcommands"][string]>): Partial<RestrictionProfile> => withCli(cli({ subcommands: { ...cli().subcommands, [name]: def } }));
const only = (name: string, def: NonNullable<CliConfig["subcommands"][string]>): Partial<RestrictionProfile> => withCli(cli({ subcommands: { [name]: def } }));
const parsed = (json: string): unknown => JSON.parse(json);

test("accepted: identical, stricter on every dimension, and the dispatcher tool aside", () => {
	assert.deepEqual(kinds({}), []);
	assert.deepEqual(
		kinds({
			tools: ["read", "write", "jira"],
			blockedSets: { write: ["dist/**", "src/**", "extra/**"] },
			cliConfigs: { jira: cli({ timeoutMs: 1000, subcommands: { "": { flags: { "--plain": "boolean" }, positionals: { min: 2, max: 3 } } } }) },
			skills: ["a"],
			extensions: [],
		}),
		[],
	);
	assert.deepEqual(kinds({ tools: ["read"], blockedSets: {}, cliConfigs: {} }), []);
	assert.deepEqual(kinds({ tools: ["read", "subagent"] }, profile({ tools: ["read"] })), []);
});

test("unrestricted parent tool allows any child setting; an absent or empty parent blocked set needs nothing", () => {
	const parent = profile({ blockedSets: { write: [] }, cliConfigs: {} });
	assert.deepEqual(kinds({ blockedSets: {}, cliConfigs: {}, tools: ["read", "write"] }, parent), []);
	assert.deepEqual(kinds({ blockedSets: { write: ["whatever/**"] }, tools: ["write"] }, profile({ blockedSets: {} })), []);
});

test("tools: a tool the parent lacks is refused", () => {
	assert.deepEqual(kinds({ tools: ["read", "bash"] }), ["tool-not-held"]);
});

test("restricted writes: a missing restriction and an equivalent literal-different pattern are refused", () => {
	assert.deepEqual(kinds({ blockedSets: {} }), ["blocked-pattern-missing", "blocked-pattern-missing"]);
	const v = violations({ blockedSets: { write: ["./src/**", "dist/**"] } });
	assert.deepEqual(v.map((x) => x.kind), ["blocked-pattern-missing"]);
	assert.equal(v[0]?.kind === "blocked-pattern-missing" ? v[0].pattern : "", "src/**");
});

test("CLI: missing restriction on either side and unusable configs are refused, one side at a time without a cascade", () => {
	assert.deepEqual(violations({ cliConfigs: {} }), [{ agent: "kid", kind: "cli-restriction-mismatch", tool: "jira", side: "child" }]);
	assert.deepEqual(violations({}, profile({ cliConfigs: {} })), [{ agent: "kid", kind: "cli-restriction-mismatch", tool: "jira", side: "parent" }]);
	assert.deepEqual(violations(withCli({ binary: 5 })), [{ agent: "kid", kind: "cli-config-unusable", tool: "jira", side: "child" }]);
	assert.deepEqual(violations({}, profile({ cliConfigs: { jira: "garbage" } })), [{ agent: "kid", kind: "cli-config-unusable", tool: "jira", side: "parent" }]);
	assert.deepEqual(violations(withCli(5), profile({ cliConfigs: { jira: "garbage" } })).map((v) => (v.kind === "cli-config-unusable" ? v.side : v.kind)), ["parent", "child"]);
});

test("CLI grammar subset: subcommand, flag, flag type, positionals, end-of-options", () => {
	const flags = { "--plain": "boolean", "--name": "value" } as const;
	const cases: Array<[string, Partial<RestrictionProfile>, string[]]> = [
		["subcommand missing from parent", sub("pr merge", { positionals: { min: 0, max: 1 } }), ["cli-subcommand"]],
		["subcommand path is literal", only("pr", { positionals: { min: 1, max: 1 } }), ["cli-subcommand"]],
		["extra flag", only("", { flags: { ...flags, "--force": "boolean" }, positionals: { min: 1, max: 4 }, endOfOptions: true }), ["cli-flag"]],
		["flag type differs", only("", { flags: { "--plain": "value" }, positionals: { min: 1, max: 4 } }), ["cli-flag"]],
		["wider max", only("", { positionals: { min: 1, max: 5 } }), ["cli-positionals"]],
		["lower min", only("", { positionals: { min: 0, max: 4 } }), ["cli-positionals"]],
		["absent positionals means 0-0, below the parent's min", only("", {}), ["cli-positionals"]],
		["end of options not allowed by parent", only("pr list", { flags: { "--state": "value" }, positionals: { min: 0, max: 2 }, endOfOptions: true }), ["cli-end-of-options"]],
		["inverted positionals (min > max) are an invalid grammar", only("", { positionals: { min: 3, max: 2 } }), ["cli-config-unusable"]],
	];
	for (const [name, child, expected] of cases) assert.deepEqual(kinds(child), expected, name);
	assert.deepEqual(kinds(only("pr list", { positionals: { min: 1, max: 2 } })), []);
});

test("CLI prototype keys are plain names: a subcommand or flag named like an Object member is not inherited from the parent", () => {
	const base = `"binary": ${JSON.stringify(BIN)}`;
	const plain = `{"flags": {"--ok": "boolean"}, "positionals": {"min": 0, "max": 1}}`;
	const parentCli = parsed(`{${base}, "subcommands": {"": ${plain}}}`);
	const parent = profile({ cliConfigs: { jira: parentCli } });
	assert.deepEqual(kinds(withCli(parentCli), parent), []);
	for (const key of ["__proto__", "constructor", "toString"]) {
		const child = parsed(`{${base}, "subcommands": {"": ${plain}, ${JSON.stringify(key)}: {"positionals": {"min": 0, "max": 1}}}}`);
		assert.deepEqual(violations(withCli(child), parent).map((v) => (v.kind === "cli-subcommand" ? v.subcommand : v.kind)), [key], key);
		const flagged = parsed(`{${base}, "subcommands": {"": {"flags": {${JSON.stringify(key)}: "boolean"}, "positionals": {"min": 0, "max": 1}}}}`);
		assert.deepEqual(violations(withCli(flagged), parent).map((v) => v.kind), ["cli-flag"], key);
	}
});

test("prototype-named tools: held, blocked-set and CLI lookups only see own keys", () => {
	for (const tool of ["__proto__", "constructor", "toString"]) {
		assert.deepEqual(kinds({ tools: ["read", tool] }), ["tool-not-held"], tool);
		const parent = profile({ tools: ["read", tool], blockedSets: parsed(`{${JSON.stringify(tool)}: ["x/**"]}`) as RestrictionProfile["blockedSets"], cliConfigs: {} });
		assert.deepEqual(kinds({ tools: [tool], blockedSets: {}, cliConfigs: {} }, parent), ["blocked-pattern-missing"], tool);
		assert.deepEqual(kinds({ tools: [tool], blockedSets: {}, cliConfigs: {} }, profile({ tools: ["read", tool], blockedSets: {}, cliConfigs: {} })), [], tool);
	}
});

test("CLI binary: resolved paths are compared, a symlink to the same file passes, anything unresolved is refused on its own side", () => {
	const dir = fs.realpathSync(mkTmpDir("priv-bin-"));
	const link = path.join(dir, "link");
	fs.symlinkSync(BIN, link);
	const other = path.join(dir, "other");
	fs.copyFileSync(BIN, other);
	assert.deepEqual(kinds(withCli(cli({ binary: link }))), []);
	assert.deepEqual(kinds({}, profile({ cliConfigs: { jira: cli({ binary: link }) } })), []);
	assert.deepEqual(kinds(withCli(cli({ binary: other }))), ["cli-binary"]);
	const side = (v: PrivilegeViolation): string => (v.kind === "cli-binary-unresolved" ? v.side : v.kind);
	for (const unresolved of ["jira", "./jira", path.join(dir, "missing")]) {
		const same = profile({ cliConfigs: { jira: cli({ binary: unresolved }) } });
		assert.deepEqual(violations(same, same).map(side), ["parent", "child"], unresolved);
		assert.deepEqual(violations(withCli(cli({ binary: unresolved }))).map(side), ["child"], unresolved);
		assert.deepEqual(violations({}, same).map(side), ["parent"], unresolved);
	}
});

test("checkPrivilege itself is pure: it compares the resolved strings it is given and touches no file", () => {
	const input = (parentBin: string | null, childBin: string | null): ReturnType<typeof checkPrivilege> =>
		checkPrivilege({
			agent: "kid",
			parent: PARENT,
			child: profile(),
			parentBinaries: new Map([["jira", parentBin]]),
			childBinaries: new Map([["jira", childBin]]),
		});
	assert.deepEqual(input("/virtual/a", "/virtual/a"), []);
	assert.deepEqual(input("/virtual/a", "/virtual/b").map((v) => v.kind), ["cli-binary"]);
	assert.deepEqual(input(null, "/virtual/a").map((v) => v.kind), ["cli-binary-unresolved"]);
	assert.deepEqual(checkPrivilege({ agent: "kid", parent: PARENT, child: profile(), parentBinaries: new Map(), childBinaries: new Map() }).map((v) => v.kind), ["cli-binary-unresolved", "cli-binary-unresolved"]);
});

test("CLI limits: each looser limit is refused at the boundary, defaults apply when absent", () => {
	assert.deepEqual(Object.keys(CLI_DEFAULTS).sort(), ["killGraceMs", "maxOutputBytes", "timeoutMs", "timeoutSlackMs"]);
	for (const limit of Object.keys(CLI_DEFAULTS)) {
		const parent = profile({ cliConfigs: { jira: cli({ [limit]: 2000 }) } });
		assert.deepEqual(kinds(withCli(cli({ [limit]: 2001 })), parent), ["cli-limit"], limit);
		assert.deepEqual(kinds(withCli(cli({ [limit]: 2000 })), parent), [], limit);
	}
	assert.deepEqual(kinds(withCli(cli({ timeoutMs: 70_000 }))), ["cli-limit"]);
});

test("skills and extensions: names the parent lacks are refused, including the empty string", () => {
	assert.deepEqual(kinds({ skills: ["a", "z"], extensions: ["e1", "e2"] }), ["name-not-held", "name-not-held"]);
	assert.deepEqual(kinds({ skills: [""], extensions: [""] }), ["name-not-held", "name-not-held"]);
	assert.deepEqual(kinds({ skills: [""], extensions: [""] }, profile({ skills: [""], extensions: [""] })), []);
});

test("model: equal passes; a different or newly declared model is refused, also against a parent with none", () => {
	assert.deepEqual(kinds({ model: "p/other" }), ["model"]);
	assert.deepEqual(kinds({ model: null }), ["model"]);
	assert.deepEqual(kinds({ model: "p/m" }, profile({ model: null })), ["model"]);
	assert.deepEqual(kinds({ model: null }, profile({ model: null })), []);
});

test("effective model: the request, then the agent, then the session fallback, else none", () => {
	assert.equal(effectiveModel({ request: "r", agent: "a", fallback: "f" }), "r");
	assert.equal(effectiveModel({ request: undefined, agent: "a", fallback: "f" }), "a");
	assert.equal(effectiveModel({ request: undefined, agent: undefined, fallback: "f" }), "f");
	assert.equal(effectiveModel({ request: undefined, agent: undefined, fallback: undefined }), null);
});

test("a missing parent profile fails closed, and a parent valid beside an unusable child does not cascade", () => {
	assert.deepEqual(violations({}, null).map((v) => v.kind), ["profile-unusable"]);
	assert.deepEqual(violations(withCli("garbage")).map((v) => v.kind), ["cli-config-unusable"]);
});

test("refusal text names the agent and dimension, one line per violation", () => {
	const child = profile({ tools: ["read", "bash", "jira"], model: "p/other", cliConfigs: { jira: cli({ binary: "/bin/ls" }) } });
	const text = renderPrivilegeRefusal(assessPrivilege("kid", PARENT, child));
	assert.match(text, /^subagent: refusing the whole dispatch before spawning anything; 3 privilege violation\(s\)/);
	assert.match(text, /agent "kid": dimension tools: "bash"/);
	assert.match(text, /agent "kid": dimension model: .*"p\/other".*"p\/m"/);
	assert.match(text, /agent "kid": dimension CLI tools: .*"\/bin\/ls"/);
	const first = at(assessPrivilege("kid", PARENT, child), 0);
	assert.equal(first.kind, "tool-not-held");
});
