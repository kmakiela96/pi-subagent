import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createWriteToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { globToRegExp, normalizePath } from "../../shared/paths.ts";

const PATTERN_FORMAT =
	"^(?!/)(?![A-Za-z]:)(?!.*(?:^|/)\\.\\.(?:/|$))(?=(\\s*(?:\\./)*))\\1(?!/)(?!\\.(?:/|\\s*$))(?!\\s*$)(?!.*/\\.(?:/|\\s*$))(?!.*//+[^/\\s])[^{}\\[\\]\\\\!]+$";

export const configSchema = Type.Object(
	{ blockedPaths: Type.Array(Type.String({ minLength: 1, pattern: PATTERN_FORMAT })) },
	{ additionalProperties: false },
);

export const capability = "write";

export function invalidPatternReason(pattern: string): string | undefined {
	if (pattern.trim() === "") return "is empty";
	if (pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern)) return "is absolute (patterns are relative to the working directory)";
	if (pattern.split("/").includes("..")) return "contains a '..' segment";
	const normalized = normalizePath(pattern);
	if (normalized === "" || normalized === ".") return "is empty after normalisation and would block nothing";
	const segments = normalized.split("/");
	if (segments.includes(".")) return "contains a '.' segment";
	if (segments.includes("")) return "contains an empty path segment";
	const bad = pattern.match(/[{}[\]\\!]/);
	if (bad) return `contains unsupported character '${bad[0]}'`;
	return undefined;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function normalizeWindowsShellPath(filePath: string): string {
	if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
	const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return filePath;
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

export function resolveWriteTarget(input: string, cwd: string): string {
	let normalized = input.replace(UNICODE_SPACES, " ");
	if (normalized.startsWith("@")) normalized = normalized.slice(1);
	if (process.platform === "win32") normalized = normalizeWindowsShellPath(normalized);
	const home = os.homedir();
	if (normalized === "~") normalized = home;
	else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		normalized = path.join(home, normalized.slice(2));
	} else if (/^file:\/\//.test(normalized)) normalized = fileURLToPath(normalized);
	let base = cwd;
	if (base === "~") base = home;
	return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(base, normalized);
}

const writeParams = Type.Object({
	path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
});

function realpathOrAncestor(target: string): string {
	let current = path.resolve(target);
	const tail: string[] = [];
	for (;;) {
		try {
			return path.join(fs.realpathSync.native(current), ...tail.reverse());
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return path.join(current, ...tail.reverse());
			tail.push(path.basename(current));
			current = parent;
		}
	}
}

function insideCandidates(root: string, target: string): string[] {
	const rel = path.relative(root, target).split(path.sep).join("/");
	if (rel === "" || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return [];
	const parts = rel.split("/");
	return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

export function findBlockingPattern(cwd: string, target: string, blockedPaths: readonly string[]): string | undefined {
	const resolved = resolveWriteTarget(target, cwd);
	const lexical = insideCandidates(path.resolve(cwd), resolved);
	const real = insideCandidates(realpathOrAncestor(cwd), realpathOrAncestor(resolved));
	const candidates = [...lexical, ...real].map((c) => c.normalize("NFC"));
	if (candidates.length === 0) return undefined;
	for (const pattern of blockedPaths) {
		const base = globToRegExp(normalizePath(pattern));
		const re = new RegExp(base.source, "i");
		if (candidates.some((c) => re.test(c))) return pattern;
	}
	return undefined;
}

export function install(pi: ExtensionAPI, cfg: unknown, _srcPath?: string): string {
	const rawPatterns: unknown = typeof cfg === "object" && cfg !== null ? (cfg as Record<string, unknown>).blockedPaths : undefined;
	if (Array.isArray(rawPatterns)) {
		for (const p of rawPatterns) {
			if (typeof p !== "string") continue;
			const reason = invalidPatternReason(p);
			if (reason) throw new Error(`Invalid write template config: blockedPaths pattern ${JSON.stringify(p)} ${reason}`);
		}
	}
	if (!Value.Check(configSchema, cfg)) {
		const detail = [...Value.Errors(configSchema, cfg)].map((e) => e.message).join("; ");
		throw new Error(`Invalid write template config: ${detail}. Allowed top-level keys: ${Object.keys(configSchema.properties).join(", ")}`);
	}
	const blockedPaths = [...(cfg as { blockedPaths: string[] }).blockedPaths];
	const base = createWriteToolDefinition(process.cwd());
	const listing = blockedPaths.length === 0 ? "none" : blockedPaths.map((p) => JSON.stringify(p)).join(", ");
	pi.registerTool({
		name: "write",
		label: "write (restricted)",
		description: `${base.description} Writes are refused for paths matching these blocked patterns (relative to the working directory, case-insensitive): ${listing}.`,
		promptSnippet: base.promptSnippet,
		promptGuidelines: base.promptGuidelines,
		parameters: writeParams,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const cwd: string = ctx.cwd;
			const pattern = findBlockingPattern(cwd, params.path, blockedPaths);
			if (pattern !== undefined) {
				throw new Error(`Write refused: path "${params.path}" matches blocked pattern "${pattern}"`);
			}
			const absolute = resolveWriteTarget(params.path, cwd);
			return createWriteToolDefinition(cwd).execute(toolCallId, { ...params, path: absolute }, signal, onUpdate, ctx);
		},
	});
	return "write";
}
