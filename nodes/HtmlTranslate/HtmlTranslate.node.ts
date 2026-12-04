import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type { IExecuteFunctions, INodeExecutionData, INodeType } from 'n8n-workflow';
import { isLanguageCode, translationLanguages } from '../shared/translationLanguages';
import { createTranslationScheduler } from './concurrency';
import type { TranslationOptions } from './html';
import { translateHtml } from './html';
import { isChatModel, modelTranslator } from './model';
import { googleScheduling, googleTranslator } from './services';

const mainInputs = [NodeConnectionTypes.Main];
const modelInput = {
	type: NodeConnectionTypes.AiLanguageModel,
	displayName: 'Chat Model',
	required: true,
	maxConnections: 1,
};
const fallbackInput = { ...modelInput, displayName: 'Fallback Model' };
const modelMode = { show: { translationService: ['chatModel'] } };

// eslint-disable-next-line @n8n/community-nodes/node-usable-as-tool -- Chat Model is a sub-node of this workflow action.
export class HtmlTranslate implements INodeType {
	// eslint-disable-next-line @n8n/community-nodes/resource-operation-pattern -- The node exposes one translation action.
	description: INodeType['description'] = {
		displayName: 'HTML Translate',
		name: 'htmlTranslate',
		icon: { light: 'file:../icons/file-code.light.svg', dark: 'file:../icons/file-code.dark.svg' },
		group: ['transform'],
		version: 1,
		description: 'Translate HTML while preserving links and formatting',
		subtitle: 'Translate HTML',
		defaults: { name: 'HTML Translate' },
		codex: {
			categories: ['Utility', 'AI'],
			alias: ['Translate HTML', 'Translate Web Page', 'Bilingual Translation'],
			subcategories: { AI: ['Root Nodes'] },
		},
		inputs: `={{ $parameter.translationService === 'chatModel'
			? ${JSON.stringify([...mainInputs, modelInput])}
				.concat($parameter.needsFallback ? [${JSON.stringify(fallbackInput)}] : [])
			: ${JSON.stringify(mainInputs)} }}`,
		outputs: [NodeConnectionTypes.Main],
		properties: [
			{
				displayName: 'HTML',
				name: 'html',
				type: 'string',
				typeOptions: { rows: 5 },
				default: '',
				required: true,
			},
			{
				displayName: 'Translation Service',
				name: 'translationService',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Chat Model', value: 'chatModel' },
					{ name: 'Google Translate Free', value: 'google' },
				],
				default: 'google',
			},
			{
				displayName: 'Translate To',
				name: 'translateTo',
				type: 'options',
				options: translationLanguages,
				default: '',
				required: true,
				description: 'Choose the target language or enter its language code using an expression',
			},
			{
				displayName: 'Enable Fallback Model',
				name: 'needsFallback',
				type: 'boolean',
				default: false,
				noDataExpression: true,
				displayOptions: modelMode,
				description: 'Whether to send a failed batch to a second model',
			},
			{
				displayName: 'Fallback to Google Translate Free',
				name: 'fallbackToGoogle',
				type: 'boolean',
				default: false,
				displayOptions: modelMode,
				description:
					'Whether to send failed batches to Google Translate Free after trying the enabled models',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Bilingual',
						name: 'bilingual',
						type: 'boolean',
						default: false,
						description: 'Whether to keep the original text and add the translation below it',
					},
					{
						displayName: 'Input Size',
						name: 'batchSize',
						type: 'number',
						typeOptions: { minValue: 1, numberPrecision: 0 },
						default: null,
						placeholder: 'No Limit',
						displayOptions: { show: { '/translationService': ['chatModel'] } },
						description:
							'Optional limit on estimated JSONL input tokens per batch. Leave empty to send the input in one batch.',
					},
					{
						displayName: 'Model Concurrency',
						name: 'concurrentBatches',
						type: 'number',
						noDataExpression: true,
						typeOptions: { minValue: 1, numberPrecision: 0 },
						default: 1,
						displayOptions: { show: { '/translationService': ['chatModel'] } },
						description:
							'Maximum number of Chat Model and Fallback Model requests at the same time across all input items',
					},
					{
						displayName: 'Output Field',
						name: 'outputField',
						type: 'string',
						default: 'translatedHtml',
					},
					{
						displayName: 'Source Language',
						name: 'sourceLanguage',
						type: 'string',
						default: 'auto',
						description: 'Source language code or auto to detect the language',
					},
					{
						displayName: 'Translation Instructions',
						name: 'translationInstructions',
						type: 'string',
						typeOptions: { rows: 6 },
						default: '',
						displayOptions: { show: { '/translationService': ['chatModel'] } },
						description:
							'Additional terminology or style instructions for the Chat Model and Fallback Model',
					},
				],
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		return executeTranslation.call(this, {
			format: 'HTML',
			load: (context, item, itemIndex) => {
				const html = context.getNodeParameter('html', itemIndex);
				if (typeof html !== 'string' || !html.trim())
					throw new NodeOperationError(context.getNode(), 'Enter HTML to translate.', {
						itemIndex,
					});
				return async (options) => {
					const result = await translateHtml(html, options);
					const field = options.outputField?.trim() || 'translatedHtml';
					return {
						json: { ...item.json, [field]: result },
						binary: item.binary,
						pairedItem: { item: itemIndex },
					};
				};
			},
		});
	}
}

