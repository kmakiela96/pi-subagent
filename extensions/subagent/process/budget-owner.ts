import * as fs from "node:fs";
import * as path from "node:path";
import { bestEffort } from "../shared/best-effort.ts";
import { budgetDirPrefix, budgetSocketPath, budgetSocketRoot } from "./budget-paths.ts";
import { BudgetCoordinator, type CoordinatorOptions } from "./budget-coordinator.ts";
import type { BudgetSizing } from "./budget-pool.ts";
import { BudgetLostError } from "./budget-port.ts";
import { trackTeardown } from "./lifecycle.ts";


export interface OwnerDeps {
	readonly start?: (opts: CoordinatorOptions) => Promise<BudgetCoordinator>;
	readonly root?: () => string;
}

export interface BudgetOwner {
	get(sizing: BudgetSizing): Promise<BudgetCoordinator>;
	shutdown(): Promise<void>;
	readonly isStarted: boolean;
}

class Generation {
	readonly start: Promise<BudgetCoordinator>;
	private readonly dir: string;
	private readonly untrack: () => void;
	private readonly onDispose: (g: Generation) => void;
	private readonly startCoordinator: (opts: CoordinatorOptions) => Promise<BudgetCoordinator>;
	private coordinator: BudgetCoordinator | null = null;
	private disposed = false;

	constructor(sizing: BudgetSizing, deps: Required<OwnerDeps>, onDispose: (g: Generation) => void) {
		this.dir = fs.mkdtempSync(path.join(deps.root(), budgetDirPrefix(process.pid)));
		this.startCoordinator = deps.start;
		this.onDispose = onDispose;
		this.untrack = trackTeardown(() => this.dispose());
		this.start = Promise.resolve().then(() => this.launch(sizing));
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.untrack();
		this.coordinator?.close();
		bestEffort("the directory may already be gone", () => fs.rmSync(this.dir, { recursive: true, force: true }));
		this.onDispose(this);
	}

	private async launch(sizing: BudgetSizing): Promise<BudgetCoordinator> {
		try {
			fs.chmodSync(this.dir, 0o700);
			const coordinator = await this.startCoordinator({ socketPath: budgetSocketPath(this.dir), sizing });
			if (this.disposed) {
				coordinator.close();
				throw new BudgetLostError("budget owner was shut down while starting");
			}
			this.coordinator = coordinator;
			return coordinator;
		} catch (e) {
			this.dispose();
			throw e;
		}
	}
}

export function createBudgetOwner({ start = (o) => BudgetCoordinator.start(o), root = budgetSocketRoot }: OwnerDeps = {}): BudgetOwner {
	let current: Generation | null = null;
	return {
		get(sizing: BudgetSizing): Promise<BudgetCoordinator> {
			if (current) return current.start;
			try {
				const generation = new Generation(sizing, { start, root }, (g) => {
					if (current === g) current = null;
				});
				current = generation;
				return generation.start;
			} catch (e) {
				return Promise.reject(e);
			}
		},
		async shutdown(): Promise<void> {
			const generation = current;
			if (!generation) return;
			generation.dispose();
			await generation.start.then(
				() => undefined,
				() => undefined,
			);
		},
		get isStarted(): boolean {
			return current !== null;
		},
	};
}

export const defaultBudgetOwner: BudgetOwner = createBudgetOwner();
