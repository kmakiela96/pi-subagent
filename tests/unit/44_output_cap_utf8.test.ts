import test from "node:test";
import assert from "node:assert/strict";
import { capText } from "../../extensions/subagent/run/output.ts";

function mulberry32(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const ALPHABET = ["a", "\n", "\u00e9", "\u{1F600}", "\u4e2d"] as const;

interface Failure {
	readonly input: string;
	readonly cap: number;
	readonly trailingNotice: boolean;
	readonly problems: readonly string[];
}

function check(input: string, cap: number, trailingNotice: boolean): string[] {
	const { text } = capText(input, cap, { trailingNotice });
	const bytes = Buffer.byteLength(text, "utf8");
	const problems: string[] = [];
	if (bytes > cap) problems.push(`exceeds cap: ${bytes} > ${cap}`);
	if (!text.isWellFormed()) problems.push("not well-formed");
	if (Buffer.from(text, "utf8").toString("utf8") !== text) problems.push("does not round-trip");
	if (!input.includes("\uFFFD") && text.includes("\uFFFD")) problems.push("introduced U+FFFD");
	return problems;
}

test("capText never exceeds the cap or splits a multi-byte sequence (seeded property)", () => {
	const rand = mulberry32(0x5eed);
	const failures: Failure[] = [];
	for (let i = 0; i < 20000; i++) {
		const len = 1 + Math.floor(rand() * 120);
		let input = "";
		for (let j = 0; j < len; j++) input += ALPHABET[Math.floor(rand() * ALPHABET.length)];
		const cap = Math.floor(rand() * 201);
		const trailingNotice = rand() < 0.5;
		const problems = check(input, cap, trailingNotice);
		if (problems.length) failures.push({ input, cap, trailingNotice, problems });
	}
	assert.equal(failures.length, 0, JSON.stringify(failures.slice(0, 3)));
});

test("capText at cap 108 with a cut inside an emoji does not emit U+FFFD", () => {
	const input = "\u{1F600}".repeat(200);
	for (const trailingNotice of [true, false]) {
		for (let cap = 100; cap <= 200; cap++) assert.deepEqual(check(input, cap, trailingNotice), [], `cap ${cap}`);
	}
});

test("a U+FFFD already present in the input is preserved", () => {
	const input = "\uFFFD".repeat(100);
	const { text } = capText(input, 150, { trailingNotice: false });
	assert.ok(Buffer.byteLength(text, "utf8") <= 150);
	assert.ok(text.includes("\uFFFD"));
});

test("omittedBytes accounts for exactly what is missing from the returned text", () => {
	const longText = "x".repeat(5000);
	const { text, omittedBytes, truncated } = capText(longText, 200);
	assert.equal(truncated, true);
	assert.equal(Buffer.byteLength(text, "utf8") + omittedBytes, 5000);
});
