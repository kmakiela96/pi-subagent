import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";

export function approveFlagPresent(argv: readonly string[] = process.argv): boolean {
	return argv.some((a) => a === "-a" || a === "--approve");
}

export function isProjectAffirmativelyTrusted(
	ctx: { cwd: string; isProjectTrusted(): boolean },
	agentDir: string,
	argv: readonly string[] = process.argv,
): boolean {
	if (new ProjectTrustStore(agentDir).get(ctx.cwd) === true) return true;
	return approveFlagPresent(argv) && ctx.isProjectTrusted();
}
