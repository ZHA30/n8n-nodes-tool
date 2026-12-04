const { test } = require('node:test');
const assert = require('node:assert/strict');
const { NodeHelpers, Workflow } = require('n8n-workflow');
const { HtmlTranslate } = require('../dist/nodes/HtmlTranslate/HtmlTranslate.node');

const node = new HtmlTranslate();
const type = 'n8n-nodes-tool.htmlTranslate';
const workflowNode = {
	id: 'translate',
	name: 'HTML Translate',
	type,
	typeVersion: 1,
	position: [0, 0],
};

function context(parameters, { request, getModel, continueOnFail = false } = {}) {
	return {
		getInputData: () => [{ json: { retained: true }, binary: { file: { data: 'file' } } }],
		getNode: () => workflowNode,
		getNodeParameter: (name, _index, fallback) => parameters[name] ?? fallback,
		getInputConnectionData: getModel ?? (() => assert.fail('Unexpected model access')),
		helpers: { httpRequest: request ?? (() => assert.fail('Unexpected Google request')) },
		getExecutionCancelSignal: () => undefined,
		continueOnFail: () => continueOnFail,
	};
}

function readJsonl(content) {
	return content.split('\n').map((line) => {
		const [id, text] = JSON.parse(line);
		return { id, text };
	});
}

function writeJsonl(entries) {
	return entries.map(({ id, text }) => JSON.stringify([id, text])).join('\n');
}

test('n8n evaluates the Chat Model port only in Chat Model mode', () => {
	const description = node.description;
	const configuredNode = { ...workflowNode, parameters: {} };
	const workflow = new Workflow({
		nodes: [configuredNode],
		connections: {},
		active: false,
		nodeTypes: { getByNameAndVersion: () => node },
	});
	const saved = workflow.nodes[configuredNode.name];
	const inputs = () =>
		NodeHelpers.getNodeInputs(workflow, saved, description, { throwOnExpressionError: true });
	assert.deepEqual(inputs(), ['main']);
	saved.parameters.translationService = 'chatModel';
	assert.deepEqual(inputs(), [
		'main',
		{
			type: 'ai_languageModel',
			displayName: 'Chat Model',
			required: true,
			maxConnections: 1,
		},
	]);
	saved.parameters.needsFallback = true;
	saved.parameters.hasOutputParser = true;
	assert.deepEqual(
		inputs()
			.slice(1)
			.map(({ displayName }) => displayName),
		['Chat Model', 'Fallback Model'],
	);
	saved.parameters.translationService = 'google';
	assert.deepEqual(inputs(), ['main']);
});

test('Google batches webpage text and preserves attributes, skipped content and item data', async () => {
	const [items] = await node.execute.call(
		context(
			{
				html: '<!doctype html><html lang="en"><body><p>Read <a href="/docs">the docs</a>.</p><p>Welcome.</p><pre>Keep me</pre></body></html>',
				translateTo: 'zh-CN',
			},
			{
				request(config) {
					assert.deepEqual(new URLSearchParams(config.body).getAll('q'), [
						'Read <b10>the docs</b10>.',
						'Welcome.',
					]);
					return [
						['阅读<b10>文档</b10>。', 'en'],
						['欢迎。', 'en'],
					];
				},
			},
		),
	);
	assert.deepEqual(items, [
		{
			json: {
				retained: true,
				translatedHtml:
					'<!DOCTYPE html><html lang="zh-CN"><head></head><body><p>阅读<a href="/docs">文档</a>。</p><p>欢迎。</p><pre>Keep me</pre></body></html>',
			},
			binary: { file: { data: 'file' } },
			pairedItem: { item: 0 },
		},
	]);
});

test('Chat Model uses response IDs and falls back to text nodes when a placeholder is lost', async () => {
	let calls = 0;
	const [items] = await node.execute.call(
		context(
			{
				html: '<p>Hello <strong id="greeting">world</strong></p><p>Thanks.</p>',
				translateTo: 'de',
				translationService: 'chatModel',
				options: { bilingual: true, outputField: 'translation' },
			},
			{
				getModel(type, itemIndex) {
					assert.equal(type, 'ai_languageModel');
					assert.equal(itemIndex, 0);
					return {
						invoke(messages) {
							calls++;
							const inputs = readJsonl(messages[1].content);
							const translations = calls === 1 ? ['Hallo Welt', 'Danke.'] : ['Hallo', 'Welt'];
							return {
								content: [
									{
										type: 'text',
										text:
											'```jsonl\n' +
											writeJsonl(
												inputs
													.map(({ id }, index) => ({ id, text: translations[index] }))
													.reverse(),
											) +
											'\n```',
									},
								],
							};
						},
					};
				},
			},
		),
	);
	assert.equal(calls, 2);
	assert.equal(
		items[0].json.translation,
		'<p>Hello <strong id="greeting">world</strong><br><span class="html-translation" lang="de">Hallo <strong>Welt</strong></span></p>' +
			'<p>Thanks.<br><span class="html-translation" lang="de">Danke.</span></p>',
	);
});

test('Chat Model mode reports missing models and invalid responses as item errors', async () => {
	const params = { html: '<p>Hello</p>', translationService: 'chatModel', translateTo: 'de' };
	for (const [model, expected] of [
		[undefined, /Connect a Chat Model/],
		[{ invoke: () => ({ content: '["wrong","Hallo"]' }) }, /invalid translation ID/],
	]) {
		const [items] = await node.execute.call(
			context(params, { getModel: () => model, continueOnFail: true }),
		);
		assert.match(items[0].json.error, expected);
		assert.deepEqual(items[0].pairedItem, { item: 0 });
	}
});

