import { spawn } from "node:child_process";
import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildPromptContribution, effectiveLimits, MAX_ARGS, type CliConfig } from "./config.ts";
import { describeMatchFailure, matchArgv, MAX_TOKEN_BYTES } from "./matcher.ts";
import { knownDescendants, trackChild, untrackChild } from "../process/lifecycle.ts";
import { signalKnown } from "../process/tree.ts";
import { terminateGroup, type TerminateDeps } from "../process/watchdog.ts";

const PIPE_DRAIN_MS = 500;
const KILL_SLACK_MS = 400;

export const cliParams = Type.Object(
	{
		args: Type.Array(Type.String({ maxLength: MAX_TOKEN_BYTES }), {
			maxItems: MAX_ARGS,
			description: "Arguments passed to the program as separate literal strings",
		}),
	},
	{ additionalProperties: false },
);

export interface CliRunResult {
	text: string;
	timedOut: boolean;
	truncated: boolean;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
}

export function utf8Prefix(buf: Buffer, max: number): Buffer {
	if (buf.byteLength <= max) return buf;
	let end = max;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	return buf.subarray(0, end);
}

function trimIncompleteTail(buf: Buffer): Buffer {
	for (let back = 1; back <= Math.min(4, buf.byteLength); back++) {
		const b = buf[buf.byteLength - back];
		if ((b & 0xc0) === 0x80) continue;
		const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
		return need > back ? buf.subarray(0, buf.byteLength - back) : buf;
	}
	return buf;
}

function signalPgid(pid: number, sig: NodeJS.Signals): void {
	try {
		process.kill(-pid, sig);
	} catch {
		return;
	}
}

