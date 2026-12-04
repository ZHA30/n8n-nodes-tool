import { isSafeObjectProperty, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type { IExecuteFunctions, INodeExecutionData, INodeType } from 'n8n-workflow';

import { detectLanguage } from './language';

const defaultOutputField = 'language';

export class LanguageDetect implements INodeType {
	description: INodeType['description'] = {
		displayName: 'Language Detect',
		name: 'languageDetect',
		icon: { light: 'file:../icons/scan-text.light.svg', dark: 'file:../icons/scan-text.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: `={{ $parameter.operation === "html" ? "HTML" : $parameter.operation === "markdown" ? "Markdown" : "Plain Text" }}`,
		description: 'Identify the primary language of plain text, Markdown, or HTML locally',
		defaults: { name: 'Language Detect' },
		codex: {
			categories: ['Utility'],
			alias: ['Detect Language', 'Identify Language', 'Language Identification'],
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Plain Text',
						value: 'text',
						action: 'Detect plain text',
						description: 'Analyze the provided text as-is',
					},
					{
						name: 'Markdown',
						value: 'markdown',
						action: 'Detect markdown',
						description: 'Analyze rendered text and exclude code',
					},
					{
						name: 'HTML',
						value: 'html',
						action: 'Detect HTML',
						description: 'Analyze visible text and ignore HTML language declarations',
					},
				],
				default: 'text',
			},
			{
				displayName: 'Content',
				name: 'content',
				type: 'string',
				typeOptions: { rows: 5 },
				required: true,
				default: '',
				description:
					'Plain text, Markdown, or HTML to analyze. Empty or unidentifiable content returns und.',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Output Field',
						name: 'outputField',
						type: 'string',
						default: defaultOutputField,
						description:
							'Top-level field for the language code. An existing field with this name is overwritten.',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const output: INodeExecutionData[] = [];

		for (const [index, item] of items.entries()) {
			const pairedItem = { item: index };

			try {
				const operation = this.getNodeParameter('operation', index, 'text');
				if (operation !== 'text' && operation !== 'markdown' && operation !== 'html') {
					throw new NodeOperationError(this.getNode(), 'Select a language detection operation.', {
						itemIndex: index,
					});
				}

				const content = this.getNodeParameter('content', index);
				if (typeof content !== 'string') {
					throw new NodeOperationError(this.getNode(), 'Content must evaluate to a string.', {
						itemIndex: index,
					});
				}

				const options = this.getNodeParameter('options', index, {}) as { outputField?: unknown };
				const field = options.outputField ?? defaultOutputField;
				if (typeof field !== 'string' || !isSafeObjectProperty(field.trim())) {
					throw new NodeOperationError(this.getNode(), 'Enter a valid name for Output Field.', {
						itemIndex: index,
					});
				}

				const language = detectLanguage(content, operation);
				output.push({
					...item,
					json: { ...item.json, [field.trim() || defaultOutputField]: language },
					pairedItem,
				});
			} catch (error) {
				const failure =
					error instanceof NodeOperationError
						? error
						: new NodeOperationError(this.getNode(), error as Error, { itemIndex: index });

				if (!this.continueOnFail()) throw failure;
				output.push({
					...item,
					json: { ...item.json, error: failure.message },
					error: failure,
					pairedItem,
				});
			}
		}

		return [output];
	}
}
