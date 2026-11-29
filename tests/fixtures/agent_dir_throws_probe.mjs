// @ts-check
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

const { loadExtension, startSession } = await import("../support/dispatch-harness.ts");
const { makeFakeCtx, requireTool, asToolContext } = await import("../support/unit-harness.ts");
const { importSrc, SRC_FILES } = await import("../support/src.ts");
await importSrc(SRC_FILES.EXTENSION_ENTRY);
const flags = /** @type {typeof globalThis & { agentDirThrows?: boolean }} */ (globalThis);
flags.agentDirThrows = true;
const api = await loadExtension();
const ctx = makeFakeCtx({ cwd: process.cwd() });
if (process.argv[2] === "session_start") {
	/** @type {{ message: string, level: string | undefined }[]} */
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
	const res = await requireTool(api.state).execute("c", { agent: "a", task: "t" }, undefined, undefined, asToolContext(ctx));
	const first = res.content[0];
	console.log(JSON.stringify({ text: first?.type === "text" ? first.text : undefined, isError: res.isError }));
}
