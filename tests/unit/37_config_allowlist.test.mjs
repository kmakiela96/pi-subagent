import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTmpDir, cleanup } from "../support/helpers.mjs";
import { importSrc, CONFIG, SCAFFOLD } from "../support/src.mjs";

const { loadConfig } = await importSrc(CONFIG);
const { scaffoldAgent } = await importSrc(SCAFFOLD);

function caseInsensitive(dir) {
	const probe = path.join(dir, "CaseProbe");
	fs.mkdirSync(probe);
	const result = fs.existsSync(path.join(dir, "caseprobe"));
	fs.rmSync(probe, { recursive: true });
	return result;
}

function swapCase(p) {
	return p.replace(/[a-zA-Z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
}

function withConfig(root, allow, fn) {
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(agentDir, "extensions", "subagent.json"), JSON.stringify({ cwdAllowlist: allow }));
	return fn(agentDir);
}

function withHome(home, fn) {
	const prev = process.env.HOME;
	process.env.HOME = home;
	try {
		return fn();
	} finally {
		if (prev === undefined) delete process.env.HOME;
		else process.env.HOME = prev;
	}
}

function expectReject(entry, pattern, home) {
	const root = fs.realpathSync.native(mkTmpDir("cfgallow-"));
	try {
		const h = home ? home(root) : undefined;
		const e = typeof entry === "function" ? entry(root) : entry;
		const run = () => withConfig(root, [e], (agentDir) => loadConfig(agentDir));
		assert.throws(() => (h ? withHome(h, run) : run()), (err) => {
			assert.match(err.message, /invalid cwdAllowlist entry/);
			assert.match(err.message, pattern);
			return true;
		});
	} finally {
		cleanup(root);
	}
}

test("cwdAllowlist rejects a relative path", () => expectReject("some/dir", /absolute path/));
test("cwdAllowlist rejects a glob", () => expectReject((r) => path.join(r, "*"), /glob/));
test("cwdAllowlist rejects a '..' segment", () => expectReject((r) => path.join(r, "a") + path.sep + ".." + path.sep + "b", /'\.\.' segments/));
test("cwdAllowlist rejects a nonexistent path", () => expectReject((r) => path.join(r, "missing"), /does not exist/));
test("cwdAllowlist rejects the filesystem root", () => expectReject("/", /filesystem root/));

test("cwdAllowlist rejects the home directory", () => {
	expectReject((r) => path.join(r, "Home"), /home directory/, (r) => {
		fs.mkdirSync(path.join(r, "Home"));
		return path.join(r, "Home");
	});
});

test("cwdAllowlist rejects the home directory spelled in a different case", (t) => {
	const probe = fs.realpathSync.native(mkTmpDir("cfgprobe-"));
	const ci = caseInsensitive(probe);
	cleanup(probe);
	if (!ci) {
		t.skip("temp filesystem is case-sensitive");
		return;
	}
	expectReject((r) => swapCase(path.join(r, "Home")), /home directory/, (r) => {
		fs.mkdirSync(path.join(r, "Home"));
		return path.join(r, "Home");
	});
});

test("cwdAllowlist accepts a real directory canonicalized to its realpath", () => {
	const root = fs.realpathSync.native(mkTmpDir("cfgok-"));
	try {
		const real = path.join(root, "real");
		fs.mkdirSync(real);
		fs.symlinkSync(real, path.join(root, "link"));
		const cfg = withConfig(root, [path.join(root, "link")], (agentDir) => loadConfig(agentDir));
		assert.deepEqual(cfg.base.cwdAllowlist, [real]);
	} finally {
		cleanup(root);
	}
});

const base = { name: "qa", scope: "project", description: "Reviews things", tools: ["read"], extensions: [], skills: [], templateConfigs: {} };

test("scaffold succeeds when project root and agents dir differ only in case", async (t) => {
	const root = fs.realpathSync.native(mkTmpDir("scafcase-"));
	try {
		if (!caseInsensitive(root)) {
			t.skip("temp filesystem is case-sensitive");
			return;
		}
		const project = path.join(root, "Proj");
		fs.mkdirSync(path.join(project, ".pi", "agents"), { recursive: true });
		const projectAgentsDir = path.join(root, "proj", ".pi", "agents");
		const r = await scaffoldAgent(base, { userAgentsDir: path.join(root, "user", "agents"), projectAgentsDir, projectRoot: project });
		assert.equal(r.ok, true, JSON.stringify(r));
	} finally {
		cleanup(root);
	}
});
