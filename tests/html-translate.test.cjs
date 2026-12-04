const { test } = require('node:test');
const assert = require('node:assert/strict');
const { NodeApiError, NodeHelpers, Workflow } = require('n8n-workflow');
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

function context(parameters, { request, getModel, continueOnFail = false, items, signal } = {}) {
	return {
		getInputData: () => items ?? [{ json: { retained: true }, binary: { file: { data: 'file' } } }],
		getNode: () => workflowNode,
		getNodeParameter: (name, index, fallback) =>
			name
				.split('.')
				.reduce(
					(value, key) => value?.[key],
					typeof parameters === 'function' ? parameters(index) : parameters,
				) ?? fallback,
		getInputConnectionData: getModel ?? (() => assert.fail('Unexpected model access')),
		helpers: { httpRequest: request ?? (() => assert.fail('Unexpected Google request')) },
		getExecutionCancelSignal: () => signal,
		continueOnFail: () => continueOnFail,
	};
}

function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test(
	'terminal Google fallback failure stops model work before its other Google request drains',
	{ timeout: 3000 },
	async () => {
		const secondGoogleStarted = deferred();
		const releaseGoogle = deferred();
		const releaseModel = deferred();
		const calls = [];
		let modelSignal;
		let googleCalls = 0;
		let settled = false;
		const longHtml = Array.from(
			{ length: 5 },
			(_, index) => `<p>Paragraph ${index}. ${'x'.repeat(2987)}</p>`,
		).join('');
		const execution = node.execute.call(
			context(
				(index) => ({
					html: index === 0 ? longHtml : `<p>Item ${index}.</p>`,
					translationService: 'chatModel',
					translateTo: 'de',
					fallbackToGoogle: index === 0,
					options: { concurrentBatches: 1 },
				}),
				{
					items: Array.from({ length: 4 }, (_, index) => ({ json: { index } })),
					getModel(_type, index) {
						return {
							async invoke(messages, { signal }) {
								calls.push(['model', index]);
								if (index === 0) return { content: 'invalid JSONL' };
								modelSignal = signal;
								await releaseModel.promise;
								return { content: messages[1].content };
							},
						};
					},
					async request({ body }) {
						const index = googleCalls++;
						calls.push(['google', index]);
						if (index === 0) {
							await secondGoogleStarted.promise;
							return [];
						}
						secondGoogleStarted.resolve();
						await releaseGoogle.promise;
						return new URLSearchParams(body).getAll('q');
					},
				},
			),
		);
		const outcome = execution.then(
			(value) => {
				settled = true;
				return { value };
			},
			(error) => {
				settled = true;
				return { error };
			},
		);
		await secondGoogleStarted.promise;
		await flush();
		assert.equal(
			modelSignal.aborted,
			true,
			'stop the model queue when the final Google service fails',
		);
		assert.equal(settled, false);
		assert.deepEqual(
			calls.filter(([service]) => service === 'model').map(([, index]) => index),
			[0, 1],
		);
		releaseModel.resolve();
		await flush();
		assert.equal(settled, false);
		releaseGoogle.resolve();
		const { error } = await outcome;
		assert.match(error.message, /All configured translation services failed/);
		assert.match(error.description, /Chat Model:.*invalid JSONL/);
		assert.match(error.description, /Google Translate Free:.*unexpected response/);
		assert.deepEqual(
			calls.filter(([service]) => service === 'model').map(([, index]) => index),
			[0, 1],
		);
	},
);

test('only Chat Model exposes Input Size and Model Concurrency and Google ignores their saved values', async () => {
	const options = node.description.properties.find(({ name }) => name === 'options').options;
	for (const [name, displayName] of [
		['batchSize', 'Input Size'],
		['concurrentBatches', 'Model Concurrency'],
	]) {
		const property = options.find((option) => option.name === name);
		assert.equal(property.displayName, displayName);
		assert.deepEqual(property.displayOptions, { show: { '/translationService': ['chatModel'] } });
	}
	let calls = 0;
	const [output] = await node.execute.call(
		context(
			(index) => ({
				html: `<p>Hello ${index}.</p>`,
				translateTo: 'de',
				translationService: 'google',
				options: { concurrentBatches: index ? 'invalid' : 0, batchSize: -1 },
			}),
			{
				items: [{ json: { index: 0 } }, { json: { index: 1 } }],
				request({ body }) {
					calls++;
					return new URLSearchParams(body).getAll('q');
				},
			},
		),
	);
	assert.equal(calls, 2);
	assert.deepEqual(
		output.map(({ json }) => json.translatedHtml),
		['<p>Hello 0.</p>', '<p>Hello 1.</p>'],
	);
});

