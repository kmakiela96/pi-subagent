import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export function globToRegExp(glob: string): RegExp {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*") {
			if (glob[i + 1] === "*") {
				i++;
				if (glob[i + 1] === "/") {
					i++;
					out += "(?:.*/)?";
				} else out += ".*";
			} else out += "[^/]*";
		} else if (c === "?") out += "[^/]";
		else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}

export function normalizePath(p: string): string {
	let s = p.normalize("NFC").trim().replace(/\\/g, "/");
	while (s.startsWith("./")) s = s.slice(2);
	while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
	return s;
}

export function realpath(p: string): string {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return path.resolve(p);
	}
}

interface GitInfo {
	commonDir: string;
	topLevel: string;
}

const gitInfoCache = new Map<string, GitInfo | null>();
const containmentCache = new Map<string, string>();
const mainRootCache = new Map<string, string | null>();

export function clearGitCache(): void {
	gitInfoCache.clear();
	containmentCache.clear();
	mainRootCache.clear();
}

function gitInfo(cwd: string): GitInfo | null {
	if (gitInfoCache.has(cwd)) return gitInfoCache.get(cwd) ?? null;
	let info: GitInfo | null = null;
	try {
		const env = { ...process.env };
		delete env.GIT_DIR;
		delete env.GIT_COMMON_DIR;
		delete env.GIT_WORK_TREE;
		const out = execFileSync("git", ["rev-parse", "--git-common-dir", "--show-toplevel"], {
			cwd,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
			env,
		});
		const lines = out.split(/\r?\n/).filter((l) => l.length > 0);
		if (lines.length >= 2) info = { commonDir: path.resolve(cwd, lines[0]), topLevel: lines[1] };
	} catch {
		info = null;
	}
	gitInfoCache.set(cwd, info);
	return info;
}

export function containmentRoot(cwd: string): string {
	const cached = containmentCache.get(cwd);
	if (cached !== undefined) return cached;
	const info = gitInfo(cwd);
	const result = info?.topLevel ? realpath(info.topLevel) : realpath(cwd);
	containmentCache.set(cwd, result);
	return result;
}

function computeMainWorktreeRoot(cwd: string): string | null {
	const info = gitInfo(cwd);
	if (!info) return null;
	const { commonDir, topLevel } = info;
	if (path.basename(commonDir) !== ".git") return null;
	const dotGit = path.join(topLevel, ".git");
	let st: fs.Stats;
	try {
		st = fs.lstatSync(dotGit);
	} catch {
		return null;
	}
	if (!st.isFile()) return null;
	const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf-8"));
	if (!m) return null;
	const entry = path.resolve(topLevel, m[1]);
	if (realpath(path.dirname(entry)) !== realpath(path.join(commonDir, "worktrees"))) return null;
	let back: string;
	try {
		back = fs.readFileSync(path.join(entry, "gitdir"), "utf-8").trim();
	} catch {
		return null;
	}
	if (!back || realpath(path.resolve(entry, back)) !== realpath(dotGit)) return null;
	const main = realpath(path.dirname(commonDir));
	return main === containmentRoot(cwd) ? null : main;
}

export function mainWorktreeRoot(cwd: string): string | null {
	if (mainRootCache.has(cwd)) return mainRootCache.get(cwd) ?? null;
	let result: string | null;
	try {
		result = computeMainWorktreeRoot(cwd);
	} catch {
		result = null;
	}
	mainRootCache.set(cwd, result);
	return result;
}

export function isWithin(root: string, candidate: string): boolean {
	const rel = path.relative(path.resolve(root), path.resolve(candidate));
	return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
