import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { budgetDirPrefix, budgetOwnerOf, budgetSocketPath, budgetSocketRoot, removeOwnedBudgetDir } from "../../extensions/subagent/process/budget-paths.ts";
import { createBudgetOwner } from "../../extensions/subagent/process/budget-owner.ts";
import { reclaimBudgetDir } from "../../extensions/subagent/parent-guard.ts";
import { ancestorTagsIn, descendantsIn, parsePlainCommands, parsePs, tagClosureIn } from "../../extensions/subagent/process/tree.ts";
import { budgetHandleFromEnv, type BudgetHandle } from "../../extensions/subagent/shared/nesting.ts";
import { nestingEnv } from "../support/nested-context.ts";
import type { ProcInfo, Snapshot } from "../support/types.ts";

const B = 4_100_000;

function snap(rows: ReadonlyArray<readonly [number, number, Partial<Omit<ProcInfo, "ppid">>?]>): Snapshot {
	const m: Snapshot = new Map();
	for (const [pid, ppid, extra = {}] of rows) m.set(pid, { ppid, start: `s${pid}`, zombie: false, tags: [], ...extra });
	return m;
}

const keys = (m: ReadonlyMap<number, unknown>): number[] => [...m.keys()].sort((x, y) => x - y);

test("tag closure: an orphan carrying a descendant's own tag is reaped with the scope tag", () => {
	const s = snap([
		[B + 1, B, { tags: ["mid"] }],
		[B + 2, B + 1, { tags: ["leaf"] }],
		[B + 3, 1, { tags: ["leaf"] }],
		[B + 4, B + 3, { tags: ["leaf"] }],
		[B + 5, 1, { tags: ["unrelated"] }],
	]);
	assert.deepEqual(keys(descendantsIn(s, B, { tag: "mid" })), [B + 1, B + 2, B + 3, B + 4]);
	assert.deepEqual(keys(descendantsIn(s, B)), [B + 1, B + 2]);
});

test("tag closure: a tag of an ancestor carried by a descendant pulls in no outer process", () => {
	const s = snap([
		[B + 1, B, { tags: ["mid"] }],
		[B + 2, B + 1, { tags: ["leaf", "outer"] }],
		[B + 3, 1, { tags: ["leaf"] }],
		[B + 9, 1, { tags: ["outer"] }],
	]);
	assert.deepEqual(keys(descendantsIn(s, B, { tag: "mid", excludeTags: ["outer"] })), [B + 1, B + 2, B + 3]);
	assert.deepEqual(keys(descendantsIn(s, B, { tag: "mid" })), [B + 1, B + 2, B + 3, B + 9], "without the exclusion the outer process would be pulled in");
});

test("tag closure: a process that only shares a session with an orphan is not added", () => {
	const s = snap([
		[B + 1, B, { tags: ["mid", "leaf"] }],
		[B + 3, 1, { tags: ["leaf"], sid: 500 }],
		[B + 6, 1, { sid: 500 }],
	]);
	assert.deepEqual(keys(descendantsIn(s, B, { tag: "mid" })), [B + 1, B + 3]);
});

test("tag closure: transitive over several rounds, each round taking tags from newly reached processes", () => {
	const s = snap([
		[B + 1, B, { tags: ["mid", "t1"] }],
		[B + 2, 1, { tags: ["t1", "t2"] }],
		[B + 3, B + 2, { tags: ["t3"] }],
		[B + 4, 1, { tags: ["t2"] }],
		[B + 5, 1, { tags: ["t3", "t4"] }],
		[B + 6, 1, { tags: ["t4"] }],
		[B + 7, 1, { tags: ["unrelated"] }],
	]);
	assert.deepEqual(keys(descendantsIn(s, B, { tag: "mid" })), [B + 1, B + 2, B + 3, B + 4, B + 5, B + 6]);
});

test("tag closure: no scope tag means no closure", () => {
	const s = snap([
		[B + 1, B, { tags: ["leaf"] }],
		[B + 2, 1, { tags: ["leaf"] }],
	]);
	assert.deepEqual(keys(tagClosureIn(s, [B + 1], undefined, new Set())), []);
	assert.deepEqual(keys(descendantsIn(s, B)), [B + 1]);
});

test("tag closure: a pid whose start differs from the one recorded is neither a source nor a candidate", () => {
	const s = snap([
		[B + 1, B, { tags: ["leaf"] }],
		[B + 2, 1, { tags: ["leaf"] }],
		[B + 3, B + 1, { tags: ["t9"] }],
		[B + 4, 1, { tags: ["t9"] }],
	]);
	const asSource = new Map([[B + 3, "recycled"]]);
	const asCandidate = new Map([[B + 2, "recycled"]]);
	assert.deepEqual(keys(tagClosureIn(s, [B + 1, B + 3], "mid", new Set(), new Set(), asSource)), [B + 2]);
	assert.deepEqual(keys(tagClosureIn(s, [B + 1, B + 3], "mid", new Set(), new Set(), asCandidate)), [B + 4]);
	assert.deepEqual(keys(tagClosureIn(s, [B + 1, B + 3], "mid", new Set())), [B + 2, B + 4]);
});

