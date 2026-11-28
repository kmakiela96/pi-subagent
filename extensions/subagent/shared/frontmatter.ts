export function parseList(value: unknown): string[] {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	return raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
}

export function parseListStrict(value: unknown): { ok: true; list: string[] } | { ok: false; reason: string } {
	if (value === undefined || value === null) return { ok: true, list: [] };
	if (typeof value === "string") return { ok: true, list: parseList(value) };
	if (Array.isArray(value)) {
		const bad = value.find((v) => typeof v !== "string");
		if (bad !== undefined || value.some((v) => typeof v !== "string")) {
			return { ok: false, reason: `must be a list of strings, found ${JSON.stringify(bad)}` };
		}
		return { ok: true, list: parseList(value) };
	}
	return { ok: false, reason: `must be a comma-separated string or a list of strings, got ${typeof value}` };
}
