import { chmodSync, mkdirSync, mkdtempSync, readFileSync, existsSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeAgent } from "./helpers.mjs";

const SHEBANG = `#!${process.execPath}\n`;

const PRELUDE = (dir) => `
const fs = require("node:fs");
const { spawn, execFileSync } = require("node:child_process");
const DIR = ${JSON.stringify(dir)};
const lstartOf = (pid) => { try { return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return ""; } };
const note = (kind, extra) => {
	const rec = { kind, pid: process.pid, ...extra };
	rec.lstart = lstartOf(rec.pid);
	fs.appendFileSync(DIR + "/pids.log", JSON.stringify(rec) + "\\n");
};
const argv = process.argv.slice(2);
`;

const SCRIPTS = {
	argvrec: `
fs.appendFileSync(DIR + "/invocations.log", JSON.stringify({ argv, script: process.argv[1], pid: process.pid, ppid: process.ppid, cwd: process.cwd() }) + "\\n");
process.stdout.write("recorded " + argv.length + "\\n");
`,
	sleeper: `
note("sleeper", {});
const ms = Number(argv[0] ?? 60000);
process.stdout.write("sleeping " + process.pid + "\\n");
setTimeout(() => process.exit(0), ms);
`,
	flooder: `
const total = Number(argv[0] ?? 1048576);
const line = "x".repeat(1023) + "\\n";
let written = 0;
let toggle = false;
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
while (written < total) {
	const chunk = line.slice(0, Math.min(line.length, total - written));
	try {
		fs.writeSync(toggle ? 2 : 1, chunk);
	} catch (e) {
		if (e.code === "EAGAIN") {
			pause();
			continue;
		}
		if (e.code === "EPIPE") process.exit(0);
		process.exit(3);
	}
	written += chunk.length;
	toggle = !toggle;
}
`,
	ignoreterm: `
process.on("SIGTERM", () => {});
note("ignoreterm", {});
process.stdout.write("ignoring " + process.pid + "\\n");
setTimeout(() => process.exit(0), 60000);
`,
	exitcode: `
process.stdout.write("exiting " + argv[0] + "\\n");
process.exitCode = Number(argv[0] ?? 0);
`,
	selfsignal: `
process.stdout.write("signalling " + argv[0] + "\\n");
process.kill(process.pid, argv[0] ?? "SIGTERM");
setTimeout(() => process.exit(0), 60000);
`,
	slowterm: `
note("slowterm", {});
process.stdout.write("slowterm-start\\n");
process.on("SIGTERM", () => setTimeout(() => { process.stdout.write("slowterm-bye\\n"); process.exit(0); }, Number(argv[0] ?? 300)));
setTimeout(() => process.exit(0), 60000);
`,
	holder: `
note("holder", {});
const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},4000)"], { stdio: ["ignore", "inherit", "inherit"] });
note("holderchild", { pid: child.pid, ppid: process.pid });
process.stdout.write("holder-out\\n");
setTimeout(() => process.exit(0), Number(argv[0] ?? 300));
`,
	floodignore: `
process.on("SIGTERM", () => {});
note("floodignore", {});
fs.writeSync(1, "y".repeat(4000));
setTimeout(() => process.exit(0), 60000);
`,
	rawbytes: `
fs.writeSync(1, Buffer.from(argv[0] === "bin" ? [0x61, 0xff, 0xfe, 0x62, 0xc3] : []));
`,
	silent: `
`,
	emitter: `
process.stdout.write((argv[0] ?? "x").repeat(Number(argv[1] ?? 1)));
`,
	partial: `
note("partial", {});
fs.writeSync(1, "partial-out\\n");
fs.writeSync(2, "partial-err\\n");
setTimeout(() => process.exit(0), 60000);
`,
	grandparent: `
const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { stdio: "ignore" });
note("grandparent", {});
note("grandchild", { pid: child.pid, ppid: process.pid });
process.stdout.write(JSON.stringify({ pid: process.pid, grandchild: child.pid }) + "\\n");
if (argv[0] === "exit") process.exit(0);
setTimeout(() => process.exit(0), 60000);
`,
	detacher: `
const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { stdio: "ignore", detached: true });
child.unref();
note("detacher", {});
note("detached", { pid: child.pid, ppid: process.pid });
process.stdout.write(JSON.stringify({ pid: process.pid, detached: child.pid }) + "\\n");
if (argv[0] === "exit") process.exit(0);
if (argv[0] === "late") setTimeout(() => process.exit(0), 1600);
else
setTimeout(() => process.exit(0), 60000);
`,
};

const registered = new Set();
const removeOnExit = new Set();

export function readJsonLines(file) {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((l) => l.length > 0)
		.map((l) => JSON.parse(l));
}

const psField = (field, pid) => {
	try {
		return execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return "";
	}
};

export function killFixtureProcesses(fx) {
	for (const rec of readJsonLines(fx.pidsLog)) {
		if (!rec.lstart || !Number.isInteger(rec.pid) || rec.pid === process.pid) continue;
		if (psField("lstart", rec.pid) !== rec.lstart) continue;
		const leader = Number(psField("pgid", rec.pid)) === rec.pid;
		try {
			process.kill(leader ? -rec.pid : rec.pid, "SIGKILL");
		} catch {}
	}
}

process.once("exit", () => {
	for (const fx of registered) killFixtureProcesses(fx);
	for (const dir of removeOnExit) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

export function createCliFixturesIn(dir) {
	const bin = path.join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	const paths = {};
	for (const [name, body] of Object.entries(SCRIPTS)) {
		const file = path.join(bin, name);
		writeFileSync(file, SHEBANG + PRELUDE(dir) + body);
		chmodSync(file, 0o755);
		paths[name] = file;
	}
	const shellLink = path.join(bin, "harmless");
	symlinkSync("/bin/sh", shellLink);
	const nodeLink = path.join(bin, "tidy");
	symlinkSync(process.execPath, nodeLink);
	const fx = {
		dir,
		...paths,
		shellLink,
		nodeLink,
		invocationsLog: path.join(dir, "invocations.log"),
		pidsLog: path.join(dir, "pids.log"),
		invocations: () => readJsonLines(path.join(dir, "invocations.log")),
		pids: () => readJsonLines(path.join(dir, "pids.log")),
		cleanup: () => killFixtureProcesses(fx),
	};
	registered.add(fx);
	return fx;
}

export function makeCliFixtures(prefix = "cli-fixtures-") {
	const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
	removeOnExit.add(dir);
	return createCliFixturesIn(dir);
}

export function cliConfig(binary, over = {}) {
	return {
		binary,
		subcommands: {
			"": { flags: { "--plain": "boolean", "--name": "value" }, positionals: { min: 0, max: 8 }, endOfOptions: true },
		},
		...over,
	};
}

export function writeCliConfig(agentDir, toolName, config) {
	const toolsDir = path.join(agentDir, "tools");
	mkdirSync(toolsDir, { recursive: true });
	const file = path.join(toolsDir, `${toolName}.cli.json`);
	writeFileSync(file, JSON.stringify(config, null, 2));
	return file;
}

export function writeCliAgent(agentsDir, name, { cliConfigs = {}, tools = [], frontmatter = {}, body = "cli agent" } = {}) {
	const toolList = [...Object.keys(cliConfigs), ...tools];
	const dir = writeAgent(agentsDir, name, {
		frontmatter: { name, description: `${name} test agent`, tools: toolList, ...frontmatter },
		body,
	});
	const files = {};
	for (const [tool, cfg] of Object.entries(cliConfigs)) files[tool] = writeCliConfig(dir, tool, cfg);
	return { dir, files };
}
