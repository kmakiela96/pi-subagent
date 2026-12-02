export function bestEffort(_reason: string, fn: () => void): void {
	try {
		fn();
	} catch {
		return;
	}
}
