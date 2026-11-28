import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { importSrc } from "../support/src.mjs";
import { makeCliFixtures, cliConfig } from "../support/cli-fixtures.mjs";
import { makeFakeExtensionApi } from "../support/unit-harness.mjs";

const tpl = await importSrc("cli/template.ts");
const tree = await importSrc("process/tree.ts");
const lifecycle = await importSrc("process/lifecycle.ts");
import { spawn } from "node:child_process";
const fx = makeCliFixtures("cli-exec-");
const TAG = `cli-exec-test-${process.pid}`;
const savedTag = process.env.PI_SUBAGENT_TAG;
before(() => {
	process.env.PI_SUBAGENT_TAG = TAG;
});
after(() => {
	if (savedTag === undefined) delete process.env.PI_SUBAGENT_TAG;
	else process.env.PI_SUBAGENT_TAG = savedTag;
	fx.cleanup();
});

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitDead = async (pid, ms = 5000) => {
	const end = Date.now() + ms;
	while (alive(pid) && Date.now() < end) await sleep(100);
	return !alive(pid);
};

function tool(bin, over = {}) {
	const tools = [];
	const pi = { registerTool: (t) => tools.push(t), on() {} };
	tpl.installCliTool(pi, "fx", cliConfig(bin, over), fs.realpathSync(bin));
	return (args, signal) => tools[0].execute("id", { args }, signal, undefined, { cwd: fx.dir });
}
const textOf = (r) => r.content[0].text;
const pidsOf = (kind) => fx.pids().filter((p) => p.kind === kind).map((p) => p.pid);

test("argv reaches the pinned program literally; exactly one invocation; cwd is the given cwd", async () => {
	const args = ["x;y", "$(id)", "`x`", "*", "--name", "a b", "--", "VAR=1", "/bin/sh"];
	const out = textOf(await tool(fx.argvrec)(args));
	assert.equal(out, "recorded 9\n[exit code: 0, signal: none]");
	const inv = fx.invocations();
	assert.equal(inv.length, 1);
	assert.deepEqual(inv[0].argv, args);
	assert.equal(inv[0].script, fx.argvrec);
	assert.equal(fs.realpathSync(inv[0].cwd), fs.realpathSync(fx.dir));
});

test("matcher rejection spawns nothing", async () => {
	const run = tool(fx.argvrec);
	const before = fx.invocations().length;
	await assert.rejects(run(["--bogus"]), /rejected|--bogus/);
	await assert.rejects(run(["a\0b"]));
	assert.equal(fx.invocations().length, before);
});

test("exit code and signal are always reported", async () => {
	assert.match(textOf(await tool(fx.exitcode)(["3"])), /^exiting 3\n\[exit code: 3, signal: none\]$/);
	assert.match(textOf(await tool(fx.exitcode)(["0"])), /\[exit code: 0, signal: none\]$/);
	assert.match(textOf(await tool(fx.selfsignal)(["SIGTERM"])), /^signalling SIGTERM\n\[exit code: none, signal: SIGTERM\]$/);
	assert.match(textOf(await tool(fx.selfsignal)(["SIGKILL"])), /\[exit code: none, signal: SIGKILL\]$/);
});

test("timeout: partial output of both streams, marker, process dead, exit line after marker", async () => {
	const t0 = Date.now();
	const out = textOf(await tool(fx.partial, { timeoutMs: 700, killGraceMs: 1000 })([]));
	assert.ok(Date.now() - t0 < 5000);
	assert.match(out, /partial-out/);
	assert.match(out, /partial-err/);
	const lines = out.split("\n");
	assert.equal(lines.at(-2), "[timeout after 700 ms]");
	assert.equal(lines.at(-1), "[exit code: none, signal: SIGTERM]");
	assert.ok(await waitDead(pidsOf("partial").at(-1)));
});

test("ignoreterm: SIGKILL escalation after the grace period", async () => {
	const t0 = Date.now();
	const out = textOf(await tool(fx.ignoreterm, { timeoutMs: 2500, killGraceMs: 1000 })([]));
	const took = Date.now() - t0;
	assert.ok(took >= 3400, `took ${took}`);
	assert.match(out, /ignoring/);
	assert.match(out, /\[timeout after 2500 ms\]\n\[exit code: none, signal: SIGKILL\]$/);
	assert.ok(await waitDead(pidsOf("ignoreterm").at(-1)));
});

