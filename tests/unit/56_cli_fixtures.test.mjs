import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { importSrc } from "../support/src.mjs";
import { mkTmpDir } from "../support/paths.mjs";
import { pathToFileURL } from "node:url";
import { makeCliFixtures, createCliFixturesIn, cliConfig, writeCliAgent, writeCliConfig } from "../support/cli-fixtures.mjs";

const cli = await importSrc("cli/config.ts");
const fx = makeCliFixtures();
after(() => fx.cleanup());

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const pgid = (pid) => Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)]).toString().trim());
const cpuSeconds = (pid) => {
	const parts = execFileSync("ps", ["-o", "cputime=", "-p", String(pid)]).toString().trim().split(":");
	return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, tries = 100) => {
	for (let i = 0; i < tries; i++) {
		const v = fn();
		if (v) return v;
		await sleep(100);
	}
	return fn();
};
const waitDead = async (pid) => {
	for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
};
const ctx = (tool) => ({ agentTools: [tool], templateNames: ["write"], knownExtensionTools: {} });

test("argvrec records exact argv with metacharacters and every invocation", () => {
	const args = ["$(id)", "a b", ";rm -rf /", "`x`", "*", "--", "-n=1", "", "é\"'\\"];
	const r = spawnSync(fx.argvrec, args, { encoding: "utf8" });
	assert.equal(r.status, 0);
	spawnSync(fx.argvrec, [], { encoding: "utf8" });
	const inv = fx.invocations();
	assert.equal(inv.length, 2);
	assert.deepEqual(inv[0].argv, args);
	assert.deepEqual(inv[1].argv, []);
	assert.equal(inv[0].ppid, process.pid);
});

test("fixtures have non-interpreter basenames and pass validateCliConfig", () => {
	for (const name of ["argvrec", "sleeper", "flooder", "grandparent", "detacher", "ignoreterm", "exitcode", "selfsignal", "partial", "slowterm", "holder", "floodignore", "rawbytes", "silent"]) {
		const res = cli.validateCliConfig(`/a/tools/${name}.cli.json`, cliConfig(fx[name]), ctx(name));
		assert.deepEqual(res.errors, [], name);
		assert.equal(res.realpath, fs.realpathSync(fx[name]));
	}
});

test("shell and interpreter symlinks are rejected by the binary check", () => {
	for (const [name, p] of [["harmless", fx.shellLink], ["tidy", fx.nodeLink]]) {
		const res = cli.validateCliConfig(`/a/tools/${name}.cli.json`, cliConfig(p), ctx(name));
		assert.ok(res.errors.length > 0, name);
		assert.match(res.errors.join("\n"), /not a shell or general-purpose interpreter.*on the interpreter denylist/);
	}
});

test("sleeper outlives a short timeout and is killable", async () => {
	const r = spawnSync(fx.sleeper, ["60000"], { timeout: 2000, encoding: "utf8", killSignal: "SIGKILL" });
	assert.equal(r.status, null);
	const rec = fx.pids().find((p) => p.kind === "sleeper");
	assert.ok(rec);
	await waitDead(rec.pid);
	assert.equal(alive(rec.pid), false);
	const quick = spawnSync(fx.sleeper, ["50"], { encoding: "utf8" });
	assert.equal(quick.status, 0);
});

test("flooder exceeds a given cap across stdout and stderr", () => {
	const cap = 65536;
	const r = spawnSync(fx.flooder, [String(cap * 2)], { encoding: "buffer", maxBuffer: 1 << 24 });
	assert.equal(r.status, 0);
	assert.equal(r.stdout.length + r.stderr.length, cap * 2);
	assert.ok(r.stdout.length > 0 && r.stderr.length > 0);
});

test("grandparent reports a live grandchild in its own process group", async () => {
	const r = spawnSync(fx.grandparent, ["exit"], { encoding: "utf8" });
	const info = JSON.parse(r.stdout);
	try {
		assert.ok(Number.isInteger(info.grandchild) && info.grandchild !== info.pid);
		assert.ok(alive(info.grandchild));
		assert.equal(pgid(info.grandchild), pgid(process.pid));
	} finally {
		try {
			process.kill(info.grandchild, "SIGKILL");
		} catch {}
		await waitDead(info.grandchild);
	}
});

test("detacher child lives in a different process group and session than its parent", async () => {
	const child = spawn(fx.detacher, [], { stdio: ["ignore", "pipe", "ignore"] });
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	let detached;
	try {
		await waitFor(() => out.includes("\n"));
		const info = JSON.parse(out);
		detached = info.detached;
		assert.equal(info.pid, child.pid);
		assert.ok(alive(detached));
		assert.notEqual(pgid(detached), pgid(info.pid));
		assert.equal(pgid(detached), detached);
		assert.equal(pgid(info.pid), pgid(process.pid));
	} finally {
		child.kill("SIGKILL");
		if (detached) {
			try {
				process.kill(detached, "SIGKILL");
			} catch {}
			await waitDead(detached);
		}
	}
});

test("ignoreterm survives SIGTERM and dies only on SIGKILL", async () => {
	const child = spawn(fx.ignoreterm, [], { stdio: ["ignore", "pipe", "ignore"] });
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	try {
		await waitFor(() => out.includes("\n"));
		assert.equal(Number(out.split(" ")[1]), child.pid);
		child.kill("SIGTERM");
		await sleep(500);
		assert.equal(child.exitCode, null);
		assert.equal(child.signalCode, null);
		assert.ok(alive(child.pid));
		child.kill("SIGKILL");
		await waitFor(() => child.signalCode);
		assert.equal(child.signalCode, "SIGKILL");
	} finally {
		child.kill("SIGKILL");
	}
});

