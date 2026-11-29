import test from "node:test";
import assert from "node:assert/strict";
import { Type } from "typebox";
import { findUnclassifiedBuiltins, BUILTIN_TOOLS } from "../../extensions/subagent/policy/escape-hatches.ts";
import { makeFakeCtx, makeFakeExtensionApi, type FakeExtensionApi } from "../support/unit-harness.ts";
import { loadExtension, startSession } from "../support/dispatch-harness.ts";
import { at } from "../support/at.ts";
import type { ExtensionAPI } from "../support/types.ts";

type ToolInfo = ReturnType<ExtensionAPI["getAllTools"]>[number];
type ToolsSource = readonly ToolInfo[] | Error;

test("known built-ins yield no unknowns", () => {
	assert.deepEqual(findUnclassifiedBuiltins([...BUILTIN_TOOLS]), []);
});

test("extra built-in name is reported", () => {
	assert.deepEqual(findUnclassifiedBuiltins([...BUILTIN_TOOLS, "teleport", "zap"]), ["teleport", "zap"]);
});

function toolInfo(name: string, source: string, path: string): ToolInfo {
	return {
		name,
		description: "",
		parameters: Type.Object({}),
		exposure: "direct",
		sourceInfo: { source, path, scope: "temporary", origin: "top-level" },
	};
}

const bi = (name: string): ToolInfo => toolInfo(name, "builtin", `builtin:${name}`);

async function drive(tools: ToolsSource): Promise<string[]> {
	const base = makeFakeExtensionApi();
	const api: FakeExtensionApi = {
		state: base.state,
		pi: {
			...base.pi,
			getAllTools: () => {
				if (tools instanceof Error) throw tools;
				return [...tools];
			},
		},
	};
	await loadExtension(api);
	const ctx = makeFakeCtx({ hasUI: true });
	await startSession(api.state, ctx);
	return ctx.notices.map((n) => n.message);
}

function withoutSubagentEnv(): () => void {
	const saved = { ...process.env };
	for (const k of Object.keys(saved)) if (k.startsWith("PI_SUBAGENT_")) delete process.env[k];
	return () => {
		Object.assign(process.env, saved);
	};
}

test("session_start reports an injected unknown built-in, ignores non-built-in", async () => {
	const restore = withoutSubagentEnv();
	try {
		const msgs = await drive([bi("read"), bi("teleport"), toolInfo("other", "ext", "/x")]);
		const hit = msgs.filter((m) => /drift|unclassified/.test(m));
		assert.equal(hit.length, 1);
		assert.match(at(hit, 0), /teleport/);
		assert.match(at(hit, 0), /unclassified tool — escape-hatch status unknown/);
		const none = await drive([bi("read"), bi("bash")]);
		assert.equal(none.filter((m) => /unclassified/.test(m)).length, 0);
	} finally {
		restore();
	}
});

test("session_start reports a warning when getAllTools throws and still completes", async () => {
	const restore = withoutSubagentEnv();
	try {
		const msgs = await drive(new Error("registry unavailable"));
		const hit = msgs.filter((m) => /could not enumerate built-in tools/.test(m));
		assert.equal(hit.length, 1);
		assert.match(at(hit, 0), /registry unavailable/);
		assert.equal(msgs.filter((m) => /unclassified/.test(m)).length, 0);
	} finally {
		restore();
	}
});
