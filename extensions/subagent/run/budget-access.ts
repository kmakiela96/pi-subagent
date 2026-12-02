import { BudgetClient } from "../process/budget-client.ts";
import type { BudgetOwner } from "../process/budget-owner.ts";
import { type BudgetSizing, slotKindFor } from "../process/budget-pool.ts";
import { type BudgetPort, isBudgetAcquireError, type Lease } from "../process/budget-port.ts";
import type { AgentDefinition } from "../agents/discovery.ts";
import { errorMessage } from "../shared/errors.ts";
import type { BudgetHandle } from "../shared/nesting.ts";
import type { TaskStatus } from "../shared/types.ts";

export interface BudgetSource {
	handle(): Promise<BudgetHandle>;
	port(): Promise<BudgetPort>;
}

export type BudgetAccess = ({ readonly kind: "top-level" } & BudgetSource) | ({ readonly kind: "nested" } & BudgetSource) | { readonly kind: "none" } | { readonly kind: "unbudgeted" };

export interface BudgetClientCache {
	client(handle: BudgetHandle): Promise<BudgetClient>;
}

export function createClientCache(connect: (handle: BudgetHandle) => Promise<BudgetClient> = (h) => BudgetClient.connect(h)): BudgetClientCache {
	const clients = new Map<string, Promise<BudgetClient>>();
	return {
		client(handle) {
			const key = handle.socketPath;
			const existing = clients.get(key);
			if (existing) return existing;
			const created = connect(handle);
			const evict = (): void => {
				if (clients.get(key) === created) clients.delete(key);
			};
			clients.set(key, created);
			created.then((c) => void c.lost.then(evict), evict);
			return created;
		},
	};
}

const processClients = createClientCache();

export function topLevelBudget(owner: BudgetOwner, sizing: BudgetSizing): BudgetAccess {
	const get = () => owner.get(sizing);
	return {
		kind: "top-level",
		handle: async () => (await get()).handle,
		port: get,
	};
}

export function nestedBudget(handle: BudgetHandle, clients: BudgetClientCache = processClients): BudgetAccess {
	return {
		kind: "nested",
		handle: async () => handle,
		port: () => clients.client(handle),
	};
}

export const NO_BUDGET: BudgetAccess = { kind: "none" };

export const UNBUDGETED: BudgetAccess = { kind: "unbudgeted" };

export function isBudgetEngaged(
	nesting: object | undefined,
	config: { readonly maxDepth: number },
	agents: readonly Pick<AgentDefinition, "depth">[],
): boolean {
	if (nesting !== undefined) return true;
	return config.maxDepth > 0 && agents.some((a) => a.depth.kind === "valid" && a.depth.value > 0);
}

export function budgetAccessFor(
	nesting: { readonly budget: BudgetHandle | null } | undefined,
	owner: BudgetOwner,
	sizing: BudgetSizing,
	engaged: boolean,
): BudgetAccess {
	if (!engaged) return UNBUDGETED;
	if (!nesting) return topLevelBudget(owner, sizing);
	return nesting.budget ? nestedBudget(nesting.budget) : NO_BUDGET;
}

export type ChildHandleResult = { readonly ok: true; readonly handle: BudgetHandle } | { readonly ok: false; readonly error: string };

export function errorCode(e: unknown): string {
	const code = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
	const candidate = typeof code === "string" ? code : e instanceof Error ? e.name : "";
	return /^[A-Za-z0-9_]{1,40}$/.test(candidate) ? candidate : "unknown";
}

export async function childBudgetHandle(access: BudgetAccess | undefined, agentName: string): Promise<ChildHandleResult> {
	if (!access || access.kind === "none" || access.kind === "unbudgeted") {
		return { ok: false, error: `agent "${agentName}": there is no shared budget coordinator for this dispatch, so the child was not spawned` };
	}
	try {
		return { ok: true, handle: await access.handle() };
	} catch (e) {
		return { ok: false, error: `agent "${agentName}": the shared budget coordinator could not be started (${errorCode(e)}), so the child was not spawned` };
	}
}

export type SlotOutcome =
	| { readonly ok: true; readonly lease: Lease | null }
	| { readonly ok: false; readonly status: TaskStatus; readonly error: string };

export const DEADLINE_WHILE_QUEUED =
	"not started: the batch deadline (batchAbsoluteMs, which a nested dispatcher inherits from its parent) arrived while the task was still waiting for a live-session slot; tasks are not carried past the deadline";

const DEADLINE = Object.freeze({ reason: "batch-deadline" });
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface SlotClock<H = NodeJS.Timeout> {
	readonly now: () => number;
	readonly setTimeout: (fn: () => void, ms: number) => H;
	readonly clearTimeout: (handle: H) => void;
}

const realClock: SlotClock<NodeJS.Timeout> = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => {
		const t = setTimeout(fn, ms);
		t.unref?.();
		return t;
	},
	clearTimeout: (h) => clearTimeout(h),
};

export function acquireSlot(access: BudgetAccess | undefined, childDepth: number, agentName: string, signal: AbortSignal | undefined, deadlineAt?: number): Promise<SlotOutcome>;
export function acquireSlot<H>(access: BudgetAccess | undefined, childDepth: number, agentName: string, signal: AbortSignal | undefined, deadlineAt: number | undefined, clock: SlotClock<H>): Promise<SlotOutcome>;
export function acquireSlot(access: BudgetAccess | undefined, childDepth: number, agentName: string, signal: AbortSignal | undefined, deadlineAt?: number, clock?: SlotClock<NodeJS.Timeout>): Promise<SlotOutcome> {
	return acquireSlotWith(access, childDepth, agentName, signal, deadlineAt, clock ?? realClock);
}

async function acquireSlotWith<H>(
	access: BudgetAccess | undefined,
	childDepth: number,
	agentName: string,
	signal: AbortSignal | undefined,
	deadlineAt: number | undefined,
	clock: SlotClock<H>,
): Promise<SlotOutcome> {
	if (!access || access.kind === "unbudgeted") return { ok: true, lease: null };
	if (access.kind === "none") {
		return { ok: false, status: "failed", error: `agent "${agentName}": there is no shared budget coordinator for this dispatch, so the child was not spawned` };
	}
	const waitAbort = new AbortController();
	const waitSignal = signal ? AbortSignal.any([signal, waitAbort.signal]) : waitAbort.signal;
	let timer: H | null = null;
	if (deadlineAt !== undefined) {
		timer = clock.setTimeout(() => waitAbort.abort(DEADLINE), Math.min(MAX_TIMER_MS, Math.max(0, deadlineAt - clock.now())));
	}
	try {
		const port = await access.port();
		return { ok: true, lease: await port.acquire(slotKindFor(childDepth), waitSignal) };
	} catch (e) {
		if (isBudgetAcquireError(e) && e.kind === "aborted" && waitSignal.reason === DEADLINE) return { ok: false, status: "timeout:batchAbsoluteMs", error: DEADLINE_WHILE_QUEUED };
		if (isBudgetAcquireError(e)) {
			if (e.kind === "aborted") return { ok: false, status: "aborted", error: "not started: the dispatch was aborted while waiting for a live-session slot" };
			if (e.kind === "lost") return { ok: false, status: "aborted", error: `not started: the shared budget coordinator was lost (${errorMessage(e)})` };
		}
		return { ok: false, status: "failed", error: `agent "${agentName}": could not obtain a live-session slot (${errorCode(e)}), so the child was not spawned` };
	} finally {
		if (timer !== null) clock.clearTimeout(timer);
	}
}
