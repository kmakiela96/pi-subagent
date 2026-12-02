import { randomBytes, timingSafeEqual } from "node:crypto";
import { isSlotKind, type SlotKind } from "./budget-pool.ts";

export const MAX_BUDGET_LINE = 512;
const MAX_ID = 2 ** 31 - 1;

export interface AcquireMsg {
	readonly op: "acquire";
	readonly id: number;
	readonly kind: SlotKind;
	readonly token: string;
}

export interface ReleaseMsg {
	readonly op: "release";
	readonly id: number;
}

export type ClientMsg = AcquireMsg | ReleaseMsg;

export interface GrantMsg {
	readonly op: "grant";
	readonly id: number;
}

export interface ErrorMsg {
	readonly op: "error";
	readonly reason: string;
}

export type ServerMsg = GrantMsg | ErrorMsg;

export type ParsedClientMsg = { readonly ok: true; readonly msg: ClientMsg } | { readonly ok: false; readonly reason: string };

export function assertNever(x: never): never {
	throw new Error(`unexpected value ${JSON.stringify(x)}`);
}

export function newToken(): string {
	return randomBytes(24).toString("hex");
}

export function tokenMatches(expected: string, given: string): boolean {
	const a = Buffer.from(expected);
	const b = Buffer.from(given);
	return a.length === b.length && timingSafeEqual(a, b);
}

export function isId(v: unknown): v is number {
	return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_ID;
}

function parseObject(line: string): Record<string, unknown> | null {
	let v: unknown;
	try {
		v = JSON.parse(line);
	} catch {
		return null;
	}
	return typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null;
}

export function parseClientMsg(line: string): ParsedClientMsg {
	const o = parseObject(line);
	if (!o) return { ok: false, reason: "malformed message" };
	const { op, id, kind, token } = o;
	if (op === "acquire") {
		if (typeof token !== "string") return { ok: false, reason: "unauthorized" };
		if (!isSlotKind(kind)) return { ok: false, reason: "unknown kind" };
		if (!isId(id)) return { ok: false, reason: "bad id" };
		return { ok: true, msg: { op, id, kind, token } };
	}
	if (op === "release") {
		if (!isId(id)) return { ok: false, reason: "bad id" };
		return { ok: true, msg: { op, id } };
	}
	return { ok: false, reason: "unknown operation" };
}

export function parseServerMsg(line: string): ServerMsg | null {
	const o = parseObject(line);
	if (!o) return null;
	if (o["op"] === "grant" && isId(o["id"])) return { op: "grant", id: o["id"] };
	if (o["op"] === "error" && typeof o["reason"] === "string") return { op: "error", reason: o["reason"].slice(0, 80) };
	return null;
}

export function encode(msg: ClientMsg | ServerMsg): string {
	return `${JSON.stringify(msg)}\n`;
}

export class LineReader {
	private buf = "";
	private readonly maxBytes: number;

	constructor(maxBytes: number) {
		this.maxBytes = maxBytes;
	}

	push(chunk: string): string[] | null {
		this.buf += chunk;
		const lines: string[] = [];
		for (;;) {
			const i = this.buf.indexOf("\n");
			if (i === -1) break;
			const line = this.buf.slice(0, i);
			if (Buffer.byteLength(line, "utf8") > this.maxBytes) return null;
			lines.push(line);
			this.buf = this.buf.slice(i + 1);
		}
		return Buffer.byteLength(this.buf, "utf8") > this.maxBytes ? null : lines;
	}
}
