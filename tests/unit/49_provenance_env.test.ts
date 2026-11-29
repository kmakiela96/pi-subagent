import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { childEnv } from "../../extensions/subagent/run/invocation.ts";
import {
	computeProvenance,
	pinsFor,
	serializeToolProvenance,
	type ExtensionIdentity,
	type PackageIdentity,
	type Provenance,
} from "../../extensions/subagent/run/provenance.ts";
import { packageIdentityOf } from "../../extensions/subagent/run/resources.ts";
import { checkCrossList } from "../../extensions/subagent/policy/cross-list.ts";
import { formatProvenance } from "../../extensions/subagent/host/render.ts";
import { mkTmpDir } from "../support/paths.ts";

const pkg = (name: string): PackageIdentity => ({ kind: "package", name });
const FFF = { entry: "npm:@ff-labs/pi-fff", path: "/x/src/index.ts", package: pkg("@ff-labs/pi-fff") } as const satisfies ExtensionIdentity;
type KnownTools = Readonly<Record<string, readonly string[]>>;
const K = { "npm:@ff-labs/pi-fff": ["grep", "find", "multi_grep"], "ck-pi-extension": ["ck_semantic"] } as const satisfies KnownTools;

interface ProvInput {
	readonly tools: readonly string[];
	readonly extensions?: readonly string[];
	readonly templateTools?: readonly string[];
	readonly known?: KnownTools;
	readonly identities?: readonly ExtensionIdentity[];
}

function prov({ tools, extensions = [], templateTools = [], known = K, identities = [] }: ProvInput): Provenance & { readonly flat: Record<string, string> } {
	const { attributions } = checkCrossList({ tools, extensions, templateTools, knownExtensionTools: known });
	const p = computeProvenance({ attributions, extensions, knownExtensionTools: known, identities });
	return { ...p, flat: serializeToolProvenance(p.toolProvenance) };
}

test("childEnv sets the pin whatever the parent has and never copies the parent value", () => {
	const env = childEnv({ PI_FFF_MODE: "tools-only", PI_FFF_MULTIGREP: "1", KEEP: "1" }, pinsFor([FFF]));
	assert.equal(env.PI_FFF_MODE, "override");
	assert.equal("PI_FFF_MULTIGREP" in env, false);
	assert.equal(env.KEEP, "1");
});

test("childEnv deletes pin variables when fff is not loaded", () => {
	const env = childEnv({ PI_FFF_MODE: "tools-only" }, {});
	assert.equal("PI_FFF_MODE" in env, false);
});

test("pin table is keyed by package identity", () => {
	assert.deepEqual(pinsFor([FFF]), { PI_FFF_MODE: "override" });
	assert.deepEqual(pinsFor([{ ...FFF, package: pkg("other") }]), {});
	assert.deepEqual(pinsFor([{ ...FFF, package: { kind: "unknown" } }]), {});
});

test("provenance: builtin, template, pinned extension, extension, unattributed", () => {
	const p = prov({
		tools: ["read", "write", "grep", "ck_semantic", "mystery"],
		extensions: ["npm:@ff-labs/pi-fff", "ck-pi-extension"],
		templateTools: ["write"],
		identities: [FFF, { entry: "ck-pi-extension", path: "/y", package: pkg("ck-pi-extension") }],
	});
	assert.deepEqual(p.toolProvenance["grep"], { kind: "extension", key: "npm:@ff-labs/pi-fff", pinned: true });
	assert.deepEqual(p.flat, {
		read: "builtin",
		write: "template",
		grep: "extension:npm:@ff-labs/pi-fff (pinned)",
		ck_semantic: "extension:ck-pi-extension",
		mystery: "unattributed",
	});
	assert.deepEqual(p.envPins, { PI_FFF_MODE: "override" });
});

test("provenance: unpinned shadowing extension is indeterminate with a note", () => {
	const p = prov({
		tools: ["grep", "read"],
		extensions: ["other"],
		known: { other: ["grep"] },
		identities: [{ entry: "other", path: "/o", package: pkg("other") }],
	});
	assert.equal(p.flat["grep"], "indeterminate");
	assert.equal(p.flat["read"], "builtin");
	assert.equal(p.notes.length, 1);
	assert.deepEqual(p.envPins, {});
});

