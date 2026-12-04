import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type { IExecuteFunctions, INodeExecutionData, INodeType, JsonObject } from 'n8n-workflow';

import { googleTranslationRequest, readGoogleTranslation } from '../shared/googleTranslation';
import { isLanguageCode, translationLanguages } from '../shared/translationLanguages';

export class GoogleTranslateFree implements INodeType {
	// eslint-disable-next-line @n8n/community-nodes/resource-operation-pattern -- The node exposes one translation action.
	description: INodeType['description'] = {
		displayName: 'Google Translate Free',
		name: 'googleTranslateFree',
		icon: { light: 'file:../icons/wrench.light.svg', dark: 'file:../icons/wrench.dark.svg' },
		group: ['input', 'output'],
		version: 1,
		description: 'Translate text using the unofficial Google Translate endpoint without an API key',
		subtitle: 'Translate text',
		defaults: { name: 'Google Translate Free' },
		codex: { categories: ['Utility'], alias: ['Translate Text', 'Google Translate'] },
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		properties: [
			{
				displayName: 'Text',
				name: 'text',
				type: 'string',
				default: '',
				description: 'The input text to translate',
				required: true,
			},
			{
				displayName: 'Translate To',
				name: 'translateTo',
				type: 'options',
				options: translationLanguages,
				default: '',
				description: 'Choose the target language or enter its language code using an expression',
				required: true,
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const output: INodeExecutionData[] = [];
		for (const [itemIndex] of this.getInputData().entries()) {
			const pairedItem = { item: itemIndex };
			try {
				const text = this.getNodeParameter('text', itemIndex);
				const target = this.getNodeParameter('translateTo', itemIndex);
				if (typeof text !== 'string' || !text.trim()) {
					throw new NodeOperationError(this.getNode(), 'Enter text to translate.', { itemIndex });
				}
				if (!isLanguageCode(target)) {
					throw new NodeOperationError(
						this.getNode(),
						'Select a target language or enter its language code.',
						{ itemIndex },
					);
				}

				let response: unknown;
				try {
					response = await this.helpers.httpRequest(
						googleTranslationRequest([text], 'auto', target),
					);
				} catch (error) {
					const failure = error as {
						statusCode?: number;
						response?: { status?: number; statusCode?: number };
					} | null;
					const status =
						failure?.statusCode ?? failure?.response?.statusCode ?? failure?.response?.status;
					throw new NodeApiError(
						this.getNode(),
						{
							message:
								status === 429
									? 'Google Translate rate-limited the request. Try again later.'
									: 'Google Translate request failed.',
						} as JsonObject,
						{ itemIndex, httpCode: status?.toString() },
					);
				}

				const result: unknown =
					Array.isArray(response) && response.length === 1 ? response[0] : undefined;
				const { text: translatedText, source: detectedSourceLanguage } =
					readGoogleTranslation(result);
				if (typeof translatedText !== 'string' || !translatedText.trim()) {
					throw new NodeOperationError(
						this.getNode(),
						'Google Translate returned an unexpected response.',
						{ itemIndex },
					);
				}
				output.push({
					json: {
						translatedText,
						...(typeof detectedSourceLanguage === 'string' && { detectedSourceLanguage }),
					},
					pairedItem,
				});
			} catch (error) {
				const failure =
					error instanceof NodeOperationError || error instanceof NodeApiError
						? error
						: new NodeOperationError(this.getNode(), 'Could not translate this item.', {
								itemIndex,
							});
				if (!this.continueOnFail()) throw failure;
				output.push({ json: { error: failure.message }, error: failure, pairedItem });
			}
		}
		return [output];
	}
}
