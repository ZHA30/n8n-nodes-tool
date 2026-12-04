import { Readability as ArticleReader } from '@mozilla/readability';
import { JSDOM } from 'jsdom';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type { IExecuteFunctions, INodeExecutionData, INodeType } from 'n8n-workflow';

export class Readability implements INodeType {
	// eslint-disable-next-line @n8n/community-nodes/resource-operation-pattern -- The node exposes one extraction action.
	description: INodeType['description'] = {
		displayName: 'Readability',
		name: 'readability',
		icon: {
			light: 'file:../icons/book-open-text.light.svg',
			dark: 'file:../icons/book-open-text.dark.svg',
		},
		group: ['transform'],
		version: 1,
		description: 'Extract the main article from HTML with Mozilla Readability',
		subtitle: 'Extract article',
		defaults: { name: 'Readability' },
		codex: {
			categories: ['Utility'],
			alias: ['Extract Article', 'Reader Mode', 'Extract Main Content'],
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		properties: [
			{
				displayName: 'HTML',
				name: 'html',
				type: 'string',
				typeOptions: { rows: 5 },
				default: '',
				required: true,
				description: 'The HTML document to extract the main article from',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Page URL',
						name: 'pageUrl',
						type: 'string',
						default: '',
						placeholder: 'https://example.com/articles/story',
						description: 'Original page URL used to resolve relative links and images',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const output: INodeExecutionData[] = [];

		for (const [itemIndex] of this.getInputData().entries()) {
			const pairedItem = { item: itemIndex };
			try {
				const html = this.getNodeParameter('html', itemIndex);
				if (typeof html !== 'string' || !html.trim()) {
					throw new NodeOperationError(this.getNode(), 'Enter an HTML document.', { itemIndex });
				}

				const { pageUrl = '' } = this.getNodeParameter('options', itemIndex, {}) as {
					pageUrl?: unknown;
				};
				const pageUrlText = typeof pageUrl === 'string' ? pageUrl.trim() : undefined;
				const url = pageUrlText ? URL.parse(pageUrlText) : undefined;
				if (pageUrlText === undefined || url === null) {
					throw new NodeOperationError(this.getNode(), 'Enter an absolute Page URL.', {
						itemIndex,
					});
				}
				if (url && !['http:', 'https:'].includes(url.protocol)) {
					throw new NodeOperationError(this.getNode(), 'Use an HTTP or HTTPS Page URL.', {
						itemIndex,
					});
				}

				const dom = new JSDOM(html, { url: url?.href });
				try {
					const article = new ArticleReader(dom.window.document).parse();
					if (!article?.textContent?.trim()) {
						throw new NodeOperationError(this.getNode(), 'No article text was found in the HTML.', {
							itemIndex,
						});
					}
					output.push({ json: { ...article }, pairedItem });
				} finally {
					dom.window.close();
				}
			} catch (error) {
				const failure =
					error instanceof NodeOperationError
						? error
						: new NodeOperationError(
								this.getNode(),
								'Could not extract the article from the HTML.',
								{
									itemIndex,
								},
							);
				if (!this.continueOnFail()) throw failure;
				output.push({ json: { error: failure.message }, error: failure, pairedItem });
			}
		}

		return [output];
	}
}
