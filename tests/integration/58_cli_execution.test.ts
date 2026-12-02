import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { buildPromptContribution } from "../../extensions/subagent/cli/config.ts";
import * as cliTemplate from "../../extensions/subagent/cli/template.ts";
const { formatCliResult, runCli } = cliTemplate;
import { snapshotAsync } from "../../extensions/subagent/process/tree.ts";
import { trackedChildCount } from "../../extensions/subagent/process/lifecycle.ts";
import type { TerminateDeps } from "../../extensions/subagent/process/watchdog.ts";
import { makeCliFixtures, cliConfig, pidsOfKind, type PidRecord } from "../support/cli-fixtures.ts";
import type { CliConfigInput } from "../support/agents.ts";
import { exitMarker, exitMarkerAnyOf, escapeRegExp, markerLines, timeoutMarker, truncationMarker } from "../support/cli-markers.ts";
import { installFakeCliTool, textOf } from "../support/cli-tool.ts";
import { alive, sleep, waitFor } from "../support/process.ts";
import { makeFakeCtx, asToolContext } from "../support/unit-harness.ts";
import { at } from "../support/at.ts";

const fx = makeCliFixtures("cli-exec-");
const TAG = `cli-exec-test-${process.pid}`;
const savedTag = process.env["PI_SUBAGENT_TAG"];
before(() => {
	process.env["PI_SUBAGENT_TAG"] = TAG;
});
after(() => {
	if (savedTag === undefined) delete process.env["PI_SUBAGENT_TAG"];
	else process.env["PI_SUBAGENT_TAG"] = savedTag;
	fx.cleanup();
});

const waitDead = (pid: number, ms = 5000): Promise<boolean> => waitFor(() => !alive(pid), ms);

function tool(bin: string, over: Partial<CliConfigInput> = {}): (args: readonly string[], signal?: AbortSignal) => ReturnType<ReturnType<typeof installFakeCliTool>["execute"]> {
	const registered = installFakeCliTool("fx", cliConfig(bin, over), fs.realpathSync(bin));
	return (args, signal) => registered.execute("id", { args }, signal, undefined, asToolContext(makeFakeCtx({ cwd: fx.dir })));
}

type FixtureKind = PidRecord["kind"];
const pidsOf = (kind: FixtureKind): number[] => pidsOfKind(fx, kind).map((p) => p.pid);
const lastPid = (kind: FixtureKind): number => {
	const pids = pidsOf(kind);
	return at(pids, pids.length - 1, `no ${kind} pid recorded`);
};
const lastLine = (lines: readonly string[]): string => at(lines, lines.length - 1);

test("argv reaches the pinned program literally; exactly one invocation; cwd is the given cwd", async () => {
	const args = ["x;y", "$(id)", "`x`", "*", "--name", "a b", "--", "VAR=1", "/bin/sh"];
	const out = textOf(await tool(fx.argvrec)(args));
	assert.equal(out, "recorded 9\n" + exitMarker(0, null));
	const inv = fx.invocations();
	assert.equal(inv.length, 1);
	const first = at(inv, 0);
	assert.deepEqual(first.argv, args);
	assert.equal(first.script, fx.argvrec);
	assert.equal(fs.realpathSync(first.cwd), fs.realpathSync(fx.dir));
});

test("matcher rejection spawns nothing", async () => {
	const run = tool(fx.argvrec);
	const before = fx.invocations().length;
	await assert.rejects(run(["--bogus"]), /rejected|--bogus/);
	await assert.rejects(run(["a\0b"]));
	assert.equal(fx.invocations().length, before);
});

