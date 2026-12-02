import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./paths.ts";
import { BudgetCoordinator, type CoordinatorOptions } from "../../extensions/subagent/process/budget-coordinator.ts";
import type { BudgetHandle } from "../../extensions/subagent/shared/nesting.ts";

const dirs: string[] = [];
test.after(() => {
	for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

export function tmpDir(prefix = "sbt-"): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	dirs.push(d);
	return d;
}

export async function startCoordinator(capacity: number, { leafReserve = 0, ...extra }: Omit<Partial<CoordinatorOptions>, "sizing"> & { leafReserve?: number } = {}): Promise<BudgetCoordinator> {
	const c = await BudgetCoordinator.start({ socketPath: path.join(tmpDir(), "b.sock"), sizing: { capacity, leafReserve }, ...extra });
	test.after(() => c.close());
	return c;
}

export async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}

export interface RawClient {
	readonly lines: string[];
	readonly closed: Promise<void>;
	isClosed(): boolean;
	send(msg: object | string): void;
	destroy(): void;
}

export function rawClient(handle: BudgetHandle): Promise<RawClient> {
	return new Promise((resolve, reject) => {
		const lines: string[] = [];
		let buf = "";
		let closedFlag = false;
		const socket = net.createConnection(handle.socketPath);
		const closed = new Promise<void>((r) => socket.once("close", () => r()));
		socket.setEncoding("utf8");
		socket.on("data", (d: string) => {
			buf += d;
			const parts = buf.split("\n");
			buf = parts.pop() ?? "";
			lines.push(...parts);
		});
		socket.on("error", () => undefined);
		socket.once("close", () => {
			closedFlag = true;
		});
		socket.once("error", reject);
		socket.once("connect", () =>
			resolve({
				lines,
				closed,
				isClosed: () => closedFlag,
				send: (msg) => void socket.write(typeof msg === "string" ? msg : `${JSON.stringify(msg)}\n`),
				destroy: () => void socket.destroy(),
			}),
		);
	});
}

export async function refusal(handle: BudgetHandle, data: string): Promise<string> {
	const c = await rawClient(handle);
	c.send(data);
	await c.closed;
	const last = c.lines.at(-1);
	assert.ok(last, "no reply before the connection closed");
	const msg: unknown = JSON.parse(last);
	assert.ok(typeof msg === "object" && msg !== null && "op" in msg && msg.op === "error" && "reason" in msg && typeof msg.reason === "string", last);
	return msg.reason;
}

export function moduleUrl(rel: string): string {
	return pathToFileURL(path.join(REPO_ROOT, "extensions/subagent", rel)).href;
}

export interface ChildProcess {
	readonly pid: number;
	readonly firstLine: string;
	readonly exited: Promise<void>;
}

export function fromChild(script: string, arg: string): Promise<ChildProcess> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script, arg], { stdio: ["ignore", "pipe", "inherit"] });
		const exited = new Promise<void>((r) => child.on("exit", () => r()));
		let buf = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (d: string) => {
			buf += d;
			if (buf.includes("\n")) resolve({ pid: child.pid ?? -1, firstLine: buf.trim(), exited });
		});
		child.on("error", reject);
		test.after(() => child.kill("SIGKILL"));
	});
}