function groupAlive(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function formatCliResult(r: CliRunResult, timeoutMs: number, maxOutputBytes: number): string {
	let text = r.text;
	if (text.length > 0 && !text.endsWith("\n")) text += "\n";
	if (r.truncated) text += `[output truncated at ${maxOutputBytes} bytes]\n`;
	if (r.timedOut) text += `[timeout after ${timeoutMs} ms]\n`;
	text += `[exit code: ${r.exitCode ?? "none"}, signal: ${r.signal ?? "none"}]`;
	return text;
}

export async function runCli(
	realpath: string,
	argv: readonly string[],
	cwd: string,
	config: CliConfig,
	signal?: AbortSignal,
	deps?: TerminateDeps,
): Promise<{ result: CliRunResult; text: string }> {
	const limits = effectiveLimits(config);
	let cwdOk = false;
	try {
		cwdOk = fs.statSync(cwd).isDirectory();
	} catch {
		cwdOk = false;
	}
	if (!cwdOk) throw new Error(`failed to start the program: working directory does not exist or is not a directory: ${cwd}`);
	const child = spawn(realpath, [...argv], {
		cwd,
		shell: false,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
		env: process.env,
	});
	const pid = child.pid;
	if (pid) trackChild(pid);

	const chunks: Buffer[] = [];
	let total = 0;
	let truncated = false;
	let timedOut = false;
	let killing: Promise<void> | null = null;
	let killedAt = 0;
	let escalate: NodeJS.Timeout | undefined;
	let fallbackTerm: NodeJS.Timeout | undefined;
	const termAbort = new AbortController();
	const hardKill = () => {
		if (!pid) return;
		signalPgid(pid, "SIGKILL");
		signalKnown(knownDescendants(pid), "SIGKILL");
	};
	const kill = () => {
		if (killing || !pid) return;
		killedAt = Date.now();
		fallbackTerm = setTimeout(() => signalPgid(pid, "SIGTERM"), 2 * KILL_SLACK_MS);
		escalate = setTimeout(hardKill, limits.killGraceMs + KILL_SLACK_MS);
		killing = terminateGroup(pid, limits.killGraceMs, undefined, deps, termAbort.signal).catch(() => undefined);
	};
	const onData = (data: Buffer) => {
		if (truncated) return;
		const room = limits.maxOutputBytes - total;
		if (data.byteLength > room) {
			if (room > 0) chunks.push(data.subarray(0, room));
			total = limits.maxOutputBytes;
			truncated = true;
			kill();
			return;
		}
		chunks.push(data);
		total += data.byteLength;
	};
	child.stdout?.on("data", onData);
	child.stderr?.on("data", onData);

	const timer = setTimeout(() => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		timedOut = true;
		kill();
	}, limits.timeoutMs);
	const onAbort = () => kill();
	if (signal) {
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}

	let spawnError: Error | null = null;
	const exit = await new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve) => {
		let drain: NodeJS.Timeout | null = null;
		let done = false;
		const finish = (code: number | null, sig: NodeJS.Signals | null) => {
			if (done) return;
			done = true;
			if (drain) clearTimeout(drain);
			resolve({ code, sig });
		};
		child.on("error", (err) => {
			spawnError = err;
			finish(null, null);
		});
		child.on("close", (code, sig) => finish(code, sig));
		child.on("exit", (code, sig) => {
			clearTimeout(timer);
			drain = setTimeout(() => finish(code, sig), PIPE_DRAIN_MS);
		});
	});
	clearTimeout(timer);
	signal?.removeEventListener("abort", onAbort);
	child.stdout?.destroy();
	child.stderr?.destroy();
	if (spawnError) {
		try {
			termAbort.abort();
			clearTimeout(fallbackTerm);
			clearTimeout(escalate);
		} finally {
			if (pid) untrackChild(pid);
		}
		throw new Error(`failed to start the program: ${(spawnError as Error).message}`);
	}
	if (pid) {
		try {
			const killStartedBeforeExit = killing !== null;
			if (!killing) kill();
			let cap: NodeJS.Timeout | undefined;
			let poll: NodeJS.Timeout | undefined;
			const capped = new Promise<"late">((resolve) => {
				cap = setTimeout(() => resolve("late"), Math.max(0, killedAt + limits.killGraceMs + KILL_SLACK_MS - Date.now()));
			});
			const gone = new Promise<"gone">((resolve) => {
				if (!killStartedBeforeExit) return;
				poll = setInterval(() => {
					if (groupAlive(pid)) return;
					for (const p of knownDescendants(pid).keys()) if (pidAlive(p)) return;
					resolve("gone");
				}, 25);
			});
			const outcome = await Promise.race([killing, capped, gone]);
			clearTimeout(cap);
			clearInterval(poll);
			if (outcome === "late" || outcome === "gone") termAbort.abort();
			clearTimeout(fallbackTerm);
			if (groupAlive(pid)) signalPgid(pid, "SIGTERM");
			while (groupAlive(pid) && Date.now() < killedAt + limits.killGraceMs) await new Promise((r) => setTimeout(r, 50));
			if (outcome === "late" || groupAlive(pid)) hardKill();
		} finally {
			termAbort.abort();
			clearTimeout(fallbackTerm);
			clearTimeout(escalate);
			untrackChild(pid);
		}
	}

	const joined = utf8Prefix(Buffer.concat(chunks), limits.maxOutputBytes);
	const body = truncated ? trimIncompleteTail(joined) : joined;
	const result: CliRunResult = { text: body.toString("utf8"), timedOut, truncated, exitCode: exit.code, signal: exit.sig };
	return { result, text: formatCliResult(result, limits.timeoutMs, limits.maxOutputBytes) };
}

export function installCliTool(pi: ExtensionAPI, tool: string, config: CliConfig, realpath: string): string {
	const prompt = buildPromptContribution(tool, config);
	pi.registerTool({
		name: tool,
		label: tool,
		description: prompt.description,
		promptSnippet: prompt.promptSnippet,
		promptGuidelines: prompt.promptGuidelines,
		parameters: cliParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const matched = matchArgv(config, params.args);
			if (!matched.ok) throw new Error(`${tool}: ${describeMatchFailure(matched)}`);
			const { text } = await runCli(realpath, params.args, ctx?.cwd ?? process.cwd(), config, signal);
			return { content: [{ type: "text", text }], details: {} };
		},
	});
	return tool;
}
