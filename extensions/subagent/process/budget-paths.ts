import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bestEffort } from "../shared/best-effort.ts";

export const BUDGET_DIR_PREFIX = "pi-sb-";
export const BUDGET_SOCKET_NAME = "b.sock";
const SUN_PATH_SAFE = 90;
const DIR_NAME = /^pi-sb-([0-9]+)-[A-Za-z0-9]{6}$/;

export function budgetDirPrefix(ownerPid: number): string {
	return `${BUDGET_DIR_PREFIX}${ownerPid}-`;
}

export function budgetSocketPath(dir: string): string {
	return path.join(dir, BUDGET_SOCKET_NAME);
}

export function budgetSocketRoot(ownerPid: number = process.pid): string {
	const tmp = os.tmpdir();
	return path.join(tmp, `${budgetDirPrefix(ownerPid)}XXXXXX`, BUDGET_SOCKET_NAME).length > SUN_PATH_SAFE ? "/tmp" : tmp;
}

export function budgetOwnerOf(socketPath: string, root: string): { readonly dir: string; readonly ownerPid: number } | undefined {
	if (!path.isAbsolute(socketPath) || path.normalize(socketPath) !== socketPath) return undefined;
	if (path.basename(socketPath) !== BUDGET_SOCKET_NAME) return undefined;
	const dir = path.dirname(socketPath);
	if (path.dirname(dir) !== root) return undefined;
	const m = DIR_NAME.exec(path.basename(dir));
	if (!m) return undefined;
	const ownerPid = Number(m[1]);
	return Number.isSafeInteger(ownerPid) && ownerPid > 1 ? { dir, ownerPid } : undefined;
}

export function removeOwnedBudgetDir(
	socketPath: string,
	ownerPid: number,
	root: string = budgetSocketRoot(ownerPid),
	uid: number | undefined = process.getuid?.(),
): boolean {
	const found = budgetOwnerOf(socketPath, root);
	if (!found || found.ownerPid !== ownerPid || uid === undefined) return false;
	let removed = false;
	bestEffort("the directory may already be gone or not ours", () => {
		const st = fs.lstatSync(found.dir);
		if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o777) !== 0o700) return;
		bestEffort("the socket may already be gone", () => fs.unlinkSync(socketPath));
		fs.rmdirSync(found.dir);
		removed = true;
	});
	return removed;
}
