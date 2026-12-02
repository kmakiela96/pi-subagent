import * as fs from "node:fs";
import * as path from "node:path";
import {
	DefaultPackageManager,
	DefaultResourceLoader,
	ProjectTrustStore,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "../agents/discovery.ts";
import { localSkillDirs } from "../agents/discovery.ts";
import { type Containment, type CwdFailure, renderCwdFailure } from "../policy/containment.ts";
import type { ResolvedConfig } from "../shared/config.ts";
import type { ExtensionIdentity, PackageIdentity } from "./provenance.ts";
import { containmentRoot, isWithin, realpath } from "../shared/paths.ts";

export const SELF_EXTENSION_NAME = "subagent";

function isPathSafeName(name: string): boolean {
	return name.length > 0 && !/[\\/\0]/.test(name) && !name.includes("..") && !path.isAbsolute(name);
}

export type CwdResolution =
	| { ok: true; cwd: string; viaAllowlist: boolean }
	| { ok: false; error: string; failure: CwdFailure };

const refuse = (failure: CwdFailure): CwdResolution => ({ ok: false, error: renderCwdFailure(failure), failure });

export function resolveCwd(requested: string | undefined, parentCwd: string, cfg: ResolvedConfig, containment: Containment): CwdResolution {
	const inherited = containment.kind === "inherited";
	const root = containment.kind === "inherited" ? realpath(containment.root) : containmentRoot(parentCwd);
	const outside = (cwd: string): CwdResolution => refuse({ kind: "outside-root", scope: containment.kind, cwd, root });
	if (!requested) {
		const own = realpath(parentCwd);
		return inherited && !isWithin(root, own) ? outside(own) : { ok: true, cwd: own, viaAllowlist: false };
	}

	const abs = path.isAbsolute(requested) ? requested : path.resolve(parentCwd, requested);
	if (!fs.existsSync(abs)) return refuse({ kind: "missing", cwd: abs });
	const resolved = realpath(abs);
	if (!fs.statSync(resolved).isDirectory()) return refuse({ kind: "not-a-directory", cwd: resolved });

	if (isWithin(root, resolved)) return { ok: true, cwd: resolved, viaAllowlist: false };

	if (!inherited) {
		for (const entry of cfg.cwdAllowlist) {
			if (isWithin(entry, resolved)) return { ok: true, cwd: resolved, viaAllowlist: true };
		}
	}

	return outside(resolved);
}

export function projectCodeRestricted(cwd: { readonly viaAllowlist: boolean }, nesting: { readonly restrictedByAllowlist: boolean } | undefined): boolean {
	return cwd.viaAllowlist || nesting?.restrictedByAllowlist === true;
}

export interface ResourceResolution {
	skillPaths: string[];
	extensionPaths: string[];
	extensionIdentities: ExtensionIdentity[];
	errors: string[];
}

interface LoaderBundle {
	skills: Array<{ name: string; baseDir: string; filePath: string; scope: string }>;
	extensionPaths: Array<{ path: string; source: string; scope: string }>;
}

async function loadResources(cwd: string, agentDir: string, projectTrusted: boolean): Promise<LoaderBundle> {
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noContextFiles: true,
	});
	await loader.reload();
	const { skills } = loader.getSkills();

	let extensionPaths: LoaderBundle["extensionPaths"] = [];
	try {
		const pm = new DefaultPackageManager({ cwd, agentDir, settingsManager });
		const resolved = await pm.resolve(async () => "skip");
		extensionPaths = resolved.extensions.map((e) => ({
			path: e.path,
			source: e.metadata.source,
			scope: e.metadata.scope,
		}));
	} catch {
		extensionPaths = [];
	}

	return {
		skills: skills.map((s) => ({
			name: s.name,
			baseDir: s.baseDir,
			filePath: s.filePath,
			scope: s.sourceInfo.scope,
		})),
		extensionPaths,
	};
}

function npmPackageName(entry: string): string | undefined {
	if (!entry.startsWith("npm:")) return undefined;
	const spec = entry.slice(4);
	const at = spec.lastIndexOf("@");
	return at > 0 ? spec.slice(0, at) : spec;
}