test("exitcode exits with the given numeric code and prints", () => {
	for (const code of [0, 1, 7, 42]) {
		const r = spawnSync(fx.exitcode, [String(code)], { encoding: "utf8" });
		assert.equal(r.status, code);
		assert.equal(r.stdout, `exiting ${code}\n`);
	}
});

test("selfsignal prints then dies from the named signal", () => {
	for (const sig of ["SIGTERM", "SIGKILL"]) {
		const r = spawnSync(fx.selfsignal, [sig], { encoding: "utf8", timeout: 20000 });
		assert.equal(r.status, null);
		assert.equal(r.signal, sig);
		assert.equal(r.stdout, `signalling ${sig}\n`);
	}
});

test("partial prints stdout and stderr then hangs until killed", async () => {
	const child = spawn(fx.partial, [], { stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	let err = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (err += d));
	try {
		await waitFor(() => out.includes("\n") && err.includes("\n"));
		assert.equal(out, "partial-out\n");
		assert.equal(err, "partial-err\n");
		await sleep(300);
		assert.equal(child.exitCode, null);
		assert.equal(child.signalCode, null);
	} finally {
		child.kill("SIGKILL");
	}
});

test("flooder blocks on backpressure instead of spinning, and dies when killed", async () => {
	const child = spawn(fx.flooder, [String(1 << 30)], { stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.pause();
	child.stderr.pause();
	try {
		await sleep(1500);
		assert.equal(child.exitCode, null);
		assert.ok(cpuSeconds(child.pid) < 0.5, "flooder consumed cpu while blocked");
	} finally {
		child.kill("SIGKILL");
	}
	await waitFor(() => child.signalCode);
	assert.equal(alive(child.pid), false);
});

test("flooder exits quietly with 0 when the reader closes the pipes", async () => {
	const child = spawn(fx.flooder, [String(1 << 30)], { stdio: ["ignore", "pipe", "pipe"] });
	let err = "";
	child.stderr.on("data", (d) => (err += d));
	try {
		await sleep(200);
		child.stdout.destroy();
		child.stderr.destroy();
		await waitFor(() => child.exitCode !== null);
		assert.equal(child.exitCode, 0);
	} finally {
		child.kill("SIGKILL");
	}
});

test("argvrec records its script path and arguments with newlines and empties", () => {
	const args = ["a\nb", "", "\n", "x\r\ny", ""];
	const before = fx.invocations().length;
	const r = spawnSync(fx.argvrec, args, { encoding: "utf8" });
	assert.equal(r.status, 0);
	const inv = fx.invocations();
	assert.equal(inv.length, before + 1);
	const last = inv[inv.length - 1];
	assert.deepEqual(last.argv, args);
	assert.equal(last.script, fx.argvrec);
});

test("createCliFixturesIn builds fixtures in a given directory and leaves it in place", () => {
	const dir = mkTmpDir("cli-fixtures-in-");
	const mine = createCliFixturesIn(dir);
	assert.equal(mine.dir, dir);
	assert.ok(mine.argvrec.startsWith(path.join(dir, "bin")));
	const r = spawnSync(mine.exitcode, ["3"], { encoding: "utf8" });
	assert.equal(r.status, 3);
	mine.cleanup();
	assert.ok(fs.existsSync(mine.argvrec));
});

test("processes recorded by a crashing process are killed on its exit", async () => {
	const dir = mkTmpDir("cli-crash-");
	const script = path.join(dir, "crash.mjs");
	const mod = pathToFileURL(path.resolve(import.meta.dirname, "../support/cli-fixtures.mjs")).href;
	fs.writeFileSync(
		script,
		`import { makeCliFixtures } from ${JSON.stringify(mod)};
import { spawn } from "node:child_process";
const fx = makeCliFixtures();
const c = spawn(fx.sleeper, ["60000"], { stdio: "ignore", detached: true });
c.unref();
for (let i = 0; i < 200 && !fx.pids().some((p) => p.kind === "sleeper"); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
process.stdout.write(JSON.stringify({ dir: fx.dir, pid: fx.pids().find((p) => p.kind === "sleeper").pid }));
process.exit(1);
`,
	);
	const env = { ...process.env };
	for (const k of Object.keys(env)) if (k.startsWith("PI_SUBAGENT_")) delete env[k];
	const r = spawnSync(process.execPath, [script], { encoding: "utf8", env });
	assert.equal(r.status, 1);
	const info = JSON.parse(r.stdout);
	await waitDead(info.pid);
	assert.equal(alive(info.pid), false);
	assert.equal(fs.existsSync(info.dir), false);
});

test("writeCliAgent writes AGENT.md and a *.cli.json usable by validateCliConfig", () => {
	const agents = mkTmpDir("cli-agents-");
	const { dir, files } = writeCliAgent(agents, "worker", { cliConfigs: { argvrec: cliConfig(fx.argvrec) }, tools: ["read"] });
	assert.ok(fs.existsSync(path.join(dir, "AGENT.md")));
	assert.equal(files.argvrec, path.join(dir, "tools", "argvrec.cli.json"));
	const data = JSON.parse(fs.readFileSync(files.argvrec, "utf8"));
	assert.deepEqual(cli.validateCliConfig(files.argvrec, data, { agentTools: ["argvrec", "read"], templateNames: ["write"], knownExtensionTools: {} }).errors, []);
	const extra = writeCliConfig(dir, "sleeper", cliConfig(fx.sleeper));
	assert.ok(extra.endsWith("sleeper.cli.json"));
});
