export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function timeoutMarker(timeoutMs: number): string {
  return `[timeout after ${timeoutMs} ms]`;
}

export function truncationMarker(maxOutputBytes: number): string {
  return `[output truncated at ${maxOutputBytes} bytes]`;
}

export function exitMarker(exitCode: number | null, signal: NodeJS.Signals | null): string {
  return `[exit code: ${exitCode ?? "none"}, signal: ${signal ?? "none"}]`;
}

export function exitMarkerAnyOf(exitCode: number | null, signals: readonly (NodeJS.Signals | null)[]): string {
  return `(?:${signals.map((s) => escapeRegExp(exitMarker(exitCode, s))).join("|")})`;
}

export function markerLines(...markers: readonly string[]): string {
  return markers.join("\n");
}