test("tag closure: zombies are never added", () => {
	const s = snap([
		[B + 1, B, { tags: ["leaf"] }],
		[B + 2, 1, { tags: ["leaf"], zombie: true }],
	]);
	assert.deepEqual(keys(tagClosureIn(s, [B + 1], "mid", new Set())), []);
});

test("ancestorTagsIn collects the tags of the whole parent chain", () => {
	const s = snap([
		[10, 1, { tags: ["a"] }],
		[11, 10, { tags: ["b"] }],
		[12, 11, { tags: ["c"] }],
		[13, 1, { tags: ["other"] }],
	]);
	assert.deepEqual([...ancestorTagsIn(s, 12)].sort(), ["a", "b", "c"]);
	assert.deepEqual([...ancestorTagsIn(s, 2)], []);
});

test("ps parsing: only the environment part after the command text yields tags", () => {
	const line = (pid: number, rest: string) => `  ${pid}     1 S    Mon Jan  2 10:00:00 2026 ${rest}`;
	const inText = "sh -c echo PI_SUBAGENT_TAG=fromtext";
	const out = [line(101, `${inText} HOME=/x`), line(102, `${inText} PI_SUBAGENT_TAG=real HOME=/x`), line(103, "node PI_SUBAGENT_TAG=onlytext")].join("\n");
	const plain = parsePlainCommands(`  101 ${inText}\n  102 ${inText}\n  103 node PI_SUBAGENT_TAG=onlytext\n`);
	const parsed = parsePs(out, plain);
	assert.deepEqual(parsed.get(101)?.tags, []);
	assert.deepEqual(parsed.get(102)?.tags, ["real"]);
	assert.deepEqual(parsed.get(103)?.tags, []);
	assert.deepEqual(parsePs(out).get(101)?.tags, ["fromtext"], "without the plain command list only the last match is trusted");
	assert.deepEqual(parsePs(out).get(102)?.tags, ["real"]);
});

const OWNER = 424_242;
const uid = process.getuid?.() ?? -1;

interface Prepared {
	readonly socketPath: string;
	readonly ownerPid?: number;
	readonly uid?: number;
	readonly kept: readonly string[];
	readonly removed?: boolean;
}

function realRoot(t: test.TestContext): string {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nc-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

function makeDir(root: string, name: string, mode = 0o700): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { mode });
	fs.chmodSync(dir, mode);
	fs.writeFileSync(budgetSocketPath(dir), "");
	return dir;
}

const GOOD = `${budgetDirPrefix(OWNER)}abc123`;

const REMOVAL_CASES: ReadonlyArray<readonly [string, (root: string) => Prepared]> = [
	["owner-shaped directory of the owner is removed", (r) => ({ socketPath: budgetSocketPath(makeDir(r, GOOD)), kept: [], removed: true })],
	["a deeper level whose parent is not the owner removes nothing", (r) => {
		const d = makeDir(r, GOOD);
		return { socketPath: budgetSocketPath(d), ownerPid: OWNER + 1, kept: [d] };
	}],
	["the directory name must match exactly: trailing text", (r) => {
		const d = makeDir(r, `${GOOD}-x`);
		return { socketPath: budgetSocketPath(d), kept: [d] };
	}],
	["the directory name must match exactly: prefix only inside the name", (r) => {
		const d = makeDir(r, `x${GOOD}`);
		return { socketPath: budgetSocketPath(d), kept: [d] };
	}],
	["the directory name needs the owner pid", (r) => {
		const d = makeDir(r, "pi-sb-abc123");
		return { socketPath: budgetSocketPath(d), kept: [d] };
	}],
	["the random suffix is six characters", (r) => {
		const d = makeDir(r, `${budgetDirPrefix(OWNER)}abc12`);
		return { socketPath: budgetSocketPath(d), kept: [d] };
	}],
	["dot-dot segments are refused", (r) => {
		const d = makeDir(r, GOOD);
		fs.mkdirSync(path.join(r, "sub"));
		return { socketPath: `${r}/sub/../${GOOD}/b.sock`, kept: [d] };
	}],
	["a directory outside the owner's root is refused", (r) => {
		const other = fs.mkdtempSync(path.join(r, "elsewhere-"));
		const d = makeDir(other, GOOD);
		return { socketPath: budgetSocketPath(d), kept: [d] };
	}],
	["another socket name is refused", (r) => {
		const d = makeDir(r, GOOD);
		return { socketPath: path.join(d, "other.sock"), kept: [d] };
	}],
	["a relative path is refused", () => ({ socketPath: `${GOOD}/b.sock`, kept: [] })],
	["a symlink in place of the directory is refused and its target is left alone", (r) => {
		const target = makeDir(r, "target-dir");
		fs.symlinkSync(target, path.join(r, GOOD));
		return { socketPath: path.join(r, GOOD, "b.sock"), kept: [target, path.join(r, GOOD)] };
	}],
	["a foreign mode is refused", (r) => {
		const d = makeDir(r, GOOD, 0o755);
		return { socketPath: budgetSocketPath(d), kept: [d, budgetSocketPath(d)] };
	}],
	["a directory owned by another uid is refused", (r) => {
		const d = makeDir(r, GOOD);
		return { socketPath: budgetSocketPath(d), uid: uid + 1, kept: [d, budgetSocketPath(d)] };
	}],
	["only the known socket file goes: other content keeps the directory", (r) => {
		const d = makeDir(r, GOOD);
		const extra = path.join(d, "precious");
		fs.writeFileSync(extra, "x");
		return { socketPath: budgetSocketPath(d), kept: [d, extra] };
	}],
];