test(
	'Google batches exactly twelve thousand characters and splits longer source chunks at three thousand',
	{ timeout: 3000 },
	async () => {
		const exact = Array.from(
			{ length: 5 },
			(_, index) => `Paragraph ${index}. ` + 'x'.repeat(2987),
		);
		assert.ok(exact.every((text) => text.length === 3000));
		const requests = [];
		const html = exact.map((text) => `<p>${text}</p>`).join('');
		const [output] = await node.execute.call(
			context(
				{ html, translateTo: 'de' },
				{
					request({ body }) {
						const texts = new URLSearchParams(body).getAll('q');
						requests.push(texts);
						return texts;
					},
				},
			),
		);
		assert.deepEqual(
			requests.map((texts) => texts.length),
			[4, 1],
		);
		assert.deepEqual(
			requests.map((texts) => texts.reduce((sum, text) => sum + text.length, 0)),
			[12000, 3000],
		);
		assert.equal(output[0].json.translatedHtml, html);
		const longHtml = '<p>' + 'A long source sentence. '.repeat(300) + '</p>';
		const longRequests = [];
		const [longOutput] = await node.execute.call(
			context(
				{ html: longHtml, translateTo: 'de' },
				{
					request({ body }) {
						const texts = new URLSearchParams(body).getAll('q');
						longRequests.push(...texts);
						return texts;
					},
				},
			),
		);
		assert.ok(longRequests.length > 1);
		assert.ok(longRequests.every((text) => text.length <= 3000));
		assert.equal(longOutput[0].json.translatedHtml, longHtml);
	},
);

test(
	'unlimited model input stays whole above Google limits and Google fallback preserves long HTML placeholders',
	{ timeout: 3000 },
	async () => {
		const html =
			'<p id="paragraph">' +
			'a'.repeat(2999) +
			'🚀 ' +
			'A long sentence with context &amp; emoji 🚀. '.repeat(60) +
			'<strong class="highlight"><a href="/docs">Read &amp; documentation 🚀.</a></strong>' +
			'<img src="/logo.png" alt="Brand"><code>KEEP_OPAQUE_CODE</code>' +
			'More context remains. '.repeat(120) +
			'</p>';
		const modelRequests = [];
		const googleRequests = [];
		const [output] = await node.execute.call(
			context(
				{
					html,
					translateTo: 'de',
					translationService: 'chatModel',
					fallbackToGoogle: true,
					options: { concurrentBatches: 1 },
				},
				{
					getModel: () => ({
						invoke(messages) {
							const entries = readJsonl(messages[1].content);
							modelRequests.push(entries);
							return { content: 'invalid JSONL' };
						},
					}),
					request({ body }) {
						const texts = new URLSearchParams(body).getAll('q');
						assert.ok(texts.every((text) => text.isWellFormed()));
						assert.ok(
							texts.every((text) => !text.includes('KEEP_OPAQUE_CODE') && !text.includes('Brand')),
						);
						googleRequests.push(texts);
						return texts;
					},
				},
			),
		);
		assert.equal(modelRequests.length, 1);
		assert.equal(modelRequests[0].length, 1);
		assert.ok(modelRequests[0][0].text.length > 3000);
		assert.match(modelRequests[0][0].text, /<b10><b11>Read &amp; documentation 🚀\.<\/b11><\/b10>/);
		assert.ok(!modelRequests[0][0].text.includes('KEEP_OPAQUE_CODE'));
		assert.ok(googleRequests.flat().length > 1);
		assert.ok(
			googleRequests.every(
				(texts) =>
					texts.length <= 40 &&
					texts.reduce((sum, text) => sum + text.length, 0) <= 12000 &&
					texts.every((text) => text.length <= 3000),
			),
		);
		assert.equal(output[0].json.translatedHtml, html);
	},
);

