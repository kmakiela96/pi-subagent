import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { findNearestProjectAgentsDir } from "../../extensions/subagent/agents/discovery.ts";
import { clearGitCache, mainWorktreeRoot, containmentRoot } from "../../extensions/subagent/shared/paths.ts";
import { buildScaffoldContext, type HostScaffoldEnv } from "../../extensions/subagent/scaffold/entry.ts";
import { at } from "../support/at.ts";
import { applyEnv } from "../support/env.ts";
import { cleanup } from "../support/helpers.ts";
import { mkTmpDir } from "../support/paths.ts";

const git = (cwd: string, ...a: readonly string[]): Buffer => execFileSync("git", a, { cwd, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

function mkRepo(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q");
	git(dir, "commit", "-q", "--allow-empty", "-m", "i");
}

function tmp(): string {
	clearGitCache();
	return fs.realpathSync(mkTmpDir("wt-"));
}

function withEnvVars<T>(vars: Readonly<Record<string, string | undefined>>, fn: () => T): T {
	const restore = applyEnv(vars);
	try {
		return fn();
	} finally {
		restore();
	}
}

test("a linked worktree finds the main worktree's uncommitted .pi/agents; its own wins", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		fs.mkdirSync(main);
		git(main, "init", "-q");
		git(main, "commit", "-q", "--allow-empty", "-m", "i");
		fs.mkdirSync(path.join(main, ".pi", "agents"), { recursive: true });
		const wt = path.join(base, "wt");
		git(main, "worktree", "add", "-q", wt);
		fs.mkdirSync(path.join(wt, "sub"));
		assert.equal(findNearestProjectAgentsDir(path.join(wt, "sub")), path.join(main, ".pi", "agents"));
		fs.mkdirSync(path.join(wt, ".pi", "agents"), { recursive: true });
		assert.equal(findNearestProjectAgentsDir(path.join(wt, "sub")), path.join(wt, ".pi", "agents"));
	} finally {
		cleanup(base);
	}
});

test("a plain repo without .pi/agents finds nothing", () => {
	const base = tmp();
	try {
		git(base, "init", "-q");
		assert.equal(findNearestProjectAgentsDir(base), null);
	} finally {
		cleanup(base);
	}
});

test("mainWorktreeRoot returns the main root for a genuine linked worktree and its subdirs", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		mkRepo(main);
		const wt = path.join(base, "wt");
		git(main, "worktree", "add", "-q", wt);
		fs.mkdirSync(path.join(wt, "sub"));
		assert.equal(mainWorktreeRoot(wt), main);
		assert.equal(mainWorktreeRoot(path.join(wt, "sub")), main);
		assert.equal(containmentRoot(wt), wt);
	} finally {
		cleanup(base);
	}
});

test("mainWorktreeRoot is null for the main worktree itself and a plain repo", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		mkRepo(main);
		assert.equal(mainWorktreeRoot(main), null);
	} finally {
		cleanup(base);
	}
});

test("mainWorktreeRoot is null for a non-repo cwd", () => {
	const base = tmp();
	try {
		assert.equal(mainWorktreeRoot(base), null);
	} finally {
		cleanup(base);
	}
});

test("mainWorktreeRoot is null for a forged .git file pointing at another repo's worktrees entry", () => {
	const base = tmp();
	try {
		const a = path.join(base, "a");
		const b = path.join(base, "b");
		mkRepo(a);
		mkRepo(b);
		const bwt = path.join(base, "bwt");
		git(b, "worktree", "add", "-q", bwt);
		const entries = fs.readdirSync(path.join(b, ".git", "worktrees"));
		const forged = path.join(base, "forged");
		fs.mkdirSync(forged);
		fs.writeFileSync(path.join(forged, ".git"), `gitdir: ${path.join(b, ".git", "worktrees", at(entries, 0))}\n`);
		assert.equal(mainWorktreeRoot(forged), null);
	} finally {
		cleanup(base);
	}
});

test("mainWorktreeRoot is null when the worktree entry does not point back to the .git file", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		mkRepo(main);
		const wt = path.join(base, "wt");
		git(main, "worktree", "add", "-q", wt);
		const entry = path.join(main, ".git", "worktrees", at(fs.readdirSync(path.join(main, ".git", "worktrees")), 0));
		fs.writeFileSync(path.join(entry, "gitdir"), path.join(base, "elsewhere", ".git") + "\n");
		clearGitCache();
		assert.equal(mainWorktreeRoot(wt), null);
	} finally {
		cleanup(base);
	}
});

test("mainWorktreeRoot is null inside a submodule", () => {
	const base = tmp();
	try {
		const sub = path.join(base, "sub");
		mkRepo(sub);
		const main = path.join(base, "main");
		mkRepo(main);
		git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "x");
		const inner = path.join(main, "x");
		assert.ok(fs.statSync(path.join(inner, ".git")).isFile());
		assert.equal(mainWorktreeRoot(inner), null);
	} finally {
		cleanup(base);
	}
});