for (const [name, prepare] of REMOVAL_CASES) {
	test(`budget directory removal: ${name}`, (t) => {
		const root = realRoot(t);
		const p = prepare(root);
		const removed = removeOwnedBudgetDir(p.socketPath, p.ownerPid ?? OWNER, root, p.uid ?? uid);
		assert.equal(removed, p.removed ?? false);
		for (const kept of p.kept) assert.ok(fs.existsSync(kept), `${kept} must survive`);
		if (p.removed) assert.equal(fs.existsSync(path.join(root, GOOD)), false);
	});
}

test("budget directory removal: a plain file named like the directory is left alone", (t) => {
	const root = realRoot(t);
	const file = path.join(root, GOOD);
	fs.writeFileSync(file, "x", { mode: 0o700 });
	assert.equal(removeOwnedBudgetDir(path.join(file, "b.sock"), OWNER, root, uid), false);
	assert.ok(fs.existsSync(file));
});

function envWith(mutate: (ctx: Record<string, unknown>) => void, parentPid = 4242, tag = "tag-1"): NodeJS.ProcessEnv {
	const budget: BudgetHandle = { socketPath: path.join(budgetSocketRoot(OWNER), GOOD, "b.sock"), token: "ab".repeat(16) };
	const env = nestingEnv({ parentPid, tag, budget });
	const parsed: unknown = JSON.parse(env["PI_SUBAGENT_NESTING"] ?? "");
	assert.ok(typeof parsed === "object" && parsed !== null);
	const ctx: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));
	mutate(ctx);
	return { ...env, PI_SUBAGENT_NESTING: JSON.stringify(ctx) };
}

const HANDLE_CASES: ReadonlyArray<readonly [string, NodeJS.ProcessEnv, boolean]> = [
	["a real encoded context", envWith(() => {}), true],
	["no nesting variable", {}, false],
	["not json", { ...envWith(() => {}), PI_SUBAGENT_NESTING: "{" }, false],
	["no budget", envWith((c) => (c["budget"] = null)), false],
	["budget is not an object", envWith((c) => (c["budget"] = "x")), false],
	["socketPath is not a string", envWith((c) => (c["budget"] = { socketPath: 7, token: "ab".repeat(16) })), false],
	["token is not hex", envWith((c) => (c["budget"] = { socketPath: "/tmp/x/b.sock", token: "zz".repeat(16) })), false],
	["socketPath too long", envWith((c) => (c["budget"] = { socketPath: `/tmp/${"a".repeat(120)}/b.sock`, token: "ab".repeat(16) })), false],
	["extra budget field", envWith((c) => (c["budget"] = { socketPath: "/tmp/x/b.sock", token: "ab".repeat(16), more: 1 })), false],
	["bound to another parent pid", { ...envWith(() => {}), PI_SUBAGENT_PARENT_PID: "4243", PI_SUBAGENT_TAG: "tag-1" }, false],
	["bound to another tag", { ...envWith(() => {}), PI_SUBAGENT_TAG: "other" }, false],
];

for (const [name, env, accepted] of HANDLE_CASES) {
	test(`budget handle from the environment: ${name}`, () => {
		const handle = budgetHandleFromEnv(env);
		assert.equal(handle !== undefined, accepted);
	});
}

test("reclaiming: only once the owner is gone, only the owner's directory, using the real owner's directory shape", async (t) => {
	const owner = createBudgetOwner();
	t.after(() => owner.shutdown());
	const coordinator = await owner.get({ capacity: 1, leafReserve: 0 });
	const handle = coordinator.handle;
	const dir = path.dirname(handle.socketPath);
	assert.equal(budgetOwnerOf(handle.socketPath, budgetSocketRoot(process.pid))?.ownerPid, process.pid);
	assert.equal(reclaimBudgetDir(handle, process.pid, () => false), false, "owner still alive");
	assert.equal(reclaimBudgetDir(handle, process.pid + 1, () => true), false, "not the owner");
	assert.equal(reclaimBudgetDir(undefined, process.pid, () => true), false);
	assert.ok(fs.existsSync(dir));
	assert.equal(reclaimBudgetDir(handle, process.pid, () => true), true);
	assert.equal(fs.existsSync(dir), false);
});