test(
	'canceling execution stops both service queues and drains their in-flight providers',
	{ timeout: 3000 },
	async () => {
		const controller = new AbortController();
		const googleStarted = deferred();
		let googleCalls = 0;
		const modelStarted = deferred();
		const releaseGoogle = deferred();
		const releaseModel = deferred();
		const calls = [];
		let settled = false;
		const execution = node.execute.call(
			context(
				(index) => ({
					html: `<p>Item ${index}.</p>`,
					translateTo: 'de',
					translationService: 'chatModel',
					fallbackToGoogle: index < 5,
					options: { concurrentBatches: 1 },
				}),
				{
					items: Array.from({ length: 8 }, (_, index) => ({ json: { index } })),
					signal: controller.signal,
					continueOnFail: true,
					getModel(_type, index) {
						return {
							async invoke(messages) {
								calls.push(['model', index]);
								if (index < 5) return { content: 'invalid JSONL' };
								modelStarted.resolve();
								await releaseModel.promise;
								return { content: messages[1].content };
							},
						};
					},
					async request({ body }) {
						calls.push(['google']);
						if (++googleCalls === 4) googleStarted.resolve();
						await releaseGoogle.promise;
						return new URLSearchParams(body).getAll('q');
					},
				},
			),
		);
		const outcome = execution.then(
			(value) => {
				settled = true;
				return { value };
			},
			(error) => {
				settled = true;
				return { error };
			},
		);
		await Promise.all([googleStarted.promise, modelStarted.promise]);
		controller.abort(new Error('Stop both services'));
		await flush();
		assert.equal(settled, false);
		assert.deepEqual(
			calls.filter(([service]) => service === 'model').map(([, index]) => index),
			[0, 1, 2, 3, 4, 5],
		);
		assert.equal(calls.filter(([service]) => service === 'google').length, 4);
		releaseModel.resolve();
		await flush();
		assert.equal(settled, false);
		releaseGoogle.resolve();
		const { error } = await outcome;
		assert.match(error.message, /Stop both services/);
		assert.deepEqual(
			calls.filter(([service]) => service === 'model').map(([, index]) => index),
			[0, 1, 2, 3, 4, 5],
		);
		assert.equal(calls.filter(([service]) => service === 'google').length, 4);
	},
);

test(
	'a fatal model failure stops both queues while an in-flight Google fallback drains',
	{ timeout: 3000 },
	async () => {
		const googleStarted = deferred();
		let googleCalls = 0;
		const modelStopped = deferred();
		const failModel = deferred();
		const releaseGoogle = deferred();
		const releaseOtherModels = deferred();
		const calls = [];
		let settled = false;
		const execution = node.execute.call(
			context(
				(index) => ({
					html: `<p>Item ${index}.</p>`,
					translateTo: 'de',
					translationService: 'chatModel',
					fallbackToGoogle: index < 5,
					options: { concurrentBatches: 1 },
				}),
				{
					items: Array.from({ length: 8 }, (_, index) => ({ json: { index } })),
					getModel(_type, index) {
						return {
							async invoke(messages, { signal }) {
								calls.push(['model', index]);
								if (index < 5) return { content: 'invalid JSONL' };
								if (index === 5) {
									signal.addEventListener('abort', () => modelStopped.resolve(), { once: true });
									await failModel.promise;
									return { content: 'invalid JSONL' };
								}
								await releaseOtherModels.promise;
								return { content: messages[1].content };
							},
						};
					},
					async request({ body }) {
						calls.push(['google']);
						if (++googleCalls === 4) googleStarted.resolve();
						await releaseGoogle.promise;
						return new URLSearchParams(body).getAll('q');
					},
				},
			),
		);
		const outcome = execution.then(
			(value) => {
				settled = true;
				return { value };
			},
			(error) => {
				settled = true;
				return { error };
			},
		);
		await googleStarted.promise;
		failModel.resolve();
		await modelStopped.promise;
		await flush();
		assert.equal(settled, false);
		const callsAtStop = [...calls];
		assert.equal(callsAtStop.filter(([service]) => service === 'google').length, 4);
		releaseOtherModels.resolve();
		await flush();
		assert.equal(settled, false);
		assert.deepEqual(calls, callsAtStop);
		releaseGoogle.resolve();
		const { error } = await outcome;
		assert.match(error.message, /invalid JSONL/);
		assert.deepEqual(calls, callsAtStop);
	},
);

