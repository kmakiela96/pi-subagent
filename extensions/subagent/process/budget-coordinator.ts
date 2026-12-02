import * as fs from "node:fs";
import * as net from "node:net";
import { bestEffort } from "../shared/best-effort.ts";
import type { BudgetHandle } from "../shared/nesting.ts";
import {
	BudgetAbortedError,
	BudgetLostError,
	deferred,
	type Lease,
	type LeaseControl,
	makeLease,
	type BudgetPort,
} from "./budget-port.ts";
import { type BudgetSizing, type SlotKind, SlotPool, type Ticket } from "./budget-pool.ts";
import { encode, LineReader, MAX_BUDGET_LINE, newToken, parseClientMsg, tokenMatches, type ServerMsg } from "./budget-protocol.ts";

export const DEFAULT_MAX_CONNECTIONS = 64;
export const DEFAULT_MAX_OUTSTANDING = 256;
export const DEFAULT_HANDSHAKE_MS = 5000;

export interface CoordinatorOptions {
	readonly socketPath: string;
	readonly sizing: BudgetSizing;
	readonly token?: string;
	readonly maxConnections?: number;
	readonly maxOutstanding?: number;
	readonly handshakeMs?: number;
}

interface Conn {
	readonly socket: net.Socket;
	readonly reader: LineReader;
	readonly tickets: Map<number, Ticket>;
	authed: boolean;
	handshake: NodeJS.Timeout | null;
}

export class BudgetCoordinator implements BudgetPort {
	readonly handle: BudgetHandle;
	readonly lost: Promise<BudgetLostError>;
	private readonly pool: SlotPool;
	private readonly server: net.Server;
	private readonly conns = new Set<Conn>();
	private readonly local = new Set<LeaseControl>();
	private readonly localPending = new Set<(e: BudgetLostError) => void>();
	private readonly lostDeferred = deferred<BudgetLostError>();
	private readonly token: string;
	private readonly maxOutstanding: number;
	private readonly handshakeMs: number;
	private closed = false;

	private constructor(opts: CoordinatorOptions) {
		this.token = opts.token ?? newToken();
		this.pool = new SlotPool(opts.sizing);
		this.maxOutstanding = opts.maxOutstanding ?? DEFAULT_MAX_OUTSTANDING;
		this.handshakeMs = opts.handshakeMs ?? DEFAULT_HANDSHAKE_MS;
		this.handle = { socketPath: opts.socketPath, token: this.token };
		this.lost = this.lostDeferred.promise;
		this.server = net.createServer((socket) => this.onConnection(socket));
		this.server.maxConnections = opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
		this.server.on("error", () => undefined);
	}

	static start(opts: CoordinatorOptions): Promise<BudgetCoordinator> {
		return new Promise((resolve, reject) => {
			let c: BudgetCoordinator;
			try {
				c = new BudgetCoordinator(opts);
			} catch (e) {
				reject(e);
				return;
			}
			const onError = (e: Error) => reject(e);
			c.server.once("error", onError);
			c.server.listen(opts.socketPath, () => {
				c.server.off("error", onError);
				bestEffort("socket permissions are also protected by the 0700 directory", () => fs.chmodSync(opts.socketPath, 0o600));
				c.server.unref();
				resolve(c);
			});
		});
	}

	get held(): number {
		return this.pool.heldCount;
	}

	get waiting(): number {
		return this.pool.waitingCount;
	}

	get connections(): number {
		return this.conns.size;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	acquire(kind: SlotKind, signal?: AbortSignal): Promise<Lease> {
		if (this.closed) return Promise.reject(new BudgetLostError("budget coordinator is closed"));
		if (signal?.aborted) return Promise.reject(new BudgetAbortedError());
		const result = deferred<Lease>();
		const op = { done: false };
		const settle = (): boolean => {
			if (op.done) return false;
			op.done = true;
			this.localPending.delete(fail);
			signal?.removeEventListener("abort", onAbort);
			return true;
		};
		const fail = (e: Error): void => {
			if (settle()) result.reject(e);
		};
		const onAbort = (): void => {
			ticket.release();
			fail(new BudgetAbortedError());
		};
		const ticket = this.pool.request(kind, (granted) => {
			if (!settle()) return granted.release();
			const control = makeLease(kind, () => {
				this.local.delete(control);
				granted.release();
			});
			this.local.add(control);
			result.resolve(control.lease);
		});
		if (!op.done) {
			this.localPending.add(fail);
			signal?.addEventListener("abort", onAbort, { once: true });
		}
		return result.promise;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		const err = new BudgetLostError("budget coordinator was shut down");
		this.pool.close();
		for (const fail of [...this.localPending]) fail(err);
		for (const c of [...this.local]) c.markLost(err);
		this.local.clear();
		for (const conn of [...this.conns]) this.drop(conn);
		this.server.close();
		bestEffort("the socket file may already be gone", () => fs.unlinkSync(this.handle.socketPath));
		this.lostDeferred.resolve(err);
	}

	private onConnection(socket: net.Socket): void {
		if (this.closed) {
			socket.destroy();
			return;
		}
		const conn: Conn = { socket, reader: new LineReader(MAX_BUDGET_LINE), tickets: new Map(), authed: false, handshake: null };
		this.conns.add(conn);
		socket.setEncoding("utf8");
		socket.unref();
		conn.handshake = setTimeout(() => {
			if (!conn.authed) this.drop(conn);
		}, this.handshakeMs);
		conn.handshake.unref();
		socket.on("data", (chunk: string) => {
			const lines = conn.reader.push(chunk);
			if (lines === null) return this.reject(conn, "message too large");
			for (const line of lines) {
				const reason = this.handleLine(conn, line);
				if (reason !== null) return this.reject(conn, reason);
				if (!this.conns.has(conn)) return;
			}
		});
		socket.on("error", () => this.drop(conn));
		socket.on("close", () => this.drop(conn));
	}

	private handleLine(conn: Conn, line: string): string | null {
		const parsed = parseClientMsg(line);
		if (!parsed.ok) return parsed.reason;
		const { msg } = parsed;
		if (msg.op === "acquire") {
			if (!tokenMatches(this.token, msg.token)) return "unauthorized";
			if (conn.tickets.has(msg.id)) return "bad id";
			if (conn.tickets.size >= this.maxOutstanding) return "too many outstanding requests";
			conn.authed = true;
			conn.tickets.set(msg.id, this.pool.request(msg.kind, () => this.send(conn, { op: "grant", id: msg.id })));
			return null;
		}
		if (!conn.authed) return "unauthorized";
		conn.tickets.get(msg.id)?.release();
		conn.tickets.delete(msg.id);
		return null;
	}

	private send(conn: Conn, msg: ServerMsg): void {
		if (conn.socket.destroyed || !this.conns.has(conn)) return;
		conn.socket.write(encode(msg));
	}

	private reject(conn: Conn, reason: string): void {
		this.send(conn, { op: "error", reason });
		this.drop(conn, "flush");
	}

	private drop(conn: Conn, how: "now" | "flush" = "now"): void {
		if (!this.conns.delete(conn)) return;
		if (conn.handshake) clearTimeout(conn.handshake);
		for (const t of conn.tickets.values()) t.release();
		conn.tickets.clear();
		if (how === "flush") conn.socket.destroySoon();
		else conn.socket.destroy();
	}
}
