import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions, INodeExecutionData, INodeType } from 'n8n-workflow';

import { articleFields, articleMainFields, getAdditionalFields } from '../fields';
import { feedXml, itemXml } from '../rss';

// eslint-disable-next-line @n8n/community-nodes/node-usable-as-tool -- This node completes an HTTP response.
export class RespondToRssWebhook implements INodeType {
	description: INodeType['description'] = {
		displayName: 'Respond to RSS Webhook',
		name: 'respondToRssWebhook',
		icon: { light: 'file:../../icons/wrench.light.svg', dark: 'file:../../icons/wrench.dark.svg' },
		group: ['transform'],
		version: 1,
		description: 'Return input items as an RSS 2.0 feed to the requester',
		subtitle: 'Return RSS feed',
		defaults: { name: 'Respond to RSS Webhook' },
		codex: { categories: ['Utility'], alias: ['Respond RSS', 'RSS Feed XML'] },
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		properties: [
			{
				displayName:
					'Connect RSS Webhook upstream. Provide Title or Description to map an article. For an empty feed, enable Always Output Data on the preceding node.',
				name: 'entryNotice',
				type: 'notice',
				default: '',
			},
			...articleMainFields,
			articleFields,
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const node = this.getNode();
		const entryType = node.type.slice(0, node.type.lastIndexOf('.') + 1) + 'rssWebhook';
		const entries = this.getParentNodes(node.name).filter(
			(parent) => !parent.disabled && parent.type === entryType,
		);
		if (entries.length !== 1) {
			throw new NodeOperationError(node, 'Connect exactly one enabled RSS Webhook node upstream.');
		}
		const trigger = this.getWorkflowDataProxy(0).$(entries[0].name);
		const channel = trigger.isExecuted ? trigger.first()?.json.channel : undefined;
		if (!channel || typeof channel !== 'object' || Array.isArray(channel)) {
			throw new NodeOperationError(node, 'Start this workflow from the RSS Webhook webhook.');
		}

		const articles: string[] = [];
		const pairedItem: Array<{ item: number }> = [];
		for (const [itemIndex, input] of this.getInputData().entries()) {
			// Always Output Data supplies an empty item when the preceding node has no results.
			if (Object.keys(input.json).length === 0 && !Object.keys(input.binary ?? {}).length) continue;
			try {
				const { link, pubDate, ...additionalFields } = this.getNodeParameter(
					'articleFields',
					itemIndex,
					{},
				) as IDataObject;
				articles.push(
					itemXml({
						title: this.getNodeParameter('title', itemIndex, ''),
						link,
						description: this.getNodeParameter('description', itemIndex, ''),
						pubDate,
						additionalFields: getAdditionalFields(additionalFields),
					}),
				);
				pairedItem.push({ item: itemIndex });
			} catch (error) {
				throw new NodeOperationError(node, error as Error, { itemIndex });
			}
		}

		let xml: string;
		try {
			xml = feedXml(channel as IDataObject, articles);
		} catch (error) {
			throw new NodeOperationError(node, error as Error);
		}
		await this.sendResponse({
			body: xml,
			statusCode: 200,
			headers: {
				'content-type': 'application/rss+xml; charset=utf-8',
				'x-content-type-options': 'nosniff',
			},
		});
		return [[{ json: { xml }, ...(pairedItem.length ? { pairedItem } : {}) }]];
	}
}
