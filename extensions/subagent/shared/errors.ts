export function errorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

export function isErrnoException(e: unknown): e is NodeJS.ErrnoException {
	return e instanceof Error && typeof (e as { code?: unknown }).code === "string";
}
