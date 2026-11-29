import test from "node:test";
import assert from "node:assert/strict";
import { parseCaptureProbeState, payloadSystemText } from "../support/probe-output.ts";

const good = { active: ["a"], all: [{ name: "a" }], payload: {} };

test("parseCaptureProbeState accepts a well-formed probe", () => {
	assert.deepEqual(parseCaptureProbeState(good).active, ["a"]);
});

test("parseCaptureProbeState rejects a missing all", () => {
	assert.throws(() => parseCaptureProbeState({ active: [], payload: {} }), /probe\.all/);
});

test("parseCaptureProbeState rejects a non-string active entry", () => {
	assert.throws(() => parseCaptureProbeState({ ...good, active: ["a", 5] }), /probe\.active\[1\]/);
});

test("parseCaptureProbeState rejects a payload that is not an object", () => {
	assert.throws(() => parseCaptureProbeState({ ...good, payload: "x" }), /probe\.payload/);
});

test("payloadSystemText reads system, then messages", () => {
	assert.equal(payloadSystemText({ system: "s" }), "s");
	assert.equal(payloadSystemText({ messages: [{ role: "system", content: "m" }] }), "m");
});
