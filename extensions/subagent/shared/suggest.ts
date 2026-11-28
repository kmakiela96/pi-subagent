export function levenshtein(a: string, b: string): number {
	if (a === b) return 0;
	let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		for (let j = 1; j <= b.length; j++) {
			cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
		}
		prev = cur;
	}
	return prev[b.length];
}

export function closest(word: string, candidates: readonly string[]): string | undefined {
	const w = word.toLowerCase();
	const limit = Math.max(1, Math.floor(word.length / 3));
	let best: string | undefined;
	let bestDist = Infinity;
	let tie = false;
	for (const c of new Set(candidates)) {
		if (c === word) continue;
		const d = levenshtein(w, c.toLowerCase());
		if (d > limit) continue;
		if (d < bestDist) {
			best = c;
			bestDist = d;
			tie = false;
		} else if (d === bestDist) {
			tie = true;
		}
	}
	return tie ? undefined : best;
}

export function didYouMean(word: string, candidates: readonly string[]): string {
	const s = closest(word, candidates);
	return s === undefined ? "" : ` (did you mean "${s}"?)`;
}

type SchemaNode = Record<string, unknown>;

function isNode(v: unknown): v is SchemaNode {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function schemaNodeAt(schema: unknown, instancePath: string): SchemaNode | undefined {
	let node: unknown = schema;
	const segs = instancePath.split("/").filter((s) => s !== "");
	for (const raw of segs) {
		if (!isNode(node)) return undefined;
		const seg = raw.replace(/~1/g, "/").replace(/~0/g, "~");
		const { properties, patternProperties, items } = node;
		if (isNode(properties) && Object.prototype.hasOwnProperty.call(properties, seg)) {
			node = properties[seg];
		} else if (isNode(patternProperties)) {
			node = Object.values(patternProperties)[0];
		} else if (isNode(items) && /^\d+$/.test(seg)) {
			node = items;
		} else {
			return undefined;
		}
	}
	return isNode(node) ? node : undefined;
}

export function knownPropertyNames(node: Record<string, unknown> | undefined): string[] {
	const props = node?.properties;
	return props && typeof props === "object" ? Object.keys(props) : [];
}
