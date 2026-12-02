import * as net from "node:net";
import type { BudgetHandle } from "../shared/nesting.ts";
import {
	BudgetAbortedError,
	BudgetClosedError,
	BudgetLostError,
	deferred,
	type Deferred,
	type Lease,
	type LeaseControl,
	makeLease,
	type BudgetPort,
} from "./budget-port.ts";
import type { SlotKind } from "./budget-pool.ts";
import { assertNever, type ClientMsg, encode, LineReader, MAX_BUDGET_LINE, parseServerMsg } from "./budget-protocol.ts";

export interface ConnectOptions {
	readonly connectTimeoutMs?: number;
}

interface PendingAcquire {
	readonly kind: SlotKind;
	readonly result: Deferred<Lease>;
}

type ClientState =
	| { readonly kind: "open" }
	| { readonly kind: "closed" }
	| { readonly kind: "lost"; readonly error: BudgetLostError };

export class BudgetClient implements BudgetPort {
	readonly lost: Promise<BudgetLostError>;
	private readonly lostDeferred = deferred<BudgetLostError>();
	private readonly socket: net.Socket;
	private readonly reader = new LineReader(MAX_BUDGET_LINE);
	private readonly token: string;
	private readonly pending = new Map<number, PendingAcquire>();
	private readonly leases = new Map<number, LeaseControl>();
	private nextId = 1;
	private state: ClientState = { kind: "open" };
	private serverReason: string | null = null;

	private constructor(socket: net.Socket, token: string) {
		this.socket = socket;
		this.token = token;
		this.lost = this.lostDeferred.promise;
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => this.onData(chunk));
		socket.on("error", () => undefined);
		socket.on("close", () => this.finish());
	}

	static connect(handle: BudgetHandle, { connectTimeoutMs = 5000 }: ConnectOptions = {}): Promise<BudgetClient> {
		return new Promise((resolve, reject) => {
			const socket = net.createConnection(handle.socketPath);
			const timer = setTimeout(() => {
				socket.destroy();
				reject(new BudgetLostError("budget coordinator did not accept the connection in time"));
			}, connectTimeoutMs);
			timer.unref();
			socket.once("error", () => {
				clearTimeout(timer);
				reject(new BudgetLostError("budget coordinator is unreachable"));
			});
			socket.once("connect", () => {
				clearTimeout(timer);
				socket.removeAllListeners("error");
				socket.unref();
				resolve(new BudgetClient(socket, handle.token));
			});
		});
	}

	get isLost(): boolean {
		return this.state.kind === "lost";
	}

	acquire(kind: SlotKind, signal?: AbortSignal): Promise<Lease> {
		if (this.state.kind === "lost") return Promise.reject(this.state.error);
		if (this.state.kind === "closed") return Promise.reject(new BudgetClosedError());
		if (signal?.aborted) return Promise.reject(new BudgetAbortedError());
		const id = this.nextId++;
		const result = deferred<Lease>();
		const onAbort = (): void => {
			if (!this.pending.delete(id)) return;
			this.syncRef();
			this.write({ op: "release", id });
			result.reject(new BudgetAbortedError());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		this.pending.set(id, { kind, result });
		this.socket.ref();
		this.write({ op: "acquire", id, kind, token: this.token });
		const detach = (): void => signal?.removeEventListener("abort", onAbort);
		return result.promise.finally(detach);
	}

	close(): void {
		if (this.state.kind !== "open") return;
		this.state = { kind: "closed" };
		this.failPending(new BudgetClosedError());
		this.socket.destroy();
	}

	private syncRef(): void {
		if (this.pending.size === 0) this.socket.unref();
	}

	private write(msg: ClientMsg): void {
		if (!this.socket.destroyed) this.socket.write(encode(msg));
	}

	private onData(chunk: string): void {
		const lines = this.reader.push(chunk);
		if (lines === null) {
			this.serverReason = "the coordinator sent an oversized message";
			this.socket.destroy();
			return;
		}
		for (const line of lines) {
			const msg = parseServerMsg(line);
			if (!msg) continue;
			switch (msg.op) {
				case "error":
					this.serverReason = msg.reason;
					break;
				case "grant":
					this.onGrant(msg.id);
					break;
				default:
					assertNever(msg);
			}
		}
	}

	private onGrant(id: number): void {
		const p = this.pending.get(id);
		if (!p) return;
		this.pending.delete(id);
		this.syncRef();
		const control = makeLease(p.kind, () => {
			this.leases.delete(id);
			this.write({ op: "release", id });
		});
		this.leases.set(id, control);
		p.result.resolve(control.lease);
	}

	private failPending(err: Error): void {
		const all = [...this.pending.values()];
		this.pending.clear();
		for (const p of all) p.result.reject(err);
	}

	private finish(): void {
		if (this.state.kind !== "open") return;
		const reason = this.serverReason;
		const error = new BudgetLostError(reason ? `budget coordinator connection was lost (${reason})` : "budget coordinator connection was lost");
		this.state = { kind: "lost", error };
		this.failPending(error);
		for (const c of this.leases.values()) c.markLost(error);
		this.leases.clear();
		this.lostDeferred.resolve(error);
	}
}
