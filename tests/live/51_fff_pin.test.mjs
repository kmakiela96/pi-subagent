import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { mkTmpDir } from "../support/helpers.mjs";
import { importSrc } from "../support/src.mjs";

const { childEnv } = await importSrc("run/invocation.ts");
const { pinsFor } = await importSrc("run/provenance.ts");

const fffEntry = path.join(os.homedir(), ".pi", "agent", "npm", "node_modules", "@ff-labs", "pi-fff", "src", "index.ts");
const FFF = { entry: "npm:@ff-labs/pi-fff", path: fffEntry, package: { kind: "package", name: "@ff-labs/pi-fff" } };

function grepSource(t, parentEnv, pins) {
	const dir = mkTmpDir("fffpin-");
	const probe = path.join(dir, "probe.ts");
	const out = path.join(dir, "out.json");
	fs.writeFileSync(probe, `import * as fs from "node:fs";\nexport default function (pi: any) {\n  pi.on("session_start", async () => {\n    fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(pi.getAllTools().map((x: any) => ({ name: x.name, path: x.sourceInfo.path }))));\n    setTimeout(() => process.exit(0), 50);\n  });\n}\n`);
	const env = childEnv({ ...process.env, ...parentEnv }, pins);
	for (const k of ["PI_SUBAGENT_PARENT_PID", "PI_SUBAGENT_TEMP_DIR", "PI_SUBAGENT_TAG", "PI_SUBAGENT_DIR"]) delete env[k];
	const r = spawnSync("pi", ["-p", "--no-session", "--no-extensions", "-e", fffEntry, "-e", probe, "hi"], { env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
	if (!fs.existsSync(out)) {
		t.skip(`pi could not run the probe (${r.error?.message ?? r.status})`);
		return undefined;
	}
	const tools = JSON.parse(fs.readFileSync(out, "utf8"));
	const grep = tools.find((x) => x.name === "grep");
	assert.ok(grep, JSON.stringify(tools));
	return grep.path;
}

test("under the pin (via childEnv, hostile parent mode), grep is registered with fff's entry as source path", (t) => {
	if (!fs.existsSync(fffEntry)) return t.skip("fff not installed");
	const p = grepSource(t, { PI_FFF_MODE: "tools-only" }, pinsFor([FFF]));
	if (p === undefined) return;
	assert.equal(fs.realpathSync(p), fs.realpathSync(fffEntry));
});

test("counter-case: with no pin the parent's mode is dropped and grep does not come from fff", (t) => {
	if (!fs.existsSync(fffEntry)) return t.skip("fff not installed");
	const p = grepSource(t, { PI_FFF_MODE: "override" }, {});
	if (p === undefined) return;
	assert.notEqual(p, fffEntry);
	assert.ok(!p.includes("pi-fff"), p);
});