test("exit code and signal are always reported", async () => {
	assert.match(textOf(await tool(fx.exitcode)(["3"])), new RegExp("^exiting 3\\n" + escapeRegExp(exitMarker(3, null)) + "$"));
	assert.match(textOf(await tool(fx.exitcode)(["0"])), new RegExp(escapeRegExp(exitMarker(0, null)) + "$"));
	assert.match(textOf(await tool(fx.selfsignal)(["SIGTERM"])), new RegExp("^signalling SIGTERM\\n" + escapeRegExp(exitMarker(null, "SIGTERM")) + "$"));
	assert.match(textOf(await tool(fx.selfsignal)(["SIGKILL"])), new RegExp(escapeRegExp(exitMarker(null, "SIGKILL")) + "$"));
});

test("timeout: partial output of both streams, marker, process dead, exit line after marker", async () => {
	const t0 = Date.now();
	const out = textOf(await tool(fx.partial, { timeoutMs: 700, killGraceMs: 1000 })([]));
	assert.ok(Date.now() - t0 < 5000);
	assert.match(out, /partial-out/);
	assert.match(out, /partial-err/);
	const lines = out.split("\n");
	assert.equal(lines.at(-2), timeoutMarker(700));
	assert.equal(lines.at(-1), exitMarker(null, "SIGTERM"));
	assert.ok(await waitDead(lastPid("partial")));
});

test("ignoreterm: SIGKILL escalation after the grace period", async () => {
	const t0 = Date.now();
	const out = textOf(await tool(fx.ignoreterm, { timeoutMs: 2500, killGraceMs: 1000 })([]));
	const took = Date.now() - t0;
	assert.ok(took >= 3400, `took ${took}`);
	assert.match(out, /ignoring/);
	assert.match(out, new RegExp(escapeRegExp(markerLines(timeoutMarker(2500), exitMarker(null, "SIGKILL"))) + "$"));
	assert.ok(await waitDead(lastPid("ignoreterm")));
});

