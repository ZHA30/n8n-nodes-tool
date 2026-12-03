const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readability } = require('../dist/nodes/Readability/Readability.node');

test('extracts article text and resolves relative links while preserving item links', async () => {
	const prose = 'The observatory tracks nearby stars and publishes its findings for researchers. ';
	const html = `<title>Observatory Report</title><nav>Site navigation</nav><article>
	<p>${prose.repeat(10)}<a href="../images/chart">View the chart</a>.</p></article>`;
	const context = {
		getInputData: () => [{ json: {} }, { json: {} }],
		getNode: () => ({ name: 'Readability', type: 'n8n-nodes-tool.readability' }),
		getNodeParameter: (name, index) =>
			name === 'html'
				? [html, '<html><body></body></html>'][index]
				: { pageUrl: 'https://example.test/reports/story' },
		continueOnFail: () => true,
	};
	const [[article, empty]] = await new Readability().execute.call(context);
	assert.equal(article.json.title, 'Observatory Report');
	assert.match(article.json.textContent, /nearby stars/);
	assert.doesNotMatch(article.json.textContent, /Site navigation/);
	assert.match(article.json.content, /href="https:\/\/example\.test\/images\/chart"/);
	assert.deepEqual(article.pairedItem, { item: 0 });
	assert.match(empty.error.message, /No article text/);
	assert.deepEqual(empty.pairedItem, { item: 1 });
});
