import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const REPO_ROOT = path.resolve(new URL("../..", import.meta.url).pathname);
export const TESTS_ROOT = path.join(REPO_ROOT, "tests");
export const FIXTURES = path.join(TESTS_ROOT, "fixtures");
export const FAKE_PI = path.join(FIXTURES, "fake-pi.mjs");

const created = new Set();

function removeCreated() {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  created.clear();
}

process.once("exit", removeCreated);

export function registerTmpCleanup(dir) {
  created.add(dir);
  return dir;
}

export function mkTmpDir(prefix = "subagent-test-") {
  return registerTmpCleanup(realpathSync(mkdtempSync(path.join(tmpdir(), prefix))));
}
