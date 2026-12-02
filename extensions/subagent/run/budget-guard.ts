import type { TaskResult } from "../shared/types.ts";
import type { BudgetAccess } from "./budget-access.ts";

export interface BudgetGuard {
	readonly signal: AbortSignal;
	annotate(results: readonly TaskResult[]): void;
	dispose(): void;
}

export type BudgetGuardResult = { readonly ok: true; readonly guard: BudgetGuard } | { readonly ok: false; readonly message: string };

const NO_COORDINATOR = "subagent: this nested dispatcher carries no budget coordinator handle; refusing to run an unbudgeted nested dispatch";
const UNREACHABLE = "subagent: the shared budget coordinator is unreachable (the owning session may have ended); refusing to dispatch";

interface LossState {
	active: boolean;
	cause: string | null;
}

export async function guardDispatch(access: BudgetAccess, userSignal: AbortSignal | undefined): Promise<BudgetGuardResult> {
	if (access.kind === "none") return { ok: false, message: NO_COORDINATOR };
	const own = new AbortController();
	const signal = userSignal ? AbortSignal.any([userSignal, own.signal]) : own.signal;
	const state: LossState = { active: true, cause: null };
	if (access.kind === "nested") {
		const port = await access.port().catch(() => null);
		if (!port) return { ok: false, message: UNREACHABLE };
		void port.lost.then((err) => {
			if (!state.active || signal.aborted) return;
			state.cause = err.message;
			own.abort();
		});
	}
	return {
		ok: true,
		guard: {
			signal,
			annotate(results) {
				const cause = state.cause;
				if (cause === null) return;
				for (const r of results) {
					if (r.status === "aborted") r.error = `the shared budget coordinator was lost (${cause}); this task was aborted and its processes terminated`;
				}
			},
			dispose() {
				state.active = false;
			},
		},
	};
}