test(
	'canceling a single in-flight batch cannot return success when the provider ignores abort',
	{ timeout: 2000 },
	async () => {
		for (const translationService of ['chatModel', 'google']) {
			const controller = new AbortController();
			const started = deferred();
			const release = deferred();
			let settled = false;
			const execution = node.execute.call(
				context(
					{ html: '<p>Hello.</p>', translateTo: 'de', translationService },
					{
						signal: controller.signal,
						continueOnFail: true,
						getModel: () => ({
							async invoke(messages) {
								started.resolve();
								await release.promise;
								return { content: messages[1].content };
							},
						}),
						async request() {
							started.resolve();
							await release.promise;
							return ['Hallo.'];
						},
					},
				),
			);
			const outcome = execution.then(
				(value) => {
					settled = true;
					return { value };
				},
				(error) => {
					settled = true;
					return { error };
				},
			);
			await started.promise;
			controller.abort(new Error('Canceled final batch'));
			await flush();
			assert.equal(settled, false);
			release.resolve();
			const { error } = await outcome;
			assert.ok(error, `${translationService} must reject canceled execution`);
			assert.match(error.message, /Canceled final batch/);
		}
	},
);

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

test(
	'shares the model limit across item batches and restores out-of-order results to input order',
	{ timeout: 3000 },
	async () => {
		const items = Array.from({ length: 4 }, (_, index) => ({
			json: { index },
			binary: { file: { data: `file-${index}` } },
		}));
		const firstWave = deferred();
		const pending = [];
		const completed = [];
		const modelIndices = [];
		let active = 0;
		let peak = 0;
		const execution = node.execute.call(
			context(
				(index) => ({
					html: `<p>Item ${index} one.</p><p>Item ${index} two.</p>`,
					translationService: 'chatModel',
					translateTo: index % 2 ? 'fr' : 'de',
					options: {
						batchSize: 12,
						concurrentBatches: index === 0 ? 3 : 20,
						outputField: `result${index}`,
					},
				}),
				{
					items,
					getModel(_type, itemIndex) {
						modelIndices.push(itemIndex);
						return {
							async invoke(messages) {
								const entries = readJsonl(messages[1].content);
								assert.equal(entries.length, 1);
								assert.match(
									messages[0].content,
									new RegExp(`to ${itemIndex % 2 ? 'fr' : 'de'}\\.`),
								);
								active++;
								peak = Math.max(peak, active);
								const gate = deferred();
								pending.push({ itemIndex, gate });
								if (active === 3) firstWave.resolve();
								await gate.promise;
								active--;
								completed.push(itemIndex);
								return {
									content: writeJsonl(
										entries.map(({ id, text }) => ({
											id,
											text: text.replace('Item', 'Translated'),
										})),
									),
								};
							},
						};
					},
				},
			),
		);
		await firstWave.promise;
		assert.equal(pending.length, 3);
		assert.ok(new Set(pending.map(({ itemIndex }) => itemIndex)).size > 1);
		for (let index = 0; index < 8; index++) {
			assert.ok(pending.length > 0);
			pending.pop().gate.resolve();
			await flush();
		}
		const [output] = await execution;
		assert.equal(peak, 3);
		assert.equal(active, 0);
		assert.deepEqual(modelIndices, [0, 1, 2, 3]);
		assert.notDeepEqual(completed, [...completed].sort());
		assert.deepEqual(
			output,
			items.map((item, index) => ({
				json: {
					index,
					[`result${index}`]: `<p>Translated ${index} one.</p><p>Translated ${index} two.</p>`,
				},
				binary: item.binary,
				pairedItem: { item: index },
			})),
		);
	},
);

