import test from "node:test";
import assert from "node:assert/strict";
import { importSrc, ESCAPE_HATCHES } from "../support/src.mjs";

const { findUnclassifiedBuiltins, BUILTIN_TOOLS } = await importSrc(ESCAPE_HATCHES);
const { default: register } = await importSrc("index.ts");

test("known built-ins yield no unknowns", () => {
	assert.deepEqual(findUnclassifiedBuiltins([...BUILTIN_TOOLS]), []);
});

test("extra built-in name is reported", () => {
	assert.deepEqual(findUnclassifiedBuiltins([...BUILTIN_TOOLS, "teleport", "zap"]), ["teleport", "zap"]);
});

function drive(tools) {
	const handlers = {};
	const pi = {
		on: (e, h) => (handlers[e] = h),
		registerTool() {},
		registerCommand() {},
		getAllTools: () => {
			if (tools instanceof Error) throw tools;
			return tools;
		},
	};
	register(pi);
	const messages = [];
	const ctx = { cwd: process.cwd(), hasUI: true, modelRegistry: { getAvailable: () => [] }, ui: { notify: (m) => messages.push(m) } };
	return handlers.session_start({}, ctx).then(() => messages);
}

const bi = (name) => ({ name, sourceInfo: { source: "builtin", path: `builtin:${name}` } });

test("session_start reports an injected unknown built-in, ignores non-built-in", async () => {
	const env = { ...process.env };
	for (const k of Object.keys(env)) if (k.startsWith("PI_SUBAGENT_")) delete process.env[k];
	try {
		const msgs = await drive([bi("read"), bi("teleport"), { name: "other", sourceInfo: { source: "ext", path: "/x" } }]);
		const hit = msgs.filter((m) => /drift|unclassified/.test(m));
		assert.equal(hit.length, 1);
		assert.match(hit[0], /teleport/);
		assert.match(hit[0], /unclassified tool — escape-hatch status unknown/);
		const none = await drive([bi("read"), bi("bash")]);
		assert.equal(none.filter((m) => /unclassified/.test(m)).length, 0);
	} finally {
		Object.assign(process.env, env);
	}
});

test("session_start reports a warning when getAllTools throws and still completes", async () => {
	const env = { ...process.env };
	for (const k of Object.keys(env)) if (k.startsWith("PI_SUBAGENT_")) delete process.env[k];
	try {
		const msgs = await drive(new Error("registry unavailable"));
		const hit = msgs.filter((m) => /could not enumerate built-in tools/.test(m));
		assert.equal(hit.length, 1);
		assert.match(hit[0], /registry unavailable/);
		assert.equal(msgs.filter((m) => /unclassified/.test(m)).length, 0);
	} finally {
		Object.assign(process.env, env);
	}
});
