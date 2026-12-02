export const SLOT_KINDS = ["dispatcher", "leaf"] as const;
export type SlotKind = (typeof SLOT_KINDS)[number];

export function isSlotKind(v: unknown): v is SlotKind {
	return v === "dispatcher" || v === "leaf";
}

export interface BudgetSizing {
	readonly capacity: number;
	readonly leafReserve: number;
}

export function slotKindFor(childDepth: number): SlotKind {
	return childDepth > 0 ? "dispatcher" : "leaf";
}

export interface Ticket {
	release(): void;
}

type TicketState = "queued" | "granted" | "settled";

interface Entry {
	readonly kind: SlotKind;
	readonly onGrant: (ticket: Ticket) => void;
	state: TicketState;
}

export class SlotPool {
	readonly capacity: number;
	private held = 0;
	private queue: Entry[] = [];
	private closed = false;

	readonly leafReserve: number;

	constructor({ capacity, leafReserve }: BudgetSizing) {
		if (!Number.isInteger(capacity) || capacity < 1) throw new Error("budget capacity must be an integer of at least 1");
		if (!Number.isInteger(leafReserve) || leafReserve < 0 || leafReserve >= capacity) {
			throw new Error("leaf reserve must be an integer of at least 0 and smaller than the budget capacity");
		}
		this.capacity = capacity;
		this.leafReserve = leafReserve;
	}

	get heldCount(): number {
		return this.held;
	}

	get waitingCount(): number {
		return this.queue.length;
	}

	request(kind: SlotKind, onGrant: (ticket: Ticket) => void): Ticket {
		const entry: Entry = { kind, onGrant, state: "queued" };
		const ticket: Ticket = { release: () => this.settle(entry) };
		if (this.closed) {
			entry.state = "settled";
			return ticket;
		}
		this.queue.push(entry);
		this.drain();
		return ticket;
	}

	close(): void {
		this.closed = true;
		for (const e of this.queue) e.state = "settled";
		this.queue = [];
	}

	private settle(entry: Entry): void {
		const was = entry.state;
		entry.state = "settled";
		if (was === "granted") {
			this.held--;
			this.drain();
		} else if (was === "queued") {
			const i = this.queue.indexOf(entry);
			if (i !== -1) this.queue.splice(i, 1);
		}
	}

	private eligible(kind: SlotKind): boolean {
		return this.held < (kind === "leaf" ? this.capacity : this.capacity - this.leafReserve);
	}

	private drain(): void {
		while (!this.closed) {
			const i = this.queue.findIndex((e) => this.eligible(e.kind));
			if (i === -1) return;
			const [next] = this.queue.splice(i, 1);
			next.state = "granted";
			this.held++;
			next.onGrant({ release: () => this.settle(next) });
		}
	}
}
