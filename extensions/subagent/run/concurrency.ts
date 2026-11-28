export async function mapWithConcurrency<TIn, TOut, TReason extends string = string>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
	opts?: {

		stopReason?: () => TReason | null;

		onSkipped?: (item: TIn, index: number, reason: TReason) => TOut;
		onError?: (item: TIn, index: number, error: unknown) => TOut;
	},
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const out: TOut[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		new Array(limit).fill(null).map(async () => {
			while (true) {
				const i = next++;
				if (i >= items.length) return;

				const reason = opts?.stopReason?.() ?? null;
				if (reason) {
					if (opts?.onSkipped) out[i] = opts.onSkipped(items[i], i, reason);
					continue;
				}
				try {
					out[i] = await fn(items[i], i);
				} catch (e) {
					if (!opts?.onError) throw e;
					out[i] = opts.onError(items[i], i, e);
				}
			}
		}),
	);
	return out;
}

