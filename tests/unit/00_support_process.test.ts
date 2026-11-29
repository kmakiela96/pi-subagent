import assert from "node:assert/strict";
import test from "node:test";
import { findKind, type PidRecord } from "../support/cli-fixtures.ts";
import { parseReady, parseReadyPid, parseReadyTracking } from "../support/lifecycle-scripts.ts";
import { startNode } from "../support/process.ts";

test("parseReady accepts pid and dir and rejects bad payloads", () => {
  assert.deepEqual(parseReady('{"pid":5,"dir":"/x"}'), { pid: 5, dir: "/x" });
  assert.throws(() => parseReady("[1]"), /not an object/);
  assert.throws(() => parseReady("null"), /not an object/);
  assert.throws(() => parseReady('{"pid":"5","dir":"/x"}'), /pid is not a number/);
  assert.throws(() => parseReady('{"pid":5}'), /dir is not a string/);
});

test("parseReadyPid and parseReadyTracking validate their fields", () => {
  assert.deepEqual(parseReadyPid('{"pid":7}'), { pid: 7 });
  assert.throws(() => parseReadyPid("3"), /not an object/);
  assert.throws(() => parseReadyPid('{"pid":"7"}'), /pid is not a number/);
  assert.deepEqual(parseReadyTracking('{"child":1,"grand":2}'), { child: 1, grand: 2 });
  assert.throws(() => parseReadyTracking('{"child":1}'), /grand is not a number/);
  assert.throws(() => parseReadyTracking('"x"'), /not an object/);
});

test("findKind returns the first record of a kind or undefined", () => {
  const records: PidRecord[] = [
    { kind: "grandparent", pid: 1, lstart: "a" },
    { kind: "grandparent", pid: 2, lstart: "b" },
  ];
  assert.equal(findKind(records, "grandparent")?.pid, 1);
  assert.equal(findKind([], "grandparent"), undefined);
});

test("startNode rejects ready when the child exits before READY", async () => {
  const { ready, exited } = startNode("process.exit(3)", parseReadyPid);
  await assert.rejects(ready, /before READY/);
  await exited;
});