test(
	'continueOnFail preserves mixed item results and stops queued batches of the failed item',
	{ timeout: 3000 },
	async () => {
		const held = deferred();
		const failedItemStopped = deferred();
		const calls = [];
		const items = [
			{ json: { name: 'good' }, binary: { file: { data: 'good-file' } } },
			{ json: { name: 'bad' }, binary: { file: { data: 'bad-file' } } },
			{ json: { name: 'later' } },
		];
		const execution = node.execute.call(
			context(
				(index) => ({
					html:
						index === 0
							? '<p>Hold one.</p><p>Hold two.</p>'
							: index === 1
								? '<p>Fail one.</p><p>Fail two.</p><p>Fail three.</p>'
								: '<p>Later.</p>',
					translationService: 'chatModel',
					translateTo: 'de',
					options: { concurrentBatches: 3, batchSize: 11 },
				}),
				{
					items,
					continueOnFail: true,
					getModel(_type, index) {
						return {
							async invoke(messages, { signal }) {
								const entries = readJsonl(messages[1].content);
								calls.push([index, ...entries.map(({ text }) => text)]);
								if (index === 0) await held.promise;
								if (index === 1) {
									if (entries[0].id === 'p1') {
										signal.addEventListener('abort', () => failedItemStopped.resolve(), {
											once: true,
										});
										return { content: 'invalid JSONL' };
									}
									if (!signal.aborted)
										await new Promise((resolve) =>
											signal.addEventListener('abort', resolve, { once: true }),
										);
									failedItemStopped.resolve();
									return { content: writeJsonl(entries) };
								}
								return { content: writeJsonl(entries) };
							},
						};
					},
				},
			),
		);
		await failedItemStopped.promise;
		held.resolve();
		const [output] = await execution;
		assert.ok(!calls.some(([index, text]) => index === 1 && text === 'Fail three.'));
		assert.equal(output[0].json.translatedHtml, '<p>Hold one.</p><p>Hold two.</p>');
		assert.equal(output[2].json.translatedHtml, '<p>Later.</p>');
		assert.match(output[1].json.error, /invalid JSONL/);
		assert.ok(output[1].error instanceof Error);
		for (const [index, item] of output.entries()) {
			assert.equal(item.json.name, items[index].json.name);
			assert.equal(item.binary, items[index].binary);
			assert.deepEqual(item.pairedItem, { item: index });
		}
	},
);

test(
	'a fatal item error stops later work and drains requests already in flight',
	{ timeout: 3000 },
	async () => {
		const started = deferred();
		const stopped = deferred();
		const release = deferred();
		const calls = [];
		let settled = false;
		const execution = node.execute.call(
			context(
				(index) => ({
					html: '<p>Hello.</p>',
					translationService: 'chatModel',
					translateTo: 'de',
					options: { concurrentBatches: 2 },
				}),
				{
					items: Array.from({ length: 8 }, (_, index) => ({ json: { index } })),
					getModel(_type, index) {
						return {
							async invoke(messages, { signal }) {
								calls.push(index);
								if (index === 0) {
									started.resolve();
									signal.addEventListener('abort', () => stopped.resolve(), { once: true });
									await release.promise;
									return { content: messages[1].content };
								}
								if (index > 1) {
									await release.promise;
									return { content: messages[1].content };
								}
								await started.promise;
								return { content: 'invalid JSONL' };
							},
						};
					},
				},
			),
		);
		const outcome = execution.then(
			(value) => {
				settled = true;
				return { value };
			},
			(error) => {
				settled = true;
				return { error };
			},
		);
		await stopped.promise;
		await flush();
		assert.equal(settled, false);
		assert.deepEqual(calls.slice(0, 2), [0, 1]);
		assert.ok(calls.every((index) => index <= 2));
		const callsAtStop = [...calls];
		release.resolve();
		const { error } = await outcome;
		assert.match(error.message, /invalid JSONL/);
		assert.deepEqual(calls, callsAtStop);
	},
);

