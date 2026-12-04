import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import type { IExecuteFunctions } from 'n8n-workflow';
import {
	googleTranslationRequest,
	googleTranslationStatus,
	readGoogleTranslation,
} from '../shared/googleTranslation';
import type { TranslationScheduler } from './concurrency';

// Conservative defaults verified against the free endpoint; not provider quotas.
export const googleScheduling = {
	concurrency: 4,
	minInterval: 400,
	maxSegment: 3000,
	maxCharacters: 12000,
	maxSegments: 40,
};

function splitText(text: string): string[] {
	const parts: string[] = [];
	for (let start = 0; start < text.length; ) {
		let end = Math.min(start + googleScheduling.maxSegment, text.length);
		if (end < text.length) {
			const window = text.slice(start, end);
			const sentence = [...window.matchAll(/[.!?。！？](?=\s|$)|\n/g)].at(-1)?.index ?? -1;
			const boundary = sentence >= window.length / 2 ? sentence : window.lastIndexOf(' ');
			if (boundary >= window.length / 2) end = start + boundary + 1;
			if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
		}
		parts.push(text.slice(start, end));
		start = end;
	}
	return parts;
}

const transientNetworkCodes = new Set([
	'ECONNRESET',
	'ECONNREFUSED',
	'ECONNABORTED',
	'ETIMEDOUT',
	'EAI_AGAIN',
	'EPIPE',
	'ENETDOWN',
	'ENETUNREACH',
	'EHOSTUNREACH',
]);

function networkCode(error: unknown): string | undefined {
	for (let depth = 0; depth < 4 && error && typeof error === 'object'; depth++) {
		const failure = error as { code?: unknown; cause?: unknown };
		if (typeof failure.code === 'string' && transientNetworkCodes.has(failure.code))
			return failure.code;
		error = failure.cause;
	}
	return undefined;
}

export function googleTranslator(
	context: IExecuteFunctions,
	itemIndex: number,
	source: string,
	target: string,
	scheduler: TranslationScheduler,
) {
	const signal = scheduler.signal;

	async function translate(
		texts: string[],
		requestSignal: AbortSignal,
		canRestoreMarkup: boolean,
	): Promise<string[]> {
		let response: unknown;
		for (let attempt = 0; ; attempt++) {
			const wait = attempt ? 1000 * 2 ** (attempt - 1) : 0;
			if (wait > 0) await delay(wait, undefined, { signal: requestSignal });
			requestSignal.throwIfAborted();
			try {
				response = await scheduler.run(
					() =>
						context.helpers.httpRequest({
							...googleTranslationRequest(texts, source, target),
							abortSignal: requestSignal,
						}),
					requestSignal,
				);
				break;
			} catch (error) {
				requestSignal.throwIfAborted();
				const status = googleTranslationStatus(error);
				const code = status === undefined ? networkCode(error) : undefined;
				if (attempt < 2 && (code || status === 429 || (status !== undefined && status >= 500)))
					continue;
				throw new NodeApiError(
					context.getNode(),
					{
						message:
							status === 429
								? 'Google Translate rate-limited the request.'
								: code
									? `Google Translate network request failed (${code}).`
									: 'Google Translate request failed.',
					},
					{ itemIndex, httpCode: status?.toString() },
				);
			}
		}
		if (!Array.isArray(response) || response.length !== texts.length) {
			throw new NodeOperationError(
				context.getNode(),
				'Google Translate returned an unexpected response.',
				{ itemIndex },
			);
		}

		const output: string[] = [];
		for (const [index, result] of response.entries()) {
			const { text } = readGoogleTranslation(result);
			if (typeof text === 'string' && text.trim()) output.push(text);
			else if (texts.length > 1)
				output.push(...(await translate([texts[index]], requestSignal, canRestoreMarkup)));
			else if (canRestoreMarkup && /<b\d+>/.test(texts[index])) output.push('');
			else
				throw new NodeOperationError(
					context.getNode(),
					'Google Translate returned an empty translation.',
					{ itemIndex },
				);
		}
		return output;
	}

	async function translateBatches(
		texts: string[],
		requestSignal: AbortSignal,
		canRestoreMarkup: boolean,
		wrapFailure?: (error: unknown) => unknown,
	): Promise<string[]> {
		const batches: string[][] = [];
		let batch: string[] = [];
		let length = 0;
		for (const text of texts) {
			if (
				batch.length >= googleScheduling.maxSegments ||
				(batch.length && length + text.length > googleScheduling.maxCharacters)
			) {
				batches.push(batch);
				batch = [];
				length = 0;
			}
			batch.push(text);
			length += text.length;
		}
		if (batch.length) batches.push(batch);
		return (
			await scheduler.map(
				batches,
				async (batch, _index, batchSignal) => {
					try {
						return await translate(batch, batchSignal, canRestoreMarkup);
					} catch (error) {
						throw wrapFailure ? wrapFailure(error) : error;
					}
				},
				true,
				requestSignal,
			)
		).flat();
	}

	async function translateAll(
		texts: string[],
		requestSignal = signal,
		placeholders = true,
		wrapFailure?: (error: unknown) => unknown,
	): Promise<string[]> {
		const inputs: string[] = [];
		let dom: JSDOM | undefined;
		// Long model inputs are split only when they fall back to Google. Rebuild
		// text nodes in their original layout so placeholder tags stay unique.
		function prepareText(text: string): (translations: string[]) => string {
			const parts = splitText(text).map((part) => {
				if (!/\p{L}/u.test(part)) return () => part;
				const index = inputs.push(part.trim()) - 1;
				const leading = /^\s*/u.exec(part)![0];
				const trailing = /\s*$/u.exec(part)![0];
				return (translations: string[]) => leading + translations[index].trim() + trailing;
			});
			return (translations) => parts.map((part) => part(translations)).join('');
		}
		try {
			const outputs = texts.map((text) => {
				if (text.length <= googleScheduling.maxSegment) {
					const index = inputs.push(text) - 1;
					return (translations: string[]) => translations[index];
				}
				if (!placeholders) return prepareText(text);
				dom ??= new JSDOM('');
				const doc = dom.window.document;
				const template = doc.createElement('template');
				template.innerHTML = text;
				const walker = doc.createTreeWalker(template.content, 4);
				const replacements: Array<{ node: Node; restore: (translations: string[]) => string }> = [];
				let node: Node | null;
				while ((node = walker.nextNode()))
					if (/\p{L}/u.test(node.textContent || ''))
						replacements.push({ node, restore: prepareText(node.textContent!) });
				return (translations: string[]) => {
					for (const { node, restore } of replacements) node.textContent = restore(translations);
					return template.innerHTML;
				};
			});
			const translations = await translateBatches(inputs, requestSignal, placeholders, wrapFailure);
			return outputs.map((output) => output(translations));
		} finally {
			dom?.window.close();
		}
	}

	return {
		fitsChunk: (source: string) => source.length <= googleScheduling.maxSegment,
		translate: (texts: string[], placeholders: boolean) =>
			translateAll(texts, signal, placeholders),
		translateWithSignal: translateAll,
	};
}
