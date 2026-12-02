import type { SlotKind } from "./budget-pool.ts";

export class BudgetLostError extends Error {
	readonly kind = "lost";
	constructor(message: string) {
		super(message);
		this.name = "BudgetLostError";
	}
}

export class BudgetAbortedError extends Error {
	readonly kind = "aborted";
	constructor() {
		super("budget acquire aborted");
		this.name = "BudgetAbortedError";
	}
}

export class BudgetClosedError extends Error {
	readonly kind = "closed";
	constructor() {
		super("budget client is closed");
		this.name = "BudgetClosedError";
	}
}

export type BudgetAcquireError = BudgetLostError | BudgetAbortedError | BudgetClosedError;

export function isBudgetAcquireError(e: unknown): e is BudgetAcquireError {
	return e instanceof BudgetLostError || e instanceof BudgetAbortedError || e instanceof BudgetClosedError;
}

export interface Lease {
	readonly kind: SlotKind;
	release(): void;
	readonly lost: Promise<BudgetLostError>;
}

export interface BudgetPort {
	/**
	 * Rejects with exactly one of BudgetAcquireError:
	 * - BudgetLostError (kind "lost"): the coordinator or the connection to it is gone;
	 * - BudgetAbortedError (kind "aborted"): the caller's signal aborted before the grant;
	 * - BudgetClosedError (kind "closed"): this client was closed locally.
	 */
	acquire(kind: SlotKind, signal?: AbortSignal): Promise<Lease>;
	readonly lost: Promise<BudgetLostError>;
}

export interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(v: T): void;
	reject(e: Error): void;
}

export function deferred<T>(): Deferred<T> {
	let resolve: (v: T) => void = () => undefined;
	let reject: (e: Error) => void = () => undefined;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve: (v) => resolve(v), reject: (e) => reject(e) };
}

export interface LeaseControl {
	readonly lease: Lease;
	markLost(err: BudgetLostError): void;
}

export function makeLease(kind: SlotKind, release: () => void): LeaseControl {
	const lost = deferred<BudgetLostError>();
	let released = false;
	const lease: Lease = {
		kind,
		release() {
			if (released) return;
			released = true;
			release();
		},
		lost: lost.promise,
	};
	return {
		lease,
		markLost(err) {
			if (released) return;
			released = true;
			lost.resolve(err);
		},
	};
}
