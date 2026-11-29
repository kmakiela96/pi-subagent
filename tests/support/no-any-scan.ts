interface Comment {
	readonly text: string;
	readonly line: number;
}

interface Scanned {
	readonly code: string;
	readonly comments: readonly Comment[];
}

const KEYWORDS_BEFORE_REGEX = new Set([
	"return",
	"typeof",
	"instanceof",
	"in",
	"of",
	"new",
	"delete",
	"void",
	"throw",
	"case",
	"do",
	"else",
	"yield",
	"await",
]);

const IDENT_START = /[A-Za-z_$\u0080-\uffff]/;
const IDENT_PART = /[A-Za-z0-9_$\u0080-\uffff]/;

export function scan(src: string): Scanned {
	const chars = src.split("");
	const comments: Comment[] = [];
	const braceStack: number[] = [];
	let line = 1;
	let i = 0;
	let regexAllowed = true;
	const blank = (from: number, to: number): void => {
		for (let k = from; k < to; k += 1) {
			if (chars[k] === "\n") line += 1;
			else chars[k] = " ";
		}
	};
	const quoted = (start: number): number => {
		const q = src[start];
		let k = start + 1;
		while (k < src.length) {
			const c = src[k];
			if (c === "\\") k += 2;
			else if (c === q) return k + 1;
			else if (c === "\n") return k;
			else k += 1;
		}
		return src.length;
	};
	const templatePart = (start: number): { end: number; opened: boolean } => {
		let k = start;
		while (k < src.length) {
			const c = src[k];
			if (c === "\\") k += 2;
			else if (c === "`") return { end: k + 1, opened: false };
			else if (c === "$" && src[k + 1] === "{") return { end: k + 2, opened: true };
			else k += 1;
		}
		return { end: src.length, opened: false };
	};
	const regex = (start: number): number => {
		let k = start + 1;
		let inClass = false;
		while (k < src.length) {
			const c = src[k];
			if (c === "\\") k += 2;
			else if (c === "\n") return k;
			else if (c === "[") {
				inClass = true;
				k += 1;
			} else if (c === "]") {
				inClass = false;
				k += 1;
			} else if (c === "/" && !inClass) {
				k += 1;
				while (k < src.length && IDENT_PART.test(src[k] ?? "")) k += 1;
				return k;
			} else k += 1;
		}
		return src.length;
	};
	const template = (from: number): void => {
		const { end, opened } = templatePart(from);
		blank(from - 1 < 0 ? 0 : from - 1, end);
		if (opened) braceStack.push(0);
		i = end;
		regexAllowed = opened;
	};
	while (i < src.length) {
		const c = src[i] ?? "";
		const next = src[i + 1];
		if (c === "\n") {
			line += 1;
			i += 1;
		} else if (c === "/" && next === "/") {
			let end = src.indexOf("\n", i);
			if (end === -1) end = src.length;
			comments.push({ text: src.slice(i, end), line });
			blank(i, end);
			i = end;
		} else if (c === "/" && next === "*") {
			const close = src.indexOf("*/", i + 2);
			const end = close === -1 ? src.length : close + 2;
			comments.push({ text: src.slice(i, end), line });
			blank(i, end);
			i = end;
		} else if (c === "'" || c === '"') {
			const end = quoted(i);
			blank(i, end);
			i = end;
			regexAllowed = false;
		} else if (c === "`") {
			blank(i, i + 1);
			i += 1;
			template(i);
		} else if (c === "/" && regexAllowed) {
			const end = regex(i);
			blank(i, end);
			i = end;
			regexAllowed = false;
		} else if (c === "{") {
			if (braceStack.length > 0) braceStack[braceStack.length - 1] = (braceStack[braceStack.length - 1] ?? 0) + 1;
			i += 1;
			regexAllowed = true;
		} else if (c === "}") {
			const top = braceStack[braceStack.length - 1];
			if (top === 0) {
				braceStack.pop();
				blank(i, i + 1);
				i += 1;
				template(i);
			} else {
				if (top !== undefined) braceStack[braceStack.length - 1] = top - 1;
				i += 1;
				regexAllowed = false;
			}
		} else if (IDENT_START.test(c)) {
			let end = i + 1;
			while (end < src.length && IDENT_PART.test(src[end] ?? "")) end += 1;
			regexAllowed = KEYWORDS_BEFORE_REGEX.has(src.slice(i, end));
			i = end;
		} else if (/[0-9]/.test(c)) {
			let end = i + 1;
			while (end < src.length && /[0-9A-Za-z_.]/.test(src[end] ?? "")) end += 1;
			regexAllowed = false;
			i = end;
		} else if (c === ")" || c === "]") {
			regexAllowed = false;
			i += 1;
		} else {
			if (!/\s/.test(c)) regexAllowed = true;
			i += 1;
		}
	}
	return { code: chars.join(""), comments };
}

export function findViolations(src: string): string[] {
	const { code, comments } = scan(src);
	const out: string[] = [];
	code.split("\n").forEach((text, idx) => {
		if (/\bany\b/.test(text)) out.push(`${idx + 1}: explicit any`);
	});
	for (const c of comments) {
		const body = c.text.replace(/\*\/\s*$/, "");
		if (/@ts-ignore|@ts-nocheck/.test(body)) out.push(`${c.line}: forbidden ts directive`);
		if (/@ts-expect-error(?!\s*:\s*\S)/.test(body)) out.push(`${c.line}: @ts-expect-error needs a reason`);
	}
	return out;
}
