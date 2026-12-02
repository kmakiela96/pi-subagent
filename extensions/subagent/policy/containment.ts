export type Containment =
	| { readonly kind: "top-level" }
	| { readonly kind: "inherited"; readonly root: string };

export type CwdFailure =
	| { readonly kind: "outside-root"; readonly scope: Containment["kind"]; readonly cwd: string; readonly root: string }
	| { readonly kind: "missing"; readonly cwd: string }
	| { readonly kind: "not-a-directory"; readonly cwd: string }
	| { readonly kind: "unresolvable"; readonly reason: string };

function assertNever(x: never): never {
	throw new Error(`unhandled cwd failure: ${JSON.stringify(x)}`);
}

export function renderCwdFailure(f: CwdFailure): string {
	switch (f.kind) {
		case "outside-root":
			return f.scope === "inherited"
				? `cwd ${f.cwd} is outside the containment root ${f.root} inherited from the top-level session; a nested dispatcher has no cwdAllowlist and never widens or recomputes the root.`
				: `cwd ${f.cwd} is outside the containment root ${f.root}. Only an entry in cwdAllowlist (in the user-level subagent.json) may widen this.`;
		case "missing":
			return `cwd does not exist: ${f.cwd}`;
		case "not-a-directory":
			return `cwd is not a directory: ${f.cwd}`;
		case "unresolvable":
			return `cwd could not be resolved (${f.reason})`;
		default:
			return assertNever(f);
	}
}