test("mainWorktreeRoot is null for a bare layout whose common dir is not named .git", () => {
	const base = tmp();
	try {
		const seed = path.join(base, "seed");
		mkRepo(seed);
		const bare = path.join(base, "r.git");
		git(base, "clone", "-q", "--bare", seed, bare);
		const wt = path.join(base, "wt");
		git(bare, "worktree", "add", "-q", wt);
		assert.equal(mainWorktreeRoot(wt), null);
	} finally {
		cleanup(base);
	}
});

test("mainWorktreeRoot is null and does not throw when git is not on PATH", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		mkRepo(main);
		const wt = path.join(base, "wt");
		git(main, "worktree", "add", "-q", wt);
		clearGitCache();
		const r = withEnvVars({ PATH: "" }, () => mainWorktreeRoot(wt));
		assert.equal(r, null);
	} finally {
		clearGitCache();
		cleanup(base);
	}
});

test("results are cached per cwd until clearGitCache", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		mkRepo(main);
		const wt = path.join(base, "wt");
		git(main, "worktree", "add", "-q", wt);
		assert.equal(mainWorktreeRoot(wt), main);
		fs.rmSync(path.join(wt, ".git"));
		assert.equal(mainWorktreeRoot(wt), main);
		clearGitCache();
		assert.equal(mainWorktreeRoot(wt), null);
	} finally {
		cleanup(base);
	}
});

test("GIT_DIR, GIT_COMMON_DIR and GIT_WORK_TREE in the environment do not affect detection", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		mkRepo(main);
		const other = path.join(base, "other");
		mkRepo(other);
		const wt = path.join(base, "wt");
		git(main, "worktree", "add", "-q", wt);
		clearGitCache();
		const r = withEnvVars(
			{ GIT_DIR: path.join(other, ".git"), GIT_COMMON_DIR: path.join(other, ".git"), GIT_WORK_TREE: other },
			() => ({ main: mainWorktreeRoot(wt), root: containmentRoot(wt) }),
		);
		assert.equal(r.main, main);
		assert.equal(r.root, wt);
	} finally {
		clearGitCache();
		cleanup(base);
	}
});

test("a worktree's .pi/agents in an ancestor subdir wins over the main worktree's", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		mkRepo(main);
		fs.mkdirSync(path.join(main, ".pi", "agents"), { recursive: true });
		const wt = path.join(base, "wt");
		git(main, "worktree", "add", "-q", wt);
		fs.mkdirSync(path.join(wt, "pkg", ".pi", "agents"), { recursive: true });
		fs.mkdirSync(path.join(wt, "pkg", "deep"));
		assert.equal(findNearestProjectAgentsDir(path.join(wt, "pkg", "deep")), path.join(wt, "pkg", ".pi", "agents"));
	} finally {
		cleanup(base);
	}
});

function hostEnv(cwd: string): HostScaffoldEnv {
	return { cwd, hasUI: true, isProjectTrusted: () => true, ui: { confirm: async () => true } };
}

test("scaffold context in a worktree using main's agents: projectRoot is the worktree, target is the worktree's .pi/agents", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		mkRepo(main);
		fs.mkdirSync(path.join(main, ".pi", "agents"), { recursive: true });
		const wt = path.join(base, "wt");
		git(main, "worktree", "add", "-q", wt);
		fs.mkdirSync(path.join(wt, "sub"));
		const ctx = buildScaffoldContext(hostEnv(path.join(wt, "sub")), path.join(base, "agent"));
		assert.equal(ctx.projectRoot, wt);
		assert.equal(ctx.projectAgentsDir, path.join(wt, ".pi", "agents"));
	} finally {
		cleanup(base);
	}
});

test("scaffold context in a worktree with its own .pi/agents uses it", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		mkRepo(main);
		fs.mkdirSync(path.join(main, ".pi", "agents"), { recursive: true });
		const wt = path.join(base, "wt");
		git(main, "worktree", "add", "-q", wt);
		fs.mkdirSync(path.join(wt, ".pi", "agents"), { recursive: true });
		const ctx = buildScaffoldContext(hostEnv(wt), path.join(base, "agent"));
		assert.equal(ctx.projectRoot, wt);
		assert.equal(ctx.projectAgentsDir, path.join(wt, ".pi", "agents"));
	} finally {
		cleanup(base);
	}
});

test("scaffold context in the main worktree is unchanged", () => {
	const base = tmp();
	try {
		const main = path.join(base, "main");
		mkRepo(main);
		fs.mkdirSync(path.join(main, ".pi", "agents"), { recursive: true });
		const ctx = buildScaffoldContext(hostEnv(main), path.join(base, "agent"));
		assert.equal(ctx.projectRoot, main);
		assert.equal(ctx.projectAgentsDir, path.join(main, ".pi", "agents"));
	} finally {
		cleanup(base);
	}
});