type TranslationJob = (
	options: TranslationOptions & { outputField?: string },
) => Promise<INodeExecutionData>;

export async function executeTranslation(
	this: IExecuteFunctions,
	adapter: {
		format: string;
		defaultBatchSize?: number;
		itemConcurrency?: number;
		load: (context: IExecuteFunctions, item: INodeExecutionData, index: number) => TranslationJob;
	},
): Promise<INodeExecutionData[][]> {
	const items = this.getInputData();
	if (!items.length) return [[]];
	const useModel = this.getNodeParameter('translationService', 0, 'google') === 'chatModel';
	const concurrency = useModel
		? (this.getNodeParameter('options.concurrentBatches', 0, 1) as number)
		: 1;
	const validConcurrency = Number.isSafeInteger(concurrency) && concurrency >= 1;
	const controller = new AbortController();
	const cancelSignal = this.getExecutionCancelSignal();
	const continueOnFail = this.continueOnFail();
	const scheduler = createTranslationScheduler(
		validConcurrency ? concurrency : 1,
		cancelSignal,
		continueOnFail,
		{ controller },
	);
	const googleScheduler = createTranslationScheduler(
		googleScheduling.concurrency,
		cancelSignal,
		continueOnFail,
		{ controller, minInterval: googleScheduling.minInterval },
	);
	const output = await scheduler.map(
		items,
		async (item, itemIndex): Promise<INodeExecutionData> => {
			const pairedItem = { item: itemIndex };
			try {
				if (!validConcurrency) {
					throw new NodeOperationError(
						this.getNode(),
						'Model Concurrency must be a positive whole number.',
						{ itemIndex },
					);
				}
				const translate = adapter.load(this, item, itemIndex);
				const target = this.getNodeParameter('translateTo', itemIndex);
				const service = this.getNodeParameter('translationService', itemIndex, 'google');
				const options = this.getNodeParameter('options', itemIndex, {}) as {
					bilingual?: boolean;
					outputField?: string;
					sourceLanguage?: string;
					batchSize?: number | null | '';
					translationInstructions?: string | null;
				};
				const source = options.sourceLanguage?.trim() || 'auto';

				if (!isLanguageCode(target) || target.toLowerCase() === 'auto') {
					throw new NodeOperationError(
						this.getNode(),
						'Select a target language or enter its language code.',
						{ itemIndex },
					);
				}
				if (source !== 'auto' && !isLanguageCode(source)) {
					throw new NodeOperationError(this.getNode(), 'Enter a source language code or auto.', {
						itemIndex,
					});
				}

				if (service !== 'google' && service !== 'chatModel') {
					throw new NodeOperationError(this.getNode(), 'Select a translation service.', {
						itemIndex,
					});
				}
				const useModel = service === 'chatModel';
				let translator;
				if (useModel) {
					const connectedModels = await this.getInputConnectionData(
						NodeConnectionTypes.AiLanguageModel,
						itemIndex,
					);
					// n8n returns connections of the same type in reverse input order.
					const [model, fallback] = Array.isArray(connectedModels)
						? [...connectedModels].reverse()
						: [connectedModels];
					if (!isChatModel(model)) {
						throw new NodeOperationError(
							this.getNode(),
							`Connect a Chat Model to translate ${adapter.format}.`,
							{ itemIndex },
						);
					}
					const needsFallback = this.getNodeParameter('needsFallback', itemIndex, false);
					if (needsFallback && !isChatModel(fallback)) {
						throw new NodeOperationError(this.getNode(), 'Connect a Fallback Model.', {
							itemIndex,
						});
					}
					const batchSize =
						options.batchSize === ''
							? adapter.defaultBatchSize
							: (options.batchSize ?? adapter.defaultBatchSize);
					if (batchSize !== undefined && (!Number.isSafeInteger(batchSize) || batchSize < 1)) {
						throw new NodeOperationError(
							this.getNode(),
							'Input Size must be a positive whole number.',
							{ itemIndex },
						);
					}
					const googleFallback = this.getNodeParameter('fallbackToGoogle', itemIndex, false)
						? googleTranslator(this, itemIndex, source, target, googleScheduler)
						: undefined;
					translator = modelTranslator(this, itemIndex, model, {
						source,
						target,
						batchSize,
						instructions: options.translationInstructions?.trim() ?? '',
						fallback: needsFallback && isChatModel(fallback) ? fallback : undefined,
						scheduler,
						googleFallback,
					});
				} else {
					translator = googleTranslator(this, itemIndex, source, target, googleScheduler);
				}
				const result = await translate({
					target,
					bilingual: options.bilingual ?? false,
					outputField: options.outputField,
					signal: scheduler.signal,
					...translator,
				});
				return result;
			} catch (error) {
				const failure =
					error instanceof NodeApiError || error instanceof NodeOperationError
						? error
						: new NodeOperationError(
								this.getNode(),
								error instanceof Error ? error : String(error),
								{ itemIndex },
							);
				if (!this.continueOnFail() || scheduler.signal.aborted) throw failure;
				return {
					json: { ...item.json, error: failure.message },
					binary: item.binary,
					error: failure,
					pairedItem,
				};
			}
		},
		true,
		scheduler.signal,
		adapter.itemConcurrency ?? Infinity,
	);
	return [output];
}