function extensionRootOf(file: string, entry: string): string | undefined {
	const npmName = npmPackageName(entry);
	if (npmName === undefined) return path.dirname(file);
	const suffix = path.join("node_modules", ...npmName.split("/"));
	let dir = path.dirname(file);
	for (;;) {
		if (dir.endsWith(path.sep + suffix)) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

export function packageIdentityOf(file: string, entry: string): PackageIdentity {
	const root = extensionRootOf(file, entry);
	if (root === undefined) return { kind: "unknown" };
	let raw: string;
	try {
		raw = fs.readFileSync(path.join(root, "package.json"), "utf-8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "package", name: entry };
		return { kind: "unknown" };
	}
	let name: unknown;
	try {
		name = (JSON.parse(raw) as { name?: unknown } | null)?.name;
	} catch {
		return { kind: "unknown" };
	}
	return typeof name === "string" ? { kind: "package", name } : { kind: "package", name: entry };
}

function extensionNameOf(p: string): string {
	const base = path.basename(p);
	if (base === "index.ts" || base === "index.js" || base === "index.mjs") return path.basename(path.dirname(p));
	return base.replace(/\.(ts|js|mjs)$/, "");
}

function resolveSkillNames(
	agent: AgentDefinition,
	skills: LoaderBundle["skills"],
	projectTrusted: boolean,
	errors: string[],
): Map<string, string> {
	const chosen = new Map<string, string>();
	for (const dir of localSkillDirs(agent)) chosen.set(path.basename(dir), dir);

	for (const name of agent.skills) {
		if (chosen.has(name)) continue;
		const matches = skills.filter((s) => s.name === name);
		const usable = matches.filter((s) => s.scope !== "project" || projectTrusted);
		if (usable.length === 0) {
			if (matches.length > 0) {
				errors.push(
					`skill "${name}" resolves only inside an untrusted project (${matches[0].filePath}); trust the project or move the skill to a user-level location`,
				);
			} else {
				errors.push(`skill "${name}" could not be resolved by name`);
			}
			continue;
		}
		chosen.set(name, usable[0].baseDir);
	}
	return chosen;
}

export async function checkSkillNames(
	agents: AgentDefinition[],
	cwd: string,
	agentDir: string,
): Promise<Array<{ agent: AgentDefinition; errors: string[] }>> {
	const withSkills = agents.filter((a) => a.skills.length > 0);
	if (withSkills.length === 0) return [];
	const projectTrusted = new ProjectTrustStore(agentDir).get(cwd) === true;
	const { skills } = await loadResources(cwd, agentDir, projectTrusted);
	const out: Array<{ agent: AgentDefinition; errors: string[] }> = [];
	for (const agent of withSkills) {
		const errors: string[] = [];
		resolveSkillNames(agent, skills, projectTrusted, errors);
		if (errors.length > 0) out.push({ agent, errors });
	}
	return out;
}

export async function resolveResources(
	agent: AgentDefinition,
	cwd: string,
	agentDir: string,
	resolvesToSelf: (p: string) => boolean,
	opts?: { viaAllowlist?: boolean },
): Promise<ResourceResolution> {
	const errors: string[] = [];
	const trust = new ProjectTrustStore(agentDir).get(cwd);

	const projectTrusted = trust === true;

	const { skills, extensionPaths } = await loadResources(cwd, agentDir, projectTrusted);

	const chosen = resolveSkillNames(agent, skills, projectTrusted, errors);

	const resolvedExtensions: string[] = [];
	const identities: ExtensionIdentity[] = [];
	const pushResolved = (name: string, p: string): void => {
		if (resolvesToSelf(p)) {
			errors.push(
				`extension "${name}" resolves to this dispatcher itself (${p}); recursive dispatch is out of scope and is rejected by resolved path`,
			);
			return;
		}
		resolvedExtensions.push(p);
		identities.push({ entry: name.trim(), path: p, package: packageIdentityOf(p, name.trim()) });
	};
	for (const name of agent.extensions) {
		if (name.toLowerCase() === SELF_EXTENSION_NAME) {
			errors.push(
				`extension "${name}" is this dispatcher itself; it cannot be listed in extensions: (the harness loads it when the agent's depth allows). Ways forward: remove "${name}" from extensions:, and use depth: 1 with the "subagent" tool if the agent should dispatch`,
			);
			continue;
		}

		const projectCodeUsable = projectTrusted && !opts?.viaAllowlist;
		const pathSafe = isPathSafeName(name);
		const candidates = pathSafe ? candidateExtensionPaths(name, cwd, agentDir, projectCodeUsable) : [];
		const direct = candidates.find((p) => fs.existsSync(p));
		if (direct) {
			pushResolved(name, direct);
			continue;
		}
		const known = extensionPaths.find(
			(e) =>
				(extensionNameOf(e.path) === name || e.source === name) && (e.scope !== "project" || projectCodeUsable),
		);
		if (known) {
			pushResolved(name, known.path);
			continue;
		}
		if (!pathSafe) {
			errors.push(
				`extension "${name}" is not a plain name (path separators and ".." are not allowed) and matches no extension known to pi`,
			);
			continue;
		}
		const blocked = candidateExtensionPaths(name, cwd, agentDir, true).find((p) => fs.existsSync(p));
		if (blocked) {
			errors.push(
				`extension "${name}" resolves only to project-controlled code (${blocked}) in a directory that is not affirmatively trusted` +
					`${opts?.viaAllowlist ? " (this cwd was admitted by cwdAllowlist, not by containment)" : ""}; ` +
					`extensions are loaded as code into the child and are never taken from an untrusted project`,
			);
			continue;
		}
		errors.push(`extension "${name}" could not be resolved to an on-disk entry point`);
	}

	return { skillPaths: [...chosen.values()], extensionPaths: resolvedExtensions, extensionIdentities: identities, errors };
}

function candidateExtensionPaths(
	name: string,
	cwd: string,
	agentDir: string,
	includeProjectPaths: boolean,
): string[] {
	const roots = includeProjectPaths
		? [path.join(cwd, "extensions"), path.join(agentDir, "extensions")]
		: [path.join(agentDir, "extensions")];
	const out: string[] = [];
	for (const root of roots) {
		out.push(path.join(root, name, "index.ts"));
		out.push(path.join(root, `${name}.ts`));
	}
	return out;
}