test("output cap: cut at the cap, marker, process group killed", async () => {
	const t0 = Date.now();
	const out = textOf(await tool(fx.flooder, { maxOutputBytes: 2000 })(["1073741824"]));
	assert.ok(Date.now() - t0 < 10000);
	const lines = out.split("\n");
	assert.equal(lines.at(-2), "[output truncated at 2000 bytes]");
	assert.match(lines.at(-1), /^\[exit code: none, signal: SIG(TERM|KILL)\]$/);
	const cut = out.indexOf("[output truncated");
	assert.ok(cut === 2000 || cut === 2001, String(cut));
	assert.equal(out.slice(0, 2000).replace(/\n/g, "").length >= 1900, true);
	assert.doesNotMatch(out, /\[timeout/);
});

test("flooder backpressure: output under the cap is complete, no marker; over the hard cap is cut", async () => {
	const ok = textOf(await tool(fx.flooder)(["60000"]));
	assert.match(ok, /\[exit code: 0, signal: none\]$/);
	assert.doesNotMatch(ok, /truncated/);
	assert.equal(ok.split("\n[exit code")[0].split("x").length - 1, 58 * 1023 + 608);
	const big = textOf(await tool(fx.flooder, { maxOutputBytes: 1048576 })(["1073741824"]));
	assert.ok(/\[output truncated at 1048576 bytes\]\n\[exit code: none, signal: SIG(TERM|KILL)\]$/.test(big), big.slice(-120));
	const cut = big.indexOf("[output truncated");
	assert.ok(cut === 1048576 || cut === 1048577, String(cut));
});

test("UTF-8: truncation never splits a multibyte character", async () => {
	const out = textOf(await tool(fx.emitter, { maxOutputBytes: 1000 })(["€", "1000"]));
	const body = out.slice(0, out.indexOf("\n[output truncated"));
	assert.equal(body, "€".repeat(333));
	assert.doesNotMatch(out, /\uFFFD/);
	assert.match(out, /\[output truncated at 1000 bytes\]/);
	const out2 = textOf(await tool(fx.emitter, { maxOutputBytes: 1001 })(["€", "1000"]));
	assert.equal(out2.slice(0, out2.indexOf("\n[output truncated")), "€".repeat(333));
});

test("truncation marker precedes timeout marker when both occur", () => {
	const text = tpl.formatCliResult({ text: "a\n", timedOut: true, truncated: true, exitCode: null, signal: "SIGKILL" }, 100, 5);
	assert.equal(text, "a\n[output truncated at 5 bytes]\n[timeout after 100 ms]\n[exit code: none, signal: SIGKILL]");
});

for (const mode of ["timeout", "exit"]) {
	test(`grandparent (${mode}): grandchild is reaped`, async () => {
		const before = pidsOf("grandchild").length;
		const out = textOf(await tool(fx.grandparent, { timeoutMs: 800, killGraceMs: 1000 })(mode === "exit" ? ["exit"] : []));
		if (mode === "timeout") assert.match(out, /\[timeout after 800 ms\]/);
		const gc = pidsOf("grandchild").slice(before);
		assert.equal(gc.length, 1);
		assert.ok(await waitDead(gc[0]), "grandchild still alive");
		assert.ok(await waitDead(pidsOf("grandparent").at(-1)));
	});

	test(`detacher (${mode === "exit" ? "late exit" : mode}): the program that detached into its own session is reaped through the pid tree`, async () => {
		const before = pidsOf("detached").length;
		await tool(fx.detacher, { timeoutMs: 800, killGraceMs: 1000 })(mode === "exit" ? ["late"] : []);
		const d = pidsOf("detached").slice(before);
		assert.equal(d.length, 1);
		assert.ok(await waitDead(d[0]), "detached process still alive");
	});
}


const taggedDeps = (extra = () => []) => ({
	snapshot: async () => {
		const snap = await tree.snapshotAsync();
		for (const pid of [...fx.pids().map((p) => p.pid), ...extra()]) snap.get(pid)?.tags.push(TAG);
		return snap;
	},
	sleep,
});

function toolWith(bin, over, deps) {
	const cfg = cliConfig(bin, over);
	return (args, signal, cwd = fx.dir) => tpl.runCli(fs.realpathSync(bin), args, cwd, cfg, signal, deps);
}

const waitFor = async (pred, ms = 8000) => {
	const end = Date.now() + ms;
	while (!pred() && Date.now() < end) await sleep(50);
	return pred();
};

function outsider() {
	const c = spawn("sleep", ["120"], { detached: true, stdio: "ignore", env: { ...process.env, PI_SUBAGENT_TAG: TAG } });
	c.unref();
	return c.pid;
}

for (const path of ["exit", "timeout", "cap"]) {
	test(`concurrent calls (${path}): the first finishing does not kill a second call or a tag-sharing outsider`, async () => {
		const out = outsider();
		const deps = taggedDeps(() => [out]);
		const beforeSleepers = pidsOf("sleeper").length;
		const ctl = new AbortController();
		const second = toolWith(fx.sleeper, { timeoutMs: 60000, killGraceMs: 1000 }, deps)(["30000"], ctl.signal);
		try {
			assert.ok(await waitFor(() => pidsOf("sleeper").length > beforeSleepers), "second call started");
			const victim = pidsOf("sleeper").at(-1);
			if (path === "exit") await toolWith(fx.exitcode, {}, deps)(["0"]);
			else if (path === "timeout") await toolWith(fx.partial, { timeoutMs: 600, killGraceMs: 1000 }, deps)([]);
			else await toolWith(fx.flooder, { maxOutputBytes: 2000 }, deps)(["1073741824"]);
			await sleep(300);
			assert.ok(alive(victim), "second call's program was killed by the first call's cleanup");
			assert.ok(alive(out), "tag-sharing outsider was killed");
			ctl.abort();
			const res = await second;
			assert.equal(res.result.signal, "SIGTERM");
			assert.ok(await waitDead(victim));
			assert.ok(alive(out));
		} finally {
			ctl.abort();
			await second.catch(() => undefined);
			try {
				process.kill(-out, "SIGKILL");
			} catch {}
		}
	});
}

test("AbortSignal: kills the program group and its descendants", async () => {
	const before = pidsOf("grandchild").length;
	const ctl = new AbortController();
	const run = toolWith(fx.grandparent, { timeoutMs: 60000, killGraceMs: 1000 })([], ctl.signal);
	assert.ok(await waitFor(() => pidsOf("grandchild").length > before));
	const gc = pidsOf("grandchild").at(-1);
	const gp = pidsOf("grandparent").at(-1);
	ctl.abort();
	const res = await run;
	assert.equal(res.result.timedOut, false);
	assert.equal(res.result.signal, "SIGTERM");
	assert.ok(await waitDead(gc));
	assert.ok(await waitDead(gp));
});

test("AbortSignal already aborted before the call kills the program", async () => {
	const ctl = new AbortController();
	ctl.abort();
	const res = await toolWith(fx.sleeper, { timeoutMs: 60000, killGraceMs: 1000 })(["30000"], ctl.signal);
	assert.notEqual(res.result.signal, null);
	assert.ok(await waitDead(pidsOf("sleeper").at(-1)));
});

test("cap and timeout both occur in one real run: both markers in order", async () => {
	const out = (await toolWith(fx.floodignore, { maxOutputBytes: 2000, timeoutMs: 500, killGraceMs: 1500 })([])).text;
	const lines = out.split("\n");
	assert.equal(lines.at(-3), "[output truncated at 2000 bytes]");
	assert.equal(lines.at(-2), "[timeout after 500 ms]");
	assert.equal(lines.at(-1), "[exit code: none, signal: SIGKILL]");
	assert.ok(await waitDead(pidsOf("floodignore").at(-1)));
});

test("program that exits during the grace period: exit is reported, no escalation, grace not fully waited", async () => {
	const t0 = Date.now();
	const res = await toolWith(fx.slowterm, { timeoutMs: 500, killGraceMs: 3000 })(["300"]);
	const took = Date.now() - t0;
	assert.equal(res.result.timedOut, true);
	assert.equal(res.result.exitCode, 0);
	assert.equal(res.result.signal, null);
	assert.match(res.text, /slowterm-bye/);
	assert.ok(took < 2500, `took ${took}`);
	assert.ok(await waitDead(pidsOf("slowterm").at(-1)));
});

test("no spurious timeout marker when the program exits by itself while pipes drain", async () => {
	const before = pidsOf("holderchild").length;
	const res = await toolWith(fx.holder, { timeoutMs: 700, killGraceMs: 1000 })(["300"]);
	assert.equal(res.result.timedOut, false);
	assert.doesNotMatch(res.text, /timeout/);
	assert.equal(res.result.exitCode, 0);
	const hc = pidsOf("holderchild").slice(before);
	assert.equal(hc.length, 1);
	assert.ok(await waitDead(hc[0]), "pipe holder descendant not reaped");
});

test("wall time after the timeout stays within grace + 1000 ms in the normal case", async () => {
	for (const fixture of [fx.partial, fx.grandparent]) {
		const t0 = Date.now();
		const res = await toolWith(fixture, { timeoutMs: 600, killGraceMs: 1000 })([]);
		const over = Date.now() - t0 - 600;
		assert.equal(res.result.timedOut, true);
		assert.ok(over < 1000 + 1000, `post-timeout overhead ${over}`);
	}
});

test("a snapshot that hangs cannot push the call past grace + slack; the group is still killed", async () => {
	const hang = { snapshot: () => new Promise(() => {}), sleep };
	const t0 = Date.now();
	const res = await toolWith(fx.ignoreterm, { timeoutMs: 400, killGraceMs: 1000 }, hang)([]);
	const over = Date.now() - t0 - 400;
	assert.ok(over < 1000 + 1000, `overhead ${over}`);
	assert.equal(res.result.timedOut, true);
	assert.ok(await waitDead(pidsOf("ignoreterm").at(-1)));
});

test("empty output: just the exit line", async () => {
	const res = await toolWith(fx.silent, {})([]);
	assert.equal(res.text, "[exit code: 0, signal: none]");
	assert.equal(res.result.text, "");
});

test("invalid and binary UTF-8 output: replacement characters, no throw, bytes kept up to the cap", async () => {
	const res = await toolWith(fx.rawbytes, {})(["bin"]);
	assert.equal(res.result.text, "a\uFFFD\uFFFDb\uFFFD");
	assert.match(res.text, /\[exit code: 0, signal: none\]$/);
});

test("a bad cwd gives a clear error naming it and tracks nothing", async () => {
	const bad = fx.dir + "/does/not/exist";
	const n = lifecycle.trackedChildCount();
	const before = fx.invocations().length;
	await assert.rejects(toolWith(fx.argvrec, {})([], undefined, bad), (e) => e.message.includes(bad) && /working directory/.test(e.message));
	await assert.rejects(toolWith(fx.argvrec, {})([], undefined, fx.argvrec), (e) => e.message.includes(fx.argvrec));
	assert.equal(lifecycle.trackedChildCount(), n);
	assert.equal(fx.invocations().length, before);
});

test("a program that cannot start reports an error and leaves nothing tracked", async () => {
	const run = tool(fx.argvrec);
	const n = lifecycle.trackedChildCount();
	fs.chmodSync(fx.argvrec, 0o644);
	try {
		await assert.rejects(run([]), /failed to start/);
	} finally {
		fs.chmodSync(fx.argvrec, 0o755);
	}
	assert.equal(lifecycle.trackedChildCount(), n);
});

test("a finished call leaves no tracked child", async () => {
	const n = lifecycle.trackedChildCount();
	await tool(fx.exitcode)(["0"]);
	assert.equal(lifecycle.trackedChildCount(), n);
});

test("tool description no longer claims nothing runs; stub error text is gone", () => {
	const prompt = (async () => (await importSrc("cli/config.ts")).buildPromptContribution("fx", cliConfig(fx.argvrec)))();
	return prompt.then((p) => {
		const all = [p.description, p.promptSnippet, ...p.promptGuidelines].join("\n");
		assert.doesNotMatch(all, /not implemented|nothing was run/);
		assert.match(p.description, /Runs the pinned program/);
		assert.equal(tpl.EXECUTION_NOT_IMPLEMENTED, undefined);
	});
});
