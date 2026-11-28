import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function normModel(m: string | undefined): string | undefined {
	return typeof m === "string" ? m.trim() : m;
}

type ModelRef = { provider: string; id: string };

export function modelIdMatches(available: readonly ModelRef[], id: string): boolean {
	const exact = (ref: string) => available.some((m) => m.id === ref || `${m.provider}/${m.id}` === ref);
	if (exact(id)) return true;
	const colon = id.lastIndexOf(":");
	if (colon <= 0 || !THINKING_LEVELS.includes(id.slice(colon + 1))) return false;
	return exact(id.slice(0, colon));
}

export function modelIsKnown(ctx: ExtensionContext, id: string): boolean {
	let available: ReturnType<ExtensionContext["modelRegistry"]["getAvailable"]>;
	try {
		available = ctx.modelRegistry.getAvailable();
	} catch {
		return true;
	}
	if (available.length === 0) return true;
	return modelIdMatches(available, id);
}
