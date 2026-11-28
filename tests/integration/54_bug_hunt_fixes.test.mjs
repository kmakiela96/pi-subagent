import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { importSrc, CONFIG } from "../support/src.mjs";
import { mkTmpDir } from "../support/paths.mjs";
import { makeAgentDefinition, makeFakeCtx } from "../support/unit-harness.mjs";
import { MESSAGE_START, messageScript, makeDispatchEnv, withEnv, fakePiOverlay, loadExtension, startSession } from "../support/dispatch-harness.mjs";

const { loadConfig } = await importSrc(CONFIG);

const end = (text) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";

async function dispatch(env, params) {
	return withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const out = await state.tool.execute("c", params, undefined, undefined, makeFakeCtx({ cwd: env.project }));
		return { out, text: out.content[0].text };
	});
}

test("bug 1: one ~9MB final message keeps head and conclusion instead of being dropped", async () => {
	const env = makeDispatchEnv("bh1", {
		script: messageScript({
			chunks: [
				MESSAGE_START,
				{
					prefix: '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"HEAD\\n',
					repeat: "line of report text\\n",
					count: 450000,
					suffix: 'VERDICT: PASS"}]}}\n',
				},
			],
		}),
	});
	makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "plain", task: "t" }] });
	const res = r.out.details.results[0];
	assert.equal(res.status, "ok", res.error);
	assert.match(r.text, /HEAD/);
	assert.match(r.text, /VERDICT: PASS/);
	assert.match(r.text, /truncated: yes/);
	assert.doesNotMatch(r.text, /event dropped/);
	assert.match(res.retainedText, /^HEAD/);
	assert.match(res.retainedText, /VERDICT: PASS$/);
	assert.equal(res.retainedTruncated, true);
});

test("bug 1: with a small retainedBytesPerTask a 4KB answer still keeps its conclusion", async () => {
	const body = "START\n" + "some report line here\n".repeat(190) + "VERDICT: PASS";
	const env = makeDispatchEnv("bh1b", { global: { retainedBytesPerTask: 2000 }, script: messageScript({ chunks: [MESSAGE_START, end(body)] }) });
	makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "plain", task: "t" }] });
	const res = r.out.details.results[0];
	assert.equal(res.status, "ok", res.error);
	assert.match(r.text, /VERDICT: PASS/);
	assert.match(r.text, /truncated: yes/);
	assert.equal(res.retainedTruncated, true);
});

test("bug 2: header reports truncation of the retained buffer", async () => {
	const msg = (i) => `part ${i}\n` + "x".repeat(60).concat("\n").repeat(27);
	const env = makeDispatchEnv("bh2", {
		global: { retainedBytesPerTask: 2000 },
		script: messageScript({ chunks: [MESSAGE_START, end(msg(1)), end(msg(2)), end(msg(3)), end(msg(4) + "FINAL:")] }),
	});
	makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "plain", task: "t" }] });
	const res = r.out.details.results[0];
	assert.equal(res.retainedTruncated, true);
	assert.match(r.text, /truncated: yes/);
	assert.match(r.text, /FINAL:/);
	assert.doesNotMatch(r.text, /full result in tool details/);
	assert.match(r.text, /retainedBytesPerTask cap reached/);
});

test("bug 3: an unresolvable skills: name is reported at session_start", async () => {
	const env = makeDispatchEnv("bh3");
	makeAgentDefinition(env.root, "skilled", { tools: ["read"], skills: ["no-such-skill-xyz"] });
	const notes = await withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const out = [];
		const ctx = makeFakeCtx({ cwd: env.project });
		ctx.ui.notify = (m) => out.push(m);
		await startSession(state, ctx);
		return out;
	});
	const hits = notes.filter((n) => n.includes('skill "no-such-skill-xyz" could not be resolved by name'));
	assert.equal(hits.length, 1, notes.join("\n"));
	assert.ok(hits[0].includes(path.join(env.root, "skilled", "AGENT.md")));
});

test("bug 4: text from separate assistant messages is separated", async () => {
	const env = makeDispatchEnv("bh4", { script: messageScript({ chunks: [MESSAGE_START, end("Let me check the file."), MESSAGE_START, end("VERDICT: all good")] }) });
	makeAgentDefinition(env.root, "plain", { tools: ["read"] });
	const r = await dispatch(env, { tasks: [{ agent: "plain", task: "t" }] });
	assert.equal(r.out.details.results[0].retainedText, "Let me check the file.\n\nVERDICT: all good");
});

function configError(obj) {
	const dir = mkTmpDir("bh5-");
	fs.mkdirSync(path.join(dir, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(dir, "extensions", "subagent.json"), JSON.stringify(obj));
	try {
		loadConfig(dir);
	} catch (e) {
		return e.message;
	}
	return null;
}

test("bug 5: unknown keys do not produce a spurious 'schema is false' line", () => {
	for (const obj of [{ timeouts: { idelMs: 5 } }, { maxTask: 3 }, { agents: { a: { maxTask: 3 } } }, { agents: { a: { timeouts: { idelMs: 5 } } } }]) {
		const msg = configError(obj);
		assert.ok(msg, JSON.stringify(obj));
		assert.match(msg, /unrecognized key/);
		assert.doesNotMatch(msg, /schema is false/, msg);
	}
});

test("bug 6: an ancestor of the home directory is rejected in cwdAllowlist", () => {
	const home = fs.realpathSync.native(os.homedir());
	const parent = path.dirname(home);
	if (parent === path.parse(parent).root) return;
	const msg = configError({ cwdAllowlist: [parent] });
	assert.match(msg ?? "", /ancestor of the user's home directory/);
	const sub = mkTmpDir("bh6-");
	assert.equal(configError({ cwdAllowlist: [sub] }), null);
});