test(
	'execution cancellation stops queued requests and drains an uncooperative model',
	{ timeout: 3000 },
	async () => {
		const controller = new AbortController();
		const started = deferred();
		const release = deferred();
		let calls = 0;
		let settled = false;
		const execution = node.execute.call(
			context(
				{
					html: '<p>One.</p><p>Two.</p><p>Three.</p>',
					translationService: 'chatModel',
					translateTo: 'de',
					options: { concurrentBatches: 2, batchSize: 8 },
				},
				{
					items: [{ json: { index: 0 } }, { json: { index: 1 } }, { json: { index: 2 } }],
					signal: controller.signal,
					continueOnFail: true,
					getModel() {
						return {
							async invoke(messages) {
								calls++;
								if (calls === 2) started.resolve();
								await release.promise;
								return { content: messages[1].content };
							},
						};
					},
				},
			),
		);
		const outcome = execution.then(
			(value) => {
				settled = true;
				return { value };
			},
			(error) => {
				settled = true;
				return { error };
			},
		);
		await started.promise;
		controller.abort(new Error('Canceled by test'));
		await flush();
		assert.equal(settled, false);
		assert.equal(calls, 2);
		release.resolve();
		const { error } = await outcome;
		assert.match(error.message, /Canceled by test/);
		assert.equal(calls, 2);
	},
);

test(
	'model concurrency one continues same-item and later-item batches while Google fallback is pending',
	{ timeout: 3000 },
	async () => {
		const googleStarted = deferred();
		const googleRelease = deferred();
		const nextModelStarted = deferred();
		const lastModelStarted = deferred();
		const attempts = [];
		let googleActive = false;
		let modelActive = 0;
		let modelPeak = 0;
		const execution = node.execute.call(
			context(
				(index) => ({
					html: index === 0 ? '<p>First.</p><p>Second.</p>' : '<p>Third.</p>',
					translationService: 'chatModel',
					translateTo: 'de',
					fallbackToGoogle: true,
					options: { concurrentBatches: 1, batchSize: 8 },
				}),
				{
					items: [{ json: { index: 0 } }, { json: { index: 1 } }],
					getModel(_type, index) {
						const primary = {
							async invoke(messages) {
								const entries = readJsonl(messages[1].content);
								modelActive++;
								modelPeak = Math.max(modelPeak, modelActive);
								attempts.push(['primary', entries[0].text]);
								if (entries[0].text === 'First.') {
									modelActive--;
									return { content: 'invalid JSONL' };
								}
								await flush();
								assert.equal(googleActive, true);
								if (index === 0) nextModelStarted.resolve();
								else lastModelStarted.resolve();
								modelActive--;
								return { content: writeJsonl(entries) };
							},
						};
						return primary;
					},
					async request({ body }) {
						const texts = new URLSearchParams(body).getAll('q');
						attempts.push(['google', ...texts]);
						googleActive = true;
						googleStarted.resolve();
						await googleRelease.promise;
						googleActive = false;
						return ['Erste.'];
					},
				},
			),
		);
		await Promise.all([googleStarted.promise, nextModelStarted.promise, lastModelStarted.promise]);
		assert.equal(googleActive, true);
		googleRelease.resolve();
		const [output] = await execution;
		assert.equal(modelPeak, 1);
		assert.equal(attempts.filter(([service]) => service === 'google').length, 1);
		assert.equal(output[0].json.translatedHtml, '<p>Erste.</p><p>Second.</p>');
		assert.equal(output[1].json.translatedHtml, '<p>Third.</p>');
	},
);

test(
	'Google recovers empty batch entries with a single-text request',
	{ timeout: 2000 },
	async () => {
		const requests = [];
		const [output] = await node.execute.call(
			context(
				{
					html: '<p>Hello.</p><p>Welcome.</p>',
					translateTo: 'de',
					options: { concurrentBatches: 1 },
				},
				{
					request({ body }) {
						const texts = new URLSearchParams(body).getAll('q');
						requests.push(texts);
						return texts.length === 2 ? ['Hallo.', ''] : ['Willkommen.'];
					},
				},
			),
		);
		assert.deepEqual(requests, [['Hello.', 'Welcome.'], ['Welcome.']]);
		assert.equal(output[0].json.translatedHtml, '<p>Hallo.</p><p>Willkommen.</p>');
	},
);

test('empty input needs no parameters and invalid model limits fail before any service request', async () => {
	assert.deepEqual(await node.execute.call(context({}, { items: [] })), [[]]);
	for (const concurrentBatches of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
		const [output] = await node.execute.call(
			context(
				{
					html: '<p>Hello.</p>',
					translationService: 'chatModel',
					translateTo: 'de',
					options: { concurrentBatches },
				},
				{ continueOnFail: true, items: [{ json: { index: 0 } }, { json: { index: 1 } }] },
			),
		);
		assert.equal(output.length, 2);
		for (const [index, item] of output.entries()) {
			assert.match(item.json.error, /Model Concurrency must be a positive whole number/);
			assert.deepEqual(item.pairedItem, { item: index });
		}
	}
});

