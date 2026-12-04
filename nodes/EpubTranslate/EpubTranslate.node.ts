import { NodeOperationError } from 'n8n-workflow';
import { basename } from 'node:path';
import type { IExecuteFunctions, INodeExecutionData, INodeType } from 'n8n-workflow';
import { executeTranslation, HtmlTranslate } from '../HtmlTranslate/HtmlTranslate.node';
import { epubMimeType } from './archive';
import { translateEpub } from './epub';

const inputField = 'data';
const outputField = 'data';
const defaultBatchSize = 2000;
const htmlDescription = new HtmlTranslate().description;

// eslint-disable-next-line @n8n/community-nodes/node-usable-as-tool -- Chat Model is a sub-node of this workflow action.
export class EpubTranslate implements INodeType {
	description: INodeType['description'] = {
		...htmlDescription,
		displayName: 'EPUB Translate',
		name: 'epubTranslate',
		icon: {
			light: 'file:../icons/book-open-text.light.svg',
			dark: 'file:../icons/book-open-text.dark.svg',
		},
		description: 'Translate EPUB chapters and their table of contents',
		subtitle: 'Translate EPUB',
		defaults: { name: 'EPUB Translate' },
		codex: {
			...htmlDescription.codex,
			alias: ['Translate EPUB', 'Translate Ebook', 'Translate Book'],
		},
		properties: [
			{
				displayName: 'Input Binary Field',
				name: 'inputBinaryField',
				type: 'string',
				default: inputField,
				required: true,
				description: 'Name of the binary field containing the EPUB file',
			},
			...htmlDescription.properties
				.filter(({ name }) => name !== 'html')
				.map((property) => {
					if (property.name !== 'options') return property;
					return {
						...property,
						options: [
							{
								displayName: 'Output Binary Field',
								name: 'outputBinaryField',
								type: 'string' as const,
								default: '',
								placeholder: outputField,
								description:
									'Name of the binary field to receive the translated EPUB file. Defaults to data.',
							},
							...(property.options
								?.filter((option) => !['bilingual', 'outputField'].includes(option.name))
								.map((option) =>
									option.name === 'batchSize'
										? {
												...option,
												default: defaultBatchSize,
												placeholder: String(defaultBatchSize),
												description:
													'Estimated JSONL input tokens per model batch. Defaults to 2000 when empty.',
											}
										: option,
								) ?? []),
						],
					};
				}),
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		return await executeTranslation.call(this, {
			format: 'EPUB',
			defaultBatchSize,
			itemConcurrency: 2,
			load: (context, item, index) => {
				const input =
					(context.getNodeParameter('inputBinaryField', index, inputField) as string).trim() ||
					inputField;
				const outputName = context.getNodeParameter('options.outputBinaryField', index, '');
				const output = (outputName as string).trim() || outputField;
				if (output !== input && Object.hasOwn(item.binary ?? {}, output))
					throw new NodeOperationError(
						context.getNode(),
						'Choose an output binary field that does not already contain a file.',
						{ itemIndex: index },
					);
				const file = context.helpers.assertBinaryData(index, input);
				return async (options) => {
					const source = await context.helpers.getBinaryDataBuffer(index, input);
					const result = await translateEpub(source, { ...options, signal: options.signal! });
					const name = basename(file.fileName ?? 'book', '.epub').replace(/\.epub$/i, '');
					const binary = { ...item.binary };
					delete binary[input];
					const translatedFile = await context.helpers.prepareBinaryData(
						result,
						`${name}.${options.target}.epub`,
						epubMimeType,
					);
					options.signal?.throwIfAborted();
					return {
						json: item.json,
						pairedItem: { item: index },
						binary: { ...binary, [output]: translatedFile },
					};
				};
			},
		});
	}
}
