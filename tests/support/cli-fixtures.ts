import { chmodSync, mkdirSync, mkdtempSync, readFileSync, existsSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { AssertionError } from "node:assert";
import { asAbsDir, mkTmpDir, type AbsDir } from "./paths.ts";
import { createTemplateResolver, type TemplateResolver } from "../../extensions/subagent/tool-templates/registry.ts";
import { isRawJson, materializeAgent, renderFrontmatterEntries, type CliConfigInput, type FrontmatterValue, type RawJson } from "./agents.ts";

const SHEBANG = `#!${process.execPath}\n`;

export const FIXTURE_NAMES = ["argvrec", "sleeper", "flooder", "ignoreterm", "exitcode", "selfsignal", "slowterm", "holder", "floodignore", "rawbytes", "silent", "emitter", "partial", "grandparent", "detacher"] as const;
export type FixtureName = (typeof FIXTURE_NAMES)[number];

const PRELUDE = (dir: string): string => `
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
} as const satisfies Record<FixtureName, string>;

const PID_KINDS = ["sleeper", "ignoreterm", "slowterm", "holder", "floodignore", "partial", "grandparent", "detacher"] as const;
const CHILD_KINDS = ["holderchild", "grandchild", "detached"] as const;

export type PidRecord =
  | { readonly kind: (typeof PID_KINDS)[number]; readonly pid: number; readonly lstart: string }
  | { readonly kind: (typeof CHILD_KINDS)[number]; readonly pid: number; readonly ppid: number; readonly lstart: string };

export interface Invocation {
  readonly argv: readonly string[];
  readonly script: string;
  readonly pid: number;
  readonly ppid: number;
  readonly cwd: string;
}

export type CliFixtures = Readonly<Record<FixtureName, string>> & {
  readonly dir: AbsDir;
  readonly shellLink: string;
  readonly nodeLink: string;
  readonly invocationsLog: string;
  readonly pidsLog: string;
  invocations(): readonly Invocation[];
  pids(): readonly PidRecord[];
  cleanup(): void;
};

function fail(at: string, expected: string, found: unknown): never {
  throw new AssertionError({ message: `${at}: expected ${expected}, found ${JSON.stringify(found) ?? String(found)}` });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(o: Record<string, unknown>, k: string, at: string): number {
  const v = o[k];
  return typeof v === "number" ? v : fail(`${at}.${k}`, "a number", v);
}

function text(o: Record<string, unknown>, k: string, at: string): string {
  const v = o[k];
  return typeof v === "string" ? v : fail(`${at}.${k}`, "a string", v);
}

function isOneOf<const L extends readonly string[]>(list: L, v: string): v is L[number] {
  return list.some((x) => x === v);
}

export function parsePidRecord(v: unknown): PidRecord {
  if (!isRecord(v)) return fail("pid record", "an object", v);
  const kind = text(v, "kind", "pid record");
  const pid = num(v, "pid", "pid record");
  const lstart = text(v, "lstart", "pid record");
  if (isOneOf(PID_KINDS, kind)) return { kind, pid, lstart };
  if (isOneOf(CHILD_KINDS, kind)) return { kind, pid, ppid: num(v, "ppid", "pid record"), lstart };
  return fail("pid record.kind", "a known fixture kind", kind);
}

export function parseInvocation(v: unknown): Invocation {
  if (!isRecord(v)) return fail("invocation", "an object", v);
  const argv = v["argv"];
  if (!Array.isArray(argv)) return fail("invocation.argv", "an array", argv);
  return {
    argv: argv.map((a: unknown, i) => (typeof a === "string" ? a : fail(`invocation.argv[${i}]`, "a string", a))),
    script: text(v, "script", "invocation"),
    pid: num(v, "pid", "invocation"),
    ppid: num(v, "ppid", "invocation"),
    cwd: text(v, "cwd", "invocation"),
  };
}

const registered = new Set<Pick<CliFixtures, "pidsLog">>();
const removeOnExit = new Set<string>();

export function readJsonLines<T>(file: string, parse: (v: unknown) => T): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => parse(JSON.parse(l)));
}

function readValidPidRecords(file: string): PidRecord[] {
  if (!existsSync(file)) return [];
  const records: PidRecord[] = [];
  for (const l of readFileSync(file, "utf8").split("\n")) {
    if (l.length === 0) continue;
    try {
      records.push(parsePidRecord(JSON.parse(l)));
    } catch {}
  }
  return records;
}

export type PidRecordOf<K extends PidRecord["kind"]> = PidRecord & { readonly kind: K };

export function pidsOfKind<K extends PidRecord["kind"]>(fx: Pick<CliFixtures, "pids">, kind: K): PidRecordOf<K>[] {
  return fx.pids().filter((r): r is PidRecordOf<K> => r.kind === kind);
}

export function findKind<K extends PidRecord["kind"]>(records: readonly PidRecord[], kind: K): PidRecordOf<K> | undefined {
  return records.find((r): r is PidRecordOf<K> => r.kind === kind);
}

const psField = (field: string, pid: number): string => {
  try {
    return execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

export function killFixtureProcesses(fx: Pick<CliFixtures, "pidsLog">): void {
  for (const rec of readValidPidRecords(fx.pidsLog)) {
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

function fixturePaths(bin: string, dir: string): Record<FixtureName, string> {
  const paths: Partial<Record<FixtureName, string>> = {};
  for (const name of FIXTURE_NAMES) {
    const file = path.join(bin, name);
    writeFileSync(file, SHEBANG + PRELUDE(dir) + SCRIPTS[name]);
    chmodSync(file, 0o755);
    paths[name] = file;
  }
  const complete = (p: Partial<Record<FixtureName, string>>): p is Record<FixtureName, string> => FIXTURE_NAMES.every((n) => typeof p[n] === "string");
  if (!complete(paths)) throw new Error("cli fixtures: a fixture script was not written");
  return paths;
}

export function createCliFixturesIn(dirIn: string): CliFixtures {
  const dir = asAbsDir(dirIn);
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const paths = fixturePaths(bin, dir);
  const shellLink = path.join(bin, "harmless");
  symlinkSync("/bin/sh", shellLink);
  const nodeLink = path.join(bin, "tidy");
  symlinkSync(process.execPath, nodeLink);
  const pidsLog = path.join(dir, "pids.log");
  const invocationsLog = path.join(dir, "invocations.log");
  const fx: CliFixtures = {
    dir,
    ...paths,
    shellLink,
    nodeLink,
    invocationsLog,
    pidsLog,
    invocations: () => readJsonLines(invocationsLog, parseInvocation),
    pids: () => readJsonLines(pidsLog, parsePidRecord),
    cleanup: () => killFixtureProcesses(fx),
  };
  registered.add(fx);
  return fx;
}

export function makeCliFixtures(prefix = "cli-fixtures-"): CliFixtures {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  removeOnExit.add(dir);
  return createCliFixturesIn(dir);
}

export function cliConfig(binary: string, over: Partial<CliConfigInput> = {}): CliConfigInput {
  return {
    binary,
    subcommands: {
      "": { flags: { "--plain": "boolean", "--name": "value" }, positionals: { min: 0, max: 8 }, endOfOptions: true },
    },
    ...over,
  };
}

export function writeCliConfig(agentDir: string, toolName: string, config: CliConfigInput | RawJson): string {
  const toolsDir = path.join(agentDir, "tools");
  mkdirSync(toolsDir, { recursive: true });
  const file = path.join(toolsDir, `${toolName}.cli.json`);
  writeFileSync(file, JSON.stringify(isRawJson(config) ? config.value : config, null, 2));
  return file;
}

export interface CliAgentOptions {
  readonly cliConfigs?: Readonly<Record<string, CliConfigInput | RawJson>>;
  readonly tools?: readonly string[];
  readonly frontmatter?: Readonly<Record<string, FrontmatterValue>>;
  readonly body?: string;
}

export function writeCliAgent(agentsDir: string, name: string, { cliConfigs = {}, tools = [], frontmatter = {}, body = "cli agent" }: CliAgentOptions = {}): { dir: string; files: Record<string, string> } {
  const toolList = [...Object.keys(cliConfigs), ...tools];
  const { dir } = materializeAgent(agentsDir, name, {
    frontmatter: renderFrontmatterEntries({ name, description: `${name} test agent`, tools: toolList, ...frontmatter }),
    body,
    toolJson: {},
    localSkills: {},
  });
  const files: Record<string, string> = {};
  for (const [tool, cfg] of Object.entries(cliConfigs)) files[tool] = writeCliConfig(dir, tool, cfg);
  return { dir, files };
}

export function stubBinary(name = "jira-bin"): string {
  const file = path.join(mkTmpDir("cli-bin-"), name);
  writeFileSync(file, "#!/bin/true\n");
  chmodSync(file, 0o755);
  return file;
}

export function stubCliObj(extra: Partial<CliConfigInput> = {}, bin: string = stubBinary()): CliConfigInput {
  return { binary: bin, subcommands: { "issue view": { positionals: { min: 1, max: 1 } } }, ...extra };
}

export function stubCliCfg(extra: Partial<CliConfigInput> = {}, bin: string = stubBinary()): string {
  return JSON.stringify(stubCliObj(extra, bin));
}

export function makeChildDir(files: Readonly<Record<string, string>>, tools = "[jira]"): string {
  return materializeAgent(mkTmpDir("cli-child-"), "a", {
    frontmatter: `name: a\ndescription: d\ntools: ${tools}`,
    body: "body",
    rawToolFiles: files,
  }).dir;
}

export function makeResolver(): TemplateResolver {
  return createTemplateResolver(mkTmpDir("cli-tpl-"));
}