test(
	'all Google items share internal concurrency four and forty-entry batches',
	{ timeout: 5000 },
	async () => {
		const waves = Array.from({ length: 6 }, deferred);
		const pending = [];
		const requests = [];
		const starts = [];
		let active = 0;
		let peak = 0;
		const html = (index) =>
			Array.from(
				{ length: 41 },
				(_, paragraph) => `<p>Item ${index} paragraph ${paragraph}.</p>`,
			).join('');
		const items = Array.from({ length: 3 }, (_, index) => ({ json: { index } }));
		const execution = node.execute.call(
			context(
				(index) => ({
					html: html(index),
					translateTo: 'de',
					options: { concurrentBatches: 99, batchSize: -1 },
				}),
				{
					items,
					async request({ body }) {
						const texts = new URLSearchParams(body).getAll('q');
						const gate = deferred();
						pending.push({ texts, gate });
						requests.push(texts);
						starts.push(Date.now());
						active++;
						peak = Math.max(peak, active);
						waves[requests.length - 1].resolve();
						await gate.promise;
						active--;
						return texts.map((text) => text.replace('Item', 'Translated'));
					},
				},
			),
		);
		await waves[3].promise;
		assert.equal(active, 4);
		assert.ok(new Set(pending.map(({ texts }) => texts[0].match(/Item (\d)/)[1])).size > 1);
		await flush();
		assert.equal(requests.length, 4);
		for (const next of [4, 5]) {
			pending.pop().gate.resolve();
			await waves[next].promise;
			assert.equal(active, 4);
		}
		pending.forEach(({ gate }) => gate.resolve());
		const [output] = await execution;
		assert.equal(peak, 4);
		assert.ok(starts.slice(1).every((time, index) => time - starts[index] >= 350));
		assert.equal(active, 0);
		assert.deepEqual(
			requests.map((texts) => texts.length).sort((a, b) => a - b),
			[1, 1, 1, 40, 40, 40],
		);
		assert.ok(
			requests.every(
				(texts) =>
					texts.length <= 40 &&
					texts.reduce((sum, text) => sum + text.length, 0) <= 12000 &&
					texts.every((text) => text.length <= 3000),
			),
		);
		assert.deepEqual(
			output.map(({ json, pairedItem }) => ({ json, pairedItem })),
			items.map(({ json }, index) => ({
				json: { index, translatedHtml: html(index).replaceAll('Item', 'Translated') },
				pairedItem: { item: index },
			})),
		);
	},
);

test(
	'Google retries 429 and 5xx only twice and does not retry other failures',
	{ timeout: 10000 },
	async () => {
		const requests = [];
		const [success] = await node.execute.call(
			context(
				{ html: '<p>Hello.</p>', translateTo: 'de' },
				{
					request(config) {
						requests.push(config);
						if (requests.length <= 2) throw { statusCode: requests.length === 1 ? 429 : 503 };
						return ['Hallo.'];
					},
				},
			),
		);
		assert.equal(requests.length, 3);
		assert.ok(requests.every(({ body }) => body === requests[0].body));
		assert.equal(success[0].json.translatedHtml, '<p>Hallo.</p>');
		for (const [status, expectedAttempts, expectedMessage] of [
			[429, 3, /too many requests/i],
			[400, 1, /bad request/i],
		]) {
			let attempts = 0;
			const [failed] = await node.execute.call(
				context(
					{ html: '<p>Hello.</p>', translateTo: 'de' },
					{
						continueOnFail: true,
						request() {
							attempts++;
							throw { statusCode: status };
						},
					},
				),
			);
			assert.equal(attempts, expectedAttempts);
			assert.match(failed[0].json.error, expectedMessage);
			assert.ok(failed[0].error instanceof NodeApiError);
			assert.equal(failed[0].error.httpCode, String(status));
			assert.deepEqual(failed[0].pairedItem, { item: 0 });
		}
	},
);
