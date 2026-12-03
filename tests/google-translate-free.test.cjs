const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
	GoogleTranslateFree,
} = require('../dist/nodes/GoogleTranslateFree/GoogleTranslateFree.node');

const node = new GoogleTranslateFree();
const requestContext = (httpRequest, continueOnFail = false) => ({
	getInputData: () => [{ json: {} }, { json: {} }],
	getNode: () => ({ name: 'Google Translate Free', type: 'n8n-nodes-tool.googleTranslateFree' }),
	getNodeParameter: (name, index) =>
		name === 'text'
			? ['Hello & welcome. How are you?', 'Good morning.'][index]
			: ['zh-CN', 'de'][index],
	helpers: { httpRequest },
	continueOnFail: () => continueOnFail,
});

test('posts URL-encoded text per item and reads both Google result formats', async () => {
	const requests = [];
	const context = requestContext(async (request) => {
		requests.push(request);
		return request.qs.tl === 'zh-CN' ? [['你好。你好吗？', 'en']] : ['Guten Morgen.'];
	});
	const [output] = await node.execute.call(context);
	assert.deepEqual(
		requests.map(({ qs, body }) => ({ qs, text: new URLSearchParams(body).get('q') })),
		[
			{
				qs: { client: 'dict-chrome-ex', sl: 'auto', tl: 'zh-CN' },
				text: 'Hello & welcome. How are you?',
			},
			{ qs: { client: 'dict-chrome-ex', sl: 'auto', tl: 'de' }, text: 'Good morning.' },
		],
	);
	assert.equal(requests[0].method, 'POST');
	assert.equal(requests[0].url, 'https://translate.googleapis.com/translate_a/t');
	assert.deepEqual(output, [
		{
			json: { translatedText: '你好。你好吗？', detectedSourceLanguage: 'en' },
			pairedItem: { item: 0 },
		},
		{ json: { translatedText: 'Guten Morgen.' }, pairedItem: { item: 1 } },
	]);
});

test('marks a rate-limited item and rejects a malformed response', async () => {
	const context = requestContext(async ({ qs }) => {
		if (qs.tl === 'zh-CN') throw { response: { status: 429 } };
		return { unexpected: true };
	}, true);
	const [output] = await node.execute.call(context);
	assert.equal(output[0].error.httpCode, '429');
	assert.match(output[1].json.error, /unexpected response/);
	assert.deepEqual(
		output.map(({ pairedItem }) => pairedItem),
		[{ item: 0 }, { item: 1 }],
	);
});
