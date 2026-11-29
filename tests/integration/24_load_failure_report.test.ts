import test from "node:test";
import assert from "node:assert/strict";
import { agentDefinition } from "../support/agents.ts";
import { at } from "../support/at.ts";
import type { FakePiScript } from "../support/fake-pi-script.ts";
import { MESSAGE_START, messageEnd, makeDispatchEnv, openSession, type OpenSession } from "../support/dispatch-harness.ts";
import type { TaskStatus } from "../support/types.ts";

const MS = MESSAGE_START;
const ME = messageEnd("FINALANSWER");

type Dispatched = Awaited<ReturnType<OpenSession["run"]>>;

async function dispatch(chunks: FakePiScript["chunks"], exitCode: number): Promise<Dispatched> {
	const env = makeDispatchEnv("lf", { script: { chunks, exitCode, delayMsBetweenChunks: 0 } });
	agentDefinition(env.root, "a", { tools: ["read"], description: "d" });
	const session = await openSession(env);
	return session.run([{ agent: "a", task: "t" }]);
}

const statusOf = (res: Dispatched): string | undefined => /\| status: ([^ |]+) \|/.exec(res.text)?.[1];

const CLASSIFICATION = [
	{ name: "(a) non-zero exit before any message_start is load-failure, not failed", script: { chunks: [], exitCode: 1 }, expect: "load-failure" },
	{ name: "(a) non-message events before exit 1 still classify as load-failure", script: { chunks: ['{"type":"session"}\n'], exitCode: 1 }, expect: "load-failure" },
	{ name: "(b) message_start then non-zero exit is failed", script: { chunks: [MS], exitCode: 1 }, expect: "failed" },
	{ name: "(b) a complete answer followed by non-zero exit is still failed", script: { chunks: [MS, ME], exitCode: 1 }, expect: "failed" },
] as const satisfies readonly { name: string; script: FakePiScript; expect: TaskStatus }[];

for (const { name, script, expect } of CLASSIFICATION) {
	test(name, async () => {
		const res = await dispatch(script.chunks, script.exitCode);
		assert.equal(statusOf(res), expect, res.text);
		assert.equal(res.out.isError, true);
		assert.equal<TaskStatus>(at(res.details.results, 0).status, expect);
	});
}

test("(c) exit 0 with a message is ok", async () => {
	const res = await dispatch([MS, ME], 0);
	assert.equal(statusOf(res), "ok", res.text);
	assert.equal(res.out.isError, false);
	assert.match(res.text, /FINALANSWER/);
});

test("(d) load-failure result is never presented as ok or as a complete answer", async () => {
	const res = await dispatch([], 1);
	const text = res.text;
	assert.match(text, /^subagent: 0\/1 ok/);
	assert.doesNotMatch(text, /status: ok/);
	assert.doesNotMatch(text, /status: failed/);
	assert.equal(res.out.isError, true);
});

test("(d) load-failure text states the restriction was never in force", async () => {
	const res = await dispatch([], 1);
	assert.match(res.text, /load-failure: the child aborted before its first message; its configured tool restrictions were never in force\./);
});

test("(d) a plain failed task does not carry the load-failure line", async () => {
	const res = await dispatch([MS], 1);
	assert.doesNotMatch(res.text, /never in force/i);
});
