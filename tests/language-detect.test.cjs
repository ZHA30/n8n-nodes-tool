const { test } = require('node:test');
const assert = require('node:assert/strict');
const { detectLanguage } = require('../dist/nodes/LanguageDetect/language');

test('language comes from visible content and empty input is undetermined', () => {
	assert.equal(
		detectLanguage(
			'<html lang="fr"><head><title>Bonjour</title></head><body><script>bonjour</script><p>This is an English article about the history of modern science and the development of new technology.</p></body></html>',
			'html',
		),
		'en',
	);
	assert.equal(detectLanguage('<style>body {color:red}</style><p>123</p>', 'html'), 'und');
	assert.equal(
		detectLanguage('这是一篇中文文章，介绍科学技术的发展以及它对日常生活的影响。', 'text'),
		'zh',
	);
});

test('node execution evaluates each item and preserves binary data and pairing', async () => {
	const { LanguageDetect } = require('../dist/nodes/LanguageDetect/LanguageDetect.node');
	const node = new LanguageDetect();
	const items = [
		{ json: { source: 'a' }, binary: { file: { data: 'test' } } },
		{ json: { source: 'b' } },
	];
	const context = {
		getInputData: () => items,
		getNode: () => ({
			name: 'Language Detect',
			type: 'languageDetect',
			typeVersion: 1,
			position: [0, 0],
			parameters: {},
		}),
		getNodeParameter: (name, index) =>
			({
				operation: 'text',
				options: {},
				content:
					index === 0
						? 'This is a long English article about the history of science and modern technology.'
						: '这是一篇中文文章，介绍科学技术的发展以及它对日常生活的影响。',
			})[name],
		continueOnFail: () => false,
	};
	const [output] = await node.execute.call(context);
	assert.deepEqual(
		output.map((item) => item.json.language),
		['en', 'zh'],
	);
	assert.equal(output[0].json.source, 'a');
	assert.equal(output[0].binary, items[0].binary);
	assert.deepEqual(output[1].pairedItem, { item: 1 });
});

test('HTML mode supports custom output fields and isolates invalid items', async () => {
	const { LanguageDetect } = require('../dist/nodes/LanguageDetect/LanguageDetect.node');
	const node = new LanguageDetect();
	const items = [
		{ json: { marker: 'invalid' } },
		{ json: { marker: 'valid', detectedLanguage: 'old' } },
		{ json: { marker: 'empty' } },
	];
	const context = {
		getInputData: () => items,
		getNode: () => ({
			name: 'Language Detect',
			type: 'n8n-nodes-tool.languageDetect',
			typeVersion: 1,
			position: [0, 0],
			parameters: {},
		}),
		getNodeParameter: (name, index) =>
			({
				operation: 'html',
				content: [
					'<p>Text</p>',
					'<html lang="fr"><p>This English article covers modern technology and science.</p></html>',
					'<p>123</p>',
				][index],
				options: { outputField: ['__proto__', ' detectedLanguage ', ''][index] },
			})[name],
		continueOnFail: () => true,
	};

	const [output] = await node.execute.call(context);
	assert.match(output[0].error.message, /Output Field/);
	assert.equal(output[0].json.marker, 'invalid');
	assert.deepEqual(output[0].pairedItem, { item: 0 });
	assert.deepEqual(output[1].json, { marker: 'valid', detectedLanguage: 'en' });
	assert.deepEqual(output[2].json, { marker: 'empty', language: 'und' });
});

test('Markdown detection uses rendered prose and ignores code and link destinations', () => {
	const source = [
		'# 这是一篇中文文章',
		'[介绍科学技术的发展以及它对日常生活的影响。](https://example.test/english-article)',
		'```',
		'This English article discusses scientific research and modern technology.'.repeat(20),
		'```',
	].join('\n');
	assert.equal(detectLanguage(source, 'markdown'), 'zh');
	assert.equal(detectLanguage('`const name = "hello"`', 'markdown'), 'und');
});
