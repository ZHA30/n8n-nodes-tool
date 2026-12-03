import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';

import { channelProperties, getAdditionalFields } from '../fields';
import { channelXml } from '../rss';

function feedPath(context: IHookFunctions | IWebhookFunctions): string {
	const path = context.getNodeParameter('path');
	if (typeof path !== 'string' || !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\.xml)?$/.test(path)) {
		throw new NodeOperationError(
			context.getNode(),
			'Enter an RSS path such as news or blog/news.xml.',
		);
	}
	return path;
}

export class RssWebhook implements INodeType {
	description: INodeType['description'] = {
		displayName: 'RSS Webhook',
		name: 'rssWebhook',
		icon: { light: 'file:../../icons/wrench.light.svg', dark: 'file:../../icons/wrench.dark.svg' },
		group: ['trigger'],
		version: 1,
		description: 'Start the workflow when an RSS reader requests the feed',
		subtitle: '={{ "/" + $parameter.path }}',
		defaults: { name: 'RSS Webhook' },
		codex: { categories: ['Utility'], alias: ['RSS Trigger', 'RSS Feed URL', 'Serve RSS'] },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'GET',
				isFullPath: true,
				path: '={{ $parameter.path }}',
				responseMode: 'responseNode',
			},
		],
		properties: [
			{
				displayName: 'Connect Respond to RSS Webhook downstream to return the feed.',
				name: 'responseNotice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Path',
				name: 'path',
				type: 'string',
				default: '',
				placeholder: 'blog/news.xml',
				required: true,
				noDataExpression: true,
				description: 'Unique GET path without a leading slash',
			},
			...channelProperties.map((property) => ({
				...property,
				displayName: property.required ? 'Channel ' + property.displayName : property.displayName,
			})),
		],
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				feedPath(this);
				return true;
			},
			async create(): Promise<boolean> {
				return true;
			},
			async delete(): Promise<boolean> {
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		feedPath(this);
		const node = this.getNode();
		const responseType = node.type.slice(0, node.type.lastIndexOf('.') + 1) + 'respondToRssWebhook';
		const responses = this.getChildNodes(node.name).filter(
			(child) => !child.disabled && child.type === responseType,
		);
		if (responses.length !== 1) {
			throw new NodeOperationError(
				node,
				'Connect exactly one enabled Respond to RSS Webhook node downstream.',
			);
		}

		const feedUrl = this.getNodeWebhookUrl('default');
		let channel: IDataObject;
		try {
			channel = Object.fromEntries(
				channelProperties.map(({ name }) => [name, this.getNodeParameter(name)]),
			) as IDataObject;
			const { link, ...additionalFields } = (channel.additionalFields ?? {}) as IDataObject;
			channel.link = link || feedUrl;
			channel.additionalFields = getAdditionalFields(additionalFields);
			channelXml(channel);
		} catch (error) {
			throw new NodeOperationError(node, error as Error);
		}

		return {
			workflowData: [
				[
					{
						json: {
							headers: this.getHeaderData(),
							query: this.getQueryData() as IDataObject,
							channel,
							feedUrl,
						},
					},
				],
			],
		};
	}
}
