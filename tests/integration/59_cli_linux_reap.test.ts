import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../support/paths.ts";

const IMAGE = "node:24-slim";
const SUITE = "tests/integration/58_cli_execution.test.ts";
const STAGE_PREFIX = ".linux-stage-";
const STAGE_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const satisfies readonly NodeJS.Signals[];

function dockerReady(): boolean {
	if (process.platform === "linux") return false;
	try {
		execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], { stdio: "ignore", timeout: 20000 });
		return execFileSync("docker", ["images", "-q", IMAGE], { encoding: "utf8", timeout: 20000 }).trim().length > 0;
	} catch {
		return false;
	}
}

const ready = dockerReady();

test("Linux container: the 58 CLI execution suite passes with real /proc tags (a finished call never kills tagged bystanders)", { skip: ready ? false : `docker or ${IMAGE} unavailable (or already on Linux)`, timeout: 600000 }, () => {
	for (const name of readdirSync(REPO_ROOT)) if (name.startsWith(STAGE_PREFIX)) rmSync(path.join(REPO_ROOT, name), { recursive: true, force: true });
	const stage = path.join(REPO_ROOT, `${STAGE_PREFIX}${process.pid}`);
	const onExit = (): void => rmSync(stage, { recursive: true, force: true });
	process.once("exit", onExit);
	for (const sig of STAGE_SIGNALS) process.once(sig, () => { onExit(); process.exit(1); });
	try {
		mkdirSync(path.join(stage, "node_modules"), { recursive: true });
		const pca = realpathSync(path.join(REPO_ROOT, "node_modules/@earendil-works/pi-coding-agent"));
		const nestedDeps = path.join(pca, "node_modules");
		const hoisted = !existsSync(nestedDeps); // pi 1.8.0 hoists dependencies next to the package
		const deps = hoisted ? path.dirname(path.dirname(pca)) : nestedDeps;
		if (!existsSync(deps)) throw new Error("pi-coding-agent dependencies not found");
		cpSync(deps, path.join(stage, "node_modules"), { recursive: true, dereference: true, filter: (src) => !(hoisted && src === pca) });
		cpSync(pca, path.join(stage, "node_modules/@earendil-works/pi-coding-agent"), {
			recursive: true,
			dereference: true,
			filter: (src) => (hoisted || !src.startsWith(deps)) && !/\/(docs|examples)(\/|$)/.test(src.slice(pca.length)),
		});
		const script = [
			"set -e",
			"mkdir /w",
			"cd /src",
			"for f in extensions tests package.json tsconfig.json; do cp -R $f /w/; done",
			"cp -R /stage/node_modules /w/node_modules",
			"cd /w",
			`env -u PI_SUBAGENT_TAG node --test ${SUITE}`,
		].join("\n");
		const res = spawnSync("docker", ["run", "--rm", "-v", `${REPO_ROOT}:/src:ro`, "-v", `${stage}:/stage:ro`, IMAGE, "sh", "-c", script], { encoding: "utf8", timeout: 580000 });
		assert.equal(res.status, 0, (res.stdout ?? "").slice(-3000) + (res.stderr ?? "").slice(-1000));
	} finally {
		onExit();
		process.removeListener("exit", onExit);
	}
});
