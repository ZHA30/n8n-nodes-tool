import { setTimeout as delay } from 'node:timers/promises';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import type { IExecuteFunctions } from 'n8n-workflow';
import { googleTranslationRequest, readGoogleTranslation } from '../shared/googleTranslation';

export function googleTranslator(
	context: IExecuteFunctions,
	itemIndex: number,
	source: string,
	target: string,
) {
	const signal = context.getExecutionCancelSignal();
	let lastRequest = 0;
	let pending = Promise.resolve();

	async function translate(texts: string[]): Promise<string[]> {
		let response: unknown;
		for (let attempt = 0; ; attempt++) {
			const wait = Math.max(
				400 - (Date.now() - lastRequest),
				attempt ? 1000 * 2 ** (attempt - 1) : 0,
			);
			if (wait > 0) await delay(wait, undefined, { signal });
			signal?.throwIfAborted();
			lastRequest = Date.now();
			try {
				response = await context.helpers.httpRequest(
					googleTranslationRequest(texts, source, target),
				);
				break;
			} catch (error) {
				const failure = error as {
					statusCode?: number;
					response?: { status?: number; statusCode?: number };
				} | null;
				const status =
					failure?.statusCode ?? failure?.response?.statusCode ?? failure?.response?.status;
				if (attempt < 2 && (status === 429 || (status !== undefined && status >= 500))) continue;
				throw new NodeApiError(
					context.getNode(),
					{
						message:
							status === 429
								? 'Google Translate rate-limited the request.'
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
			else if (texts.length > 1) output.push(...(await translate([texts[index]])));
			else
				throw new NodeOperationError(
					context.getNode(),
					'Google Translate returned an empty translation.',
					{ itemIndex },
				);
		}
		return output;
	}

	async function translateAll(texts: string[]): Promise<string[]> {
		const output: string[] = [];
		let batch: string[] = [];
		let length = 0;
		for (const text of texts) {
			if (batch.length >= 20 || (batch.length && length + text.length > 6000)) {
				output.push(...(await translate(batch)));
				batch = [];
				length = 0;
			}
			batch.push(text);
			length += text.length;
		}
		if (batch.length) output.push(...(await translate(batch)));
		return output;
	}

	return {
		fitsChunk: (source: string) => source.length <= 1800,
		translate(texts: string[]): Promise<string[]> {
			const result = pending.then(() => translateAll(texts));
			pending = result.then(
				() => {},
				() => {},
			);
			return result;
		},
	};
}
