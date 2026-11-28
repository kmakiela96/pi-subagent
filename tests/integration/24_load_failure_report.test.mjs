import test from "node:test";
import assert from "node:assert/strict";
import { makeAgentDefinition, makeFakeCtx } from "../support/unit-harness.mjs";
import { MESSAGE_START, messageEnd, makeDispatchEnv, fakePiOverlay, withEnv, loadExtension, startSession } from "../support/dispatch-harness.mjs";

const MS = MESSAGE_START;
const ME = messageEnd("FINALANSWER");

async function dispatch(chunks, exitCode) {
	const env = makeDispatchEnv("lf", { script: { chunks, exitCode, delayMsBetweenChunks: 0 } });
	makeAgentDefinition(env.root, "a", { tools: ["read"], description: "d" });
	return withEnv(fakePiOverlay(env), async () => {
		const { state } = await loadExtension();
		const ctx = makeFakeCtx({ cwd: env.project });
		await startSession(state, ctx);
		return await state.tool.execute("c", { tasks: [{ agent: "a", task: "t" }] }, undefined, undefined, ctx);
	});
}

const statusOf = (res) => /\| status: ([^ |]+) \|/.exec(res.content[0].text)?.[1];

for (const [title, chunks] of [
	["(a) non-zero exit before any message_start is load-failure, not failed", []],
	["(a) non-message events before exit 1 still classify as load-failure", ['{"type":"session"}\n']],
]) {
	test(title, async () => {
		const res = await dispatch(chunks, 1);
		assert.equal(statusOf(res), "load-failure", res.content[0].text);
		assert.equal(res.isError, true);
		assert.equal(res.details.results?.[0]?.status ?? "load-failure", "load-failure");
	});
}

for (const [title, chunks] of [
	["(b) message_start then non-zero exit is failed", [MS]],
	["(b) a complete answer followed by non-zero exit is still failed", [MS, ME]],
]) {
	test(title, async () => {
		const res = await dispatch(chunks, 1);
		assert.equal(statusOf(res), "failed", res.content[0].text);
		assert.equal(res.isError, true);
	});
}

test("(c) exit 0 with a message is ok", async () => {
	const res = await dispatch([MS, ME], 0);
	assert.equal(statusOf(res), "ok", res.content[0].text);
	assert.equal(res.isError, false);
	assert.match(res.content[0].text, /FINALANSWER/);
});

test("(d) load-failure result is never presented as ok or as a complete answer", async () => {
	const res = await dispatch([], 1);
	const text = res.content[0].text;
	assert.match(text, /^subagent: 0\/1 ok/);
	assert.doesNotMatch(text, /status: ok/);
	assert.doesNotMatch(text, /status: failed/);
	assert.equal(res.isError, true);
});

test("(d) load-failure text states the restriction was never in force", async () => {
	const res = await dispatch([], 1);
	assert.match(res.content[0].text, /load-failure: the child aborted before its first message; its configured tool restrictions were never in force\./);
});

test("(d) a plain failed task does not carry the load-failure line", async () => {
	const res = await dispatch([MS], 1);
	assert.doesNotMatch(res.content[0].text, /never in force/i);
});
