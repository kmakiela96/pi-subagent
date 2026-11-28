#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(new URL("../..", import.meta.url).pathname);

function findPiCodingAgentDir() {

  let piBin;
  try {
    piBin = execFileSync(process.platform === "win32" ? "where" : "which", ["pi"], { encoding: "utf-8" })
      .split("\n")[0]
      .trim();
  } catch {
    throw new Error("`pi` not found on $PATH — cannot locate @earendil-works/pi-coding-agent");
  }
  const real = realpathSync(piBin);

  let dir = path.dirname(real);
  for (let i = 0; i < 8; i++) {
    const pkgJson = path.join(dir, "package.json");
    if (existsSync(pkgJson)) {
      try {
        const pkg = JSON.parse(execFileSync("cat", [pkgJson], { encoding: "utf-8" }));
        if (pkg.name === "@earendil-works/pi-coding-agent") return dir;
      } catch {

      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not find @earendil-works/pi-coding-agent package root starting from ${real}`);
}

function link(target, linkPath) {
  mkdirSync(path.dirname(linkPath), { recursive: true });
  if (existsSync(linkPath)) rmSync(linkPath, { recursive: true, force: true });
  symlinkSync(target, linkPath, "dir");
  console.log(`linked ${path.relative(REPO_ROOT, linkPath)} -> ${target}`);
}

const pkgDir = findPiCodingAgentDir();
const nested = path.join(pkgDir, "node_modules", "@earendil-works");

link(pkgDir, path.join(REPO_ROOT, "node_modules", "@earendil-works", "pi-coding-agent"));
link(path.join(nested, "pi-ai"), path.join(REPO_ROOT, "node_modules", "@earendil-works", "pi-ai"));
if (existsSync(path.join(nested, "pi-schema"))) link(path.join(nested, "pi-schema"), path.join(REPO_ROOT, "node_modules", "@earendil-works", "pi-schema")); // new in pi 1.5.0; pi-ai's types import it
link(path.join(nested, "pi-tui"), path.join(REPO_ROOT, "node_modules", "@earendil-works", "pi-tui"));
link(path.join(pkgDir, "node_modules", "typebox"), path.join(REPO_ROOT, "node_modules", "typebox"));

console.log("done — extensions/subagent/*.ts is now importable directly by plain Node (no `pi` subprocess needed).");
