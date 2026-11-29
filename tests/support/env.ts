export function applyEnv<const K extends string>(overlay: Readonly<Partial<Record<K, string | undefined>>>): () => void {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries<string | undefined>(overlay)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

export async function withEnv<const K extends string, T>(overlay: Readonly<Partial<Record<K, string | undefined>>>, fn: () => Promise<T> | T): Promise<T> {
  const restore = applyEnv(overlay);
  try {
    return await fn();
  } finally {
    restore();
  }
}
