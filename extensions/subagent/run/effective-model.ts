export interface ModelSources {
	readonly request: string | undefined;
	readonly agent: string | undefined;
	readonly fallback: string | undefined;
}

export function effectiveModel(sources: ModelSources): string | null {
	return sources.request ?? sources.agent ?? sources.fallback ?? null;
}