function echoModel(maxTokens, calls, respond = (entries) => ({ content: writeJsonl(entries) })) {
	return {
		maxTokens,
		invoke(messages) {
			const entries = readJsonl(messages[1].content);
			calls.push(entries);
			return respond(entries, messages[0].content);
		},
	};
}

test('splits oversized HTML and batches by serialized input even with small model limits', async () => {
	const html =
		'<p>' +
		'A fairly long sentence. '.repeat(80) +
		'<img src="/image">End.</p>' +
		Array.from({ length: 15 }, (_, index) => `<p>Short paragraph ${index}.</p>`).join('');
	const calls = [];
	const [items] = await node.execute.call(
		context(
			{ html, translationService: 'chatModel', translateTo: 'de', options: { batchSize: 120 } },
			{ getModel: () => ({ ...echoModel(1, calls), contextWindow: 1 }) },
		),
	);
	assert.ok(calls.length > 2);
	assert.ok(calls.some((entries) => entries.length > 1));
	assert.ok(calls.every((entries) => Math.ceil(writeJsonl(entries).length / 3) <= 120));
	assert.equal(items[0].json.translatedHtml, html);
});

test('retries the same input batch on the fallback model regardless of its limits', async () => {
	const primaryCalls = [];
	const fallbackCalls = [];
	const primary = echoModel(280, primaryCalls, (entries, prompt) => {
		assert.match(prompt, /JSON Lines/);
		assert.match(prompt, /Use the glossary/);
		return {
			content: primaryCalls.length === 2 ? 'truncated' : writeJsonl(entries),
		};
	});
	const fallback = echoModel(90, fallbackCalls, (entries, prompt) => {
		assert.match(prompt, /Use the glossary/);
		return { content: writeJsonl(entries) };
	});
	const html = Array.from(
		{ length: 22 },
		(_, index) => `<p>Sentence number ${index} is here.</p>`,
	).join('');
	const [items] = await node.execute.call(
		context(
			{
				html,
				translationService: 'chatModel',
				translateTo: 'de',
				needsFallback: true,
				options: {
					batchSize: 75,
					translationInstructions: 'Use the glossary.\nKeep product names.',
				},
			},
			{
				getModel: (type) => {
					assert.equal(type, 'ai_languageModel');
					return [fallback, primary];
				},
			},
		),
	);
	assert.equal(items[0].json.translatedHtml, html);
	assert.ok(primaryCalls.length > 2);
	assert.deepEqual(fallbackCalls, [primaryCalls[1]]);
});

test(
	'fills a free slot while an earlier batch is pending and preserves order through fallbacks',
	{ timeout: 2000 },
	async () => {
		let active = 0;
		let peak = 0;
		const attempts = [];
		let releaseFirst;
		const firstPending = new Promise((resolve) => {
			releaseFirst = resolve;
		});
		const primary = echoModel(2000, [], async ([entry]) => {
			active++;
			peak = Math.max(peak, active);
			if (entry.id === 'p1') await firstPending;
			if (entry.id === 'p3') releaseFirst();
			active--;
			return { content: entry.id === 'p2' ? '{}' : writeJsonl([entry]) };
		});
		const fallback = echoModel(2000, [], ([entry]) => {
			attempts.push(['fallback', entry.text]);
			return { content: 'invalid' };
		});
		const [items] = await node.execute.call(
			context(
				{
					html: '<p>First sentence.</p><p>Second sentence.</p><p>Third sentence.</p>',
					translateTo: 'de',
					translationService: 'chatModel',
					needsFallback: true,
					fallbackToGoogle: true,
					options: { batchSize: 12, concurrentBatches: 2 },
				},
				{
					getModel: () => [fallback, primary],
					request({ body }) {
						attempts.push(['google', ...new URLSearchParams(body).getAll('q')]);
						return ['Der zweite Satz.'];
					},
				},
			),
		);
		assert.equal(peak, 2);
		assert.deepEqual(attempts, [
			['fallback', 'Second sentence.'],
			['google', 'Second sentence.'],
		]);
		assert.equal(
			items[0].json.translatedHtml,
			'<p>First sentence.</p><p>Der zweite Satz.</p><p>Third sentence.</p>',
		);
	},
);

test('round-trips escaped newlines and accepts concurrency above ten', async () => {
	const calls = [];
	const html = '<p>Hello\nworld</p>';
	const [items] = await node.execute.call(
		context(
			{
				html,
				translationService: 'chatModel',
				translateTo: 'de',
				options: { concurrentBatches: 20 },
			},
			{ getModel: () => echoModel(2000, calls) },
		),
	);
	assert.deepEqual(calls, [[{ id: 'p1', text: 'Hello\nworld' }]]);
	assert.equal(items[0].json.translatedHtml, html);
});

test('an omitted or cleared batch size sends a single batch regardless of model limits', async () => {
	const html = '<p>' + 'Sample sentence with technical terminology. '.repeat(74) + '</p>';
	for (const batchSize of [undefined, null, '', 500]) {
		const calls = [];
		const [[item]] = await node.execute.call(
			context(
				{ html, translationService: 'chatModel', translateTo: 'de', options: { batchSize } },
				{ getModel: () => echoModel(1, calls) },
			),
		);
		assert.equal(item.json.translatedHtml, html);
		if (batchSize === 500) assert.ok(calls.length > 1);
		else assert.equal(calls.length, 1);
	}
});
