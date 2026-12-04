import { setTimeout as delay } from 'node:timers/promises';

export function createTranslationScheduler(
	concurrency: number,
	cancelSignal: AbortSignal | undefined,
	continueOnFail: boolean,
	{ controller = new AbortController(), minInterval = 0 } = {},
) {
	const signal = cancelSignal
		? AbortSignal.any([cancelSignal, controller.signal])
		: controller.signal;
	let active = 0;
	let nextRequest = 0;
	let startQueue = Promise.resolve();
	const waiting: Array<() => void> = [];

	return {
		signal,
		async run<T>(request: () => Promise<T>, requestSignal = signal): Promise<T> {
			requestSignal.throwIfAborted();
			await new Promise<void>((resolve) => {
				const start = () => {
					active++;
					resolve();
				};
				if (active < concurrency) start();
				else waiting.push(start);
			});
			try {
				requestSignal.throwIfAborted();
				if (minInterval) {
					// Serialize starts so slow timers cannot launch several requests together.
					const start = startQueue.then(async () => {
						requestSignal.throwIfAborted();
						const wait = nextRequest - Date.now();
						if (wait > 0) await delay(wait, undefined, { signal: requestSignal });
						requestSignal.throwIfAborted();
						nextRequest = Date.now() + minInterval;
					});
					startQueue = start.catch(() => {});
					await start;
				}
				requestSignal.throwIfAborted();
				const result = await request();
				requestSignal.throwIfAborted();
				return result;
			} finally {
				active--;
				waiting.shift()?.();
			}
		},
		async map<T, R>(
			values: T[],
			process: (value: T, index: number, signal: AbortSignal) => Promise<R>,
			stopOnError = true,
			parentSignal = signal,
			workers = concurrency,
		): Promise<R[]> {
			const localController = new AbortController();
			const workerSignal = AbortSignal.any([parentSignal, localController.signal]);
			const results: R[] = [];
			let nextIndex = 0;
			let failure: { error: unknown } | undefined;
			async function worker() {
				while (!failure && nextIndex < values.length) {
					const index = nextIndex++;
					try {
						workerSignal.throwIfAborted();
						results[index] = await process(values[index], index, workerSignal);
					} catch (error) {
						failure ??= { error };
						localController.abort(error);
						if (stopOnError && !continueOnFail) controller.abort(error);
					}
				}
			}
			// Drain started workers before callers close their HTML documents.
			await Promise.all(Array.from({ length: Math.min(workers, values.length) }, worker));
			if (failure) throw failure.error;
			return results;
		},
	};
}

export type TranslationScheduler = ReturnType<typeof createTranslationScheduler>;