test("provenance: listing an extension with no knownExtensionTools entry makes every built-in indeterminate (intended)", () => {
	const p = prov({
		tools: ["grep", "read", "write"],
		extensions: ["mystery-ext"],
		templateTools: ["write"],
		known: {},
		identities: [{ entry: "mystery-ext", path: "/m", package: pkg("mystery-ext") }],
	});
	assert.equal(p.flat["grep"], "indeterminate");
	assert.equal(p.flat["read"], "indeterminate");
	assert.equal(p.flat["write"], "template");
	assert.equal(p.notes.length, 1);
});

test("provenance: an extension of unknown package identity is never pinned; grep/find become indeterminate with a note", () => {
	const p = prov({
		tools: ["grep", "read"],
		extensions: ["npm:@ff-labs/pi-fff"],
		identities: [{ ...FFF, package: { kind: "unknown" } }],
	});
	assert.equal(p.flat["grep"], "indeterminate");
	assert.equal(p.flat["read"], "builtin");
	assert.deepEqual(p.envPins, {});
	assert.equal(p.notes.length, 1);
});

test("no extensions: provenance has no pins and plain attributions", () => {
	const p = prov({ tools: ["read"] });
	assert.deepEqual({ tp: p.flat, envPins: p.envPins, notes: p.notes }, { tp: { read: "builtin" }, envPins: {}, notes: [] });
});

test("packageIdentityOf reads package.json only at the extension root", () => {
	const root = mkTmpDir("prov-");
	fs.mkdirSync(path.join(root, "ext"), { recursive: true });
	fs.writeFileSync(path.join(root, "ext", "package.json"), JSON.stringify({ name: "@a/b" }));
	assert.deepEqual(packageIdentityOf(path.join(root, "ext", "index.ts"), "e"), pkg("@a/b"));
	assert.deepEqual(packageIdentityOf("/nonexistent-dir-zz/index.ts", "fb"), pkg("fb"));
});

test("a local extension nested under a dir whose package.json is named @ff-labs/pi-fff is not pinned", () => {
	const root = mkTmpDir("prov-");
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@ff-labs/pi-fff" }));
	fs.mkdirSync(path.join(root, "a", "b", "mine"), { recursive: true });
	const identity = packageIdentityOf(path.join(root, "a", "b", "mine", "index.ts"), "mine");
	assert.deepEqual(identity, pkg("mine"));
	assert.deepEqual(pinsFor([{ entry: "mine", path: "p", package: identity }]), {});
});

test("an npm: entry resolves its package at node_modules/<name>, ignoring a nested unrelated package.json", () => {
	const root = mkTmpDir("prov-");
	const pkgDir = path.join(root, "node_modules", "@ff-labs", "pi-fff");
	fs.mkdirSync(path.join(pkgDir, "src", "inner"), { recursive: true });
	fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@ff-labs/pi-fff" }));
	fs.writeFileSync(path.join(pkgDir, "src", "inner", "package.json"), JSON.stringify({ name: "unrelated" }));
	assert.deepEqual(packageIdentityOf(path.join(pkgDir, "src", "inner", "index.ts"), "npm:@ff-labs/pi-fff@1.0.0"), pkg("@ff-labs/pi-fff"));
	assert.deepEqual(packageIdentityOf(path.join(root, "elsewhere", "index.ts"), "npm:@ff-labs/pi-fff"), { kind: "unknown" });
});

test("malformed package.json at the extension root gives unknown, not a walk upwards", () => {
	const root = mkTmpDir("prov-");
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@ff-labs/pi-fff" }));
	fs.mkdirSync(path.join(root, "mine"), { recursive: true });
	fs.writeFileSync(path.join(root, "mine", "package.json"), "{ not json");
	assert.deepEqual(packageIdentityOf(path.join(root, "mine", "index.ts"), "mine"), { kind: "unknown" });
});

test("formatProvenance: empty, tools only, with env pins, with notes", () => {
	assert.equal(formatProvenance({ toolProvenance: {}, envPins: {}, provenanceNotes: [] }), "");
	assert.equal(formatProvenance({ toolProvenance: { read: "builtin" }, envPins: {}, provenanceNotes: [] }), "Provenance: read=builtin");
	assert.equal(
		formatProvenance({ toolProvenance: { grep: "extension:k (pinned)", read: "builtin" }, envPins: { PI_FFF_MODE: "override" }, provenanceNotes: ["n1", "n2"] }),
		"Provenance: grep=extension:k (pinned), read=builtin | env pins: PI_FFF_MODE=override\nNote: n1\nNote: n2",
	);
	assert.equal(formatProvenance({ toolProvenance: {}, envPins: {}, provenanceNotes: ["only"] }), "Provenance: \nNote: only");
});
