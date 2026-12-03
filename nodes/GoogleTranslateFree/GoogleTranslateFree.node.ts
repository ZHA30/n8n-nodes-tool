import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type {
	IExecuteFunctions,
	IHttpRequestOptions,
	INodeExecutionData,
	INodeType,
	JsonObject,
} from 'n8n-workflow';

const languageCodes =
	'af am ar az be bg bn bs ca ceb co cs cy da de el en eo es et eu fa fi fil fr fy ga gd gl gu ha haw he hi hmn hr ht hu hy id ig is it ja jv ka kk km kn ko ku ky la lb lo lt lv mg mi mk ml mn mr ms mt my ne nl no ny or pa pl ps pt ro ru rw sd si sk sl sm sn so sq sr st su sv sw ta te tg th tk tr tt uk ur ug uz vi xh yi yo zh-CN zh-TW zu'.split(
		' ',
	);
const googleLanguageAliases = new Map([
	['zh-Hans', 'zh-CN'],
	['zh-Hant', 'zh-TW'],
]);
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });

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
				options: languageCodes
					.map((code) => ({ name: languageNames.of(code) ?? code, value: code }))
					.sort((left, right) => left.name.localeCompare(right.name, 'en')),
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
				if (typeof target !== 'string' || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(target)) {
					throw new NodeOperationError(
						this.getNode(),
						'Select a target language or enter its language code.',
						{ itemIndex },
					);
				}

				const request: IHttpRequestOptions = {
					method: 'POST',
					url: 'https://translate.googleapis.com/translate_a/t',
					qs: {
						client: 'dict-chrome-ex',
						sl: 'auto',
						tl: googleLanguageAliases.get(target) ?? target,
					},
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
					body: `q=${encodeURIComponent(text)}`,
					json: true,
					timeout: 25_000,
					disableFollowRedirect: true,
				};
				let response: unknown;
				try {
					response = await this.helpers.httpRequest(request);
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
				const translatedText: unknown = Array.isArray(result) ? result[0] : result;
				const detectedSourceLanguage: unknown = Array.isArray(result) ? result[1] : undefined;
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
