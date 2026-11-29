import test from "node:test";
import assert from "node:assert/strict";
import { parseChildEvent } from "../../extensions/subagent/run/child-event.ts";
import type { ChildContentPart, ChildEvent } from "../support/types.ts";

const NON_OBJECT_LINES = ["42", '"str"', "null", "true"] as const;

test("blank and malformed JSON lines yield undefined", () => {
	assert.equal(parseChildEvent(""), undefined);
	assert.equal(parseChildEvent("   "), undefined);
	assert.equal(parseChildEvent("{not json"), undefined);
	assert.equal(parseChildEvent('{"type":"message_end"'), undefined);
});

test("non-object JSON yields undefined", () => {
	for (const l of NON_OBJECT_LINES) assert.equal(parseChildEvent(l), undefined, l);
});

test("arrays are accepted as typeless events", () => {
	assert.equal(parseChildEvent("[1,2]")?.type, undefined);
	assert.ok(parseChildEvent("[]"));
});

test("unknown event type is passed through", () => {
	const ev: ChildEvent | undefined = parseChildEvent('{"type":"whatever","extra":1}');
	assert.equal(ev?.type, "whatever");
	assert.equal(ev?.message, undefined);
});

test("valid message_end with usage", () => {
	const usage = { input: 3, output: 4, cacheRead: 1, cacheWrite: 2, totalTokens: 10, cost: { total: 0.5 } } as const;
	const ev: ChildEvent | undefined = parseChildEvent(JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant",
			model: "m1",
			usage,
			content: [{ type: "text", text: "hi" }, { type: "toolCall" }],
		},
	}));
	const expectedContent = [{ type: "text", text: "hi" }, { type: "toolCall", text: undefined }] as const satisfies readonly ChildContentPart[];
	assert.equal(ev?.type, "message_end");
	assert.equal(ev?.message?.role, "assistant");
	assert.equal(ev?.message?.model, "m1");
	assert.deepEqual(ev?.message?.usage, usage);
	assert.deepEqual(ev?.message?.content, expectedContent);
});

test("partial fields and wrong-typed fields are tolerated", () => {
	const ev = parseChildEvent('{"type":"message_end","message":{"role":"assistant","usage":{"input":"x"}}}');
	assert.equal(ev?.message?.role, "assistant");
	assert.equal(ev?.message?.usage?.input, undefined);
	const t = parseChildEvent('{"type":"tool_execution_start","toolCallId":"a","toolName":"read"}');
	assert.equal(t?.toolCallId, "a");
	assert.equal(t?.args, undefined);
	const d = parseChildEvent('{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"x"}}');
	assert.deepEqual(d?.assistantMessageEvent, { type: "text_delta", delta: "x" });
});
