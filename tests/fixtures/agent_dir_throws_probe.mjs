import { registerHooks } from "node:module";

registerHooks({
	load(url, context, nextLoad) {
		const result = nextLoad(url, context);
		if (!/pi-coding-agent\/dist\/config\.js$/.test(url)) return result;
		const source = String(result.source).replace(
			"export function getAgentDir() {",
			'export function getAgentDir() { if (globalThis.agentDirThrows) throw new Error("agent dir unavailable (probe)");',
		);
		return { ...result, source };
	},
});

const { loadExtension, startSession } = await import("../support/dispatch-harness.mjs");
const { makeFakeCtx } = await import("../support/unit-harness.mjs");
const { importSrc } = await import("../support/src.mjs");
await importSrc("index.ts");
globalThis.agentDirThrows = true;
const api = await loadExtension();
const ctx = makeFakeCtx({ cwd: process.cwd() });
if (process.argv[2] === "session_start") {
	const notices = [];
	ctx.ui.notify = (message, level) => notices.push({ message, level });
	let threw = null;
	try {
		await startSession(api.state, ctx);
	} catch (e) {
		threw = String(e);
	}
	console.log(JSON.stringify({ threw, notices }));
} else {
	const res = await api.state.tool.execute("c", { agent: "a", task: "t" }, undefined, undefined, ctx);
	console.log(JSON.stringify({ text: res.content[0].text, isError: res.isError }));
}