test("output cap: cut at the cap, marker, process group killed", async () => {
	const t0 = Date.now();
	const out = textOf(await tool(fx.flooder, { maxOutputBytes: 2000 })(["1073741824"]));
	assert.ok(Date.now() - t0 < 10000);
	const lines = out.split("\n");
	assert.equal(lines.at(-2), truncationMarker(2000));
	assert.match(lastLine(lines), new RegExp("^" + exitMarkerAnyOf(null, ["SIGTERM", "SIGKILL"]) + "$"));
	const cut = out.indexOf("[output truncated");
	assert.ok(cut === 2000 || cut === 2001, String(cut));
	assert.equal(out.slice(0, 2000).replace(/\n/g, "").length >= 1900, true);
	assert.doesNotMatch(out, /\[timeout/);
});

test("flooder backpressure: output under the cap is complete, no marker; over the hard cap is cut", async () => {
	const ok = textOf(await tool(fx.flooder)(["60000"]));
	assert.match(ok, new RegExp(escapeRegExp(exitMarker(0, null)) + "$"));
	assert.doesNotMatch(ok, /truncated/);
	assert.equal(at(ok.split("\n[exit code"), 0).split("x").length - 1, 58 * 1023 + 608);
	const big = textOf(await tool(fx.flooder, { maxOutputBytes: 1048576 })(["1073741824"]));
	assert.ok(new RegExp(escapeRegExp(truncationMarker(1048576) + "\n") + exitMarkerAnyOf(null, ["SIGTERM", "SIGKILL"]) + "$").test(big), big.slice(-120));
	const cut = big.indexOf("[output truncated");
	assert.ok(cut === 1048576 || cut === 1048577, String(cut));
});

test("UTF-8: truncation never splits a multibyte character", async () => {
	const out = textOf(await tool(fx.emitter, { maxOutputBytes: 1000 })(["€", "1000"]));
	const body = out.slice(0, out.indexOf("\n[output truncated"));
	assert.equal(body, "€".repeat(333));
	assert.doesNotMatch(out, /\uFFFD/);
	assert.match(out, new RegExp(escapeRegExp(truncationMarker(1000))));
	const out2 = textOf(await tool(fx.emitter, { maxOutputBytes: 1001 })(["€", "1000"]));
	assert.equal(out2.slice(0, out2.indexOf("\n[output truncated")), "€".repeat(333));
});

test("truncation marker precedes timeout marker when both occur", () => {
	const text = formatCliResult({ text: "a\n", timedOut: true, truncated: true, exitCode: null, signal: "SIGKILL" }, 100, 5);
	assert.equal(text, "a\n" + markerLines(truncationMarker(5), timeoutMarker(100), exitMarker(null, "SIGKILL")));
});

const MODES = ["timeout", "exit"] as const;

for (const mode of MODES) {
	test(`grandparent (${mode}): grandchild is reaped`, async () => {
		const before = pidsOf("grandchild").length;
		const out = textOf(await tool(fx.grandparent, { timeoutMs: 800, killGraceMs: 1000 })(mode === "exit" ? ["exit"] : []));
		if (mode === "timeout") assert.match(out, new RegExp(escapeRegExp(timeoutMarker(800))));
		const gc = pidsOf("grandchild").slice(before);
		assert.equal(gc.length, 1);
		assert.ok(await waitDead(at(gc, 0)), "grandchild still alive");
		assert.ok(await waitDead(lastPid("grandparent")));
	});

	test(`detacher (${mode === "exit" ? "late exit" : mode}): the program that detached into its own session is reaped through the pid tree`, async () => {
		const before = pidsOf("detached").length;
		await tool(fx.detacher, { timeoutMs: 800, killGraceMs: 1000 })(mode === "exit" ? ["late"] : []);
		const d = pidsOf("detached").slice(before);
		assert.equal(d.length, 1);
		assert.ok(await waitDead(at(d, 0)), "detached process still alive");
	});
}

type SnapshotFn = TerminateDeps["snapshot"];

const taggedDeps = (extra: () => readonly number[] = () => []): TerminateDeps => {
	const snapshot: SnapshotFn = async () => {
		const snap = await snapshotAsync();
		for (const pid of [...fx.pids().map((p) => p.pid), ...extra()]) snap.get(pid)?.tags.push(TAG);
		return snap;
	};
	return { snapshot, sleep };
};

function toolWith(bin: string, over: Partial<CliConfigInput>, deps?: TerminateDeps): (args: readonly string[], signal?: AbortSignal, cwd?: string) => ReturnType<typeof runCli> {
	const cfg = cliConfig(bin, over);
	return (args, signal, cwd = fx.dir) => runCli(fs.realpathSync(bin), args, cwd, cfg, signal, deps);
}

function outsider(): number {
	const c = spawn("sleep", ["120"], { detached: true, stdio: "ignore", env: { ...process.env, PI_SUBAGENT_TAG: TAG } });
	c.unref();
	assert.ok(c.pid !== undefined, "outsider did not start");
	return c.pid;
}

const PATHS = ["exit", "timeout", "cap"] as const;

for (const finishPath of PATHS) {
	test(`concurrent calls (${finishPath}): the first finishing does not kill a second call or a tag-sharing outsider`, async () => {
		const out = outsider();
		const deps = taggedDeps(() => [out]);
		const beforeSleepers = pidsOf("sleeper").length;
		const ctl = new AbortController();
		const second = toolWith(fx.sleeper, { timeoutMs: 60000, killGraceMs: 1000 }, deps)(["30000"], ctl.signal);
		try {
			assert.ok(await waitFor(() => pidsOf("sleeper").length > beforeSleepers), "second call started");
			const victim = lastPid("sleeper");
			if (finishPath === "exit") await toolWith(fx.exitcode, {}, deps)(["0"]);
			else if (finishPath === "timeout") await toolWith(fx.partial, { timeoutMs: 600, killGraceMs: 1000 }, deps)([]);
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
	const gc = lastPid("grandchild");
	const gp = lastPid("grandparent");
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
	assert.ok(await waitDead(lastPid("sleeper")));
});

test("cap and timeout both occur in one real run: both markers in order", async () => {
	const out = (await toolWith(fx.floodignore, { maxOutputBytes: 2000, timeoutMs: 500, killGraceMs: 1500 })([])).text;
	const lines = out.split("\n");
	assert.equal(lines.at(-3), truncationMarker(2000));
	assert.equal(lines.at(-2), timeoutMarker(500));
	assert.equal(lines.at(-1), exitMarker(null, "SIGKILL"));
	assert.ok(await waitDead(lastPid("floodignore")));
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
	assert.ok(await waitDead(lastPid("slowterm")));
});

test("no spurious timeout marker when the program exits by itself while pipes drain", async () => {
	const before = pidsOf("holderchild").length;
	const res = await toolWith(fx.holder, { timeoutMs: 5000, killGraceMs: 1000 })(["300"]);
	assert.equal(res.result.timedOut, false);
	assert.doesNotMatch(res.text, /timeout/);
	assert.equal(res.result.exitCode, 0);
	const hc = pidsOf("holderchild").slice(before);
	assert.equal(hc.length, 1);
	assert.ok(await waitDead(at(hc, 0)), "pipe holder descendant not reaped");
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
	const hang = { snapshot: () => new Promise<Awaited<ReturnType<SnapshotFn>>>(() => {}), sleep } satisfies TerminateDeps;
	const t0 = Date.now();
	const res = await toolWith(fx.ignoreterm, { timeoutMs: 400, killGraceMs: 1000 }, hang)([]);
	const over = Date.now() - t0 - 400;
	assert.ok(over < 1000 + 1000, `overhead ${over}`);
	assert.equal(res.result.timedOut, true);
	assert.ok(await waitDead(lastPid("ignoreterm")));
});

test("empty output: just the exit line", async () => {
	const res = await toolWith(fx.silent, {})([]);
	assert.equal(res.text, exitMarker(0, null));
	assert.equal(res.result.text, "");
});

test("invalid and binary UTF-8 output: replacement characters, no throw, bytes kept up to the cap", async () => {
	const res = await toolWith(fx.rawbytes, {})(["bin"]);
	assert.equal(res.result.text, "a\uFFFD\uFFFDb\uFFFD");
	assert.match(res.text, new RegExp(escapeRegExp(exitMarker(0, null)) + "$"));
});

test("a bad cwd gives a clear error naming it and tracks nothing", async () => {
	const bad = fx.dir + "/does/not/exist";
	const n = trackedChildCount();
	const before = fx.invocations().length;
	await assert.rejects(toolWith(fx.argvrec, {})([], undefined, bad), (e: unknown) => e instanceof Error && e.message.includes(bad) && /working directory/.test(e.message));
	await assert.rejects(toolWith(fx.argvrec, {})([], undefined, fx.argvrec), (e: unknown) => e instanceof Error && e.message.includes(fx.argvrec));
	assert.equal(trackedChildCount(), n);
	assert.equal(fx.invocations().length, before);
});

test("a program that cannot start reports an error and leaves nothing tracked", async () => {
	const run = tool(fx.argvrec);
	const n = trackedChildCount();
	fs.chmodSync(fx.argvrec, 0o644);
	try {
		await assert.rejects(run([]), /failed to start/);
	} finally {
		fs.chmodSync(fx.argvrec, 0o755);
	}
	assert.equal(trackedChildCount(), n);
});

test("a finished call leaves no tracked child", async () => {
	const n = trackedChildCount();
	await tool(fx.exitcode)(["0"]);
	assert.equal(trackedChildCount(), n);
});

test("tool description no longer claims nothing runs; stub error text is gone", () => {
	const p = buildPromptContribution("fx", cliConfig(fx.argvrec));
	const all = [p.description, p.promptSnippet, ...p.promptGuidelines].join("\n");
	assert.doesNotMatch(all, /not implemented|nothing was run/);
	assert.match(p.description, /Runs the pinned program/);
	assert.equal(Reflect.get(cliTemplate, "EXECUTION_NOT_IMPLEMENTED"), undefined);
});
