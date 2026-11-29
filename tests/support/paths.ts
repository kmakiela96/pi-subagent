import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

declare const AbsDirBrand: unique symbol;
export type AbsDir = string & { readonly [AbsDirBrand]: true };

export function asAbsDir(p: string): AbsDir {
  if (!path.isAbsolute(p)) throw new Error(`asAbsDir: not an absolute path: ${p}`);
  return p as AbsDir;
}

export const REPO_ROOT: AbsDir = asAbsDir(path.resolve(fileURLToPath(new URL("../..", import.meta.url))));
export const TESTS_ROOT: AbsDir = asAbsDir(path.join(REPO_ROOT, "tests"));
export const FIXTURES: AbsDir = asAbsDir(path.join(TESTS_ROOT, "fixtures"));
export const FAKE_PI: string = path.join(FIXTURES, "fake-pi.mjs");

const created = new Set<string>();

function removeCreated(): void {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  created.clear();
}

process.once("exit", removeCreated);

export function registerTmpCleanup<D extends string>(dir: D): D {
  created.add(dir);
  return dir;
}

export function mkTmpDir(prefix = "subagent-test-"): AbsDir {
  return registerTmpCleanup(asAbsDir(realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))));
}
