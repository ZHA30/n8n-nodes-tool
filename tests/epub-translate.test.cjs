const assert = require('node:assert/strict');
const { buffer } = require('node:stream/consumers');
const test = require('node:test');
const { JSDOM } = require('jsdom');
const { fromBufferPromise } = require('yauzl');
const { ZipFile } = require('yazl');
const { EpubTranslate } = require('../dist/nodes/EpubTranslate/EpubTranslate.node');

const mime = 'application/epub+zip';
const xhtml = 'http://www.w3.org/1999/xhtml';
const ops = 'http://www.idpf.org/2007/ops';
const xml = 'http://www.w3.org/XML/1998/namespace';
const font = Buffer.from([0, 1, 2, 255]);
const chapter = (body) =>
	`<html xmlns="${xhtml}" xmlns:epub="${ops}" xml:lang="en"><head><title>Chapter</title></head><body>${body}</body></html>`;

async function fixture(version, { encrypted = false, chapterBody } = {}) {
	const modern = version === 3;
	const zip = new ZipFile();
	const entries = {
		mimetype: mime,
		'META-INF/container.xml':
			'<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
		'OPS/book.opf': `<package xmlns="http://www.idpf.org/2007/opf" version="${version}.0" unique-identifier="book"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book">id</dc:identifier><dc:title>Book</dc:title><dc:language>en</dc:language>${modern ? '<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>' : ''}</metadata><manifest><item id="chapter" href="ch.xhtml" media-type="application/xhtml+xml"/><item id="note" href="note.xhtml" media-type="application/xhtml+xml"/><item id="toc" href="${modern ? 'nav.xhtml" media-type="application/xhtml+xml" properties="nav' : 'book.ncx" media-type="application/x-dtbncx+xml'}"/>${modern ? '<item id="font" href="font.otf" media-type="font/otf"/>' : ''}</manifest><spine${modern ? '' : ' toc="toc"'}><itemref idref="chapter"/><itemref idref="note" linear="no"/></spine></package>`,
		'OPS/ch.xhtml': chapter(
			chapterBody ??
				`<h1 id="start">Chapter</h1><p>Hello <em>world</em><br/>${modern ? '&#160;' : '&nbsp;'}<a href="note.xhtml#note"${modern ? ' epub:type="noteref"' : ''}>1</a></p>`,
		),
		'OPS/note.xhtml': chapter('<p id="note">Note <a href="ch.xhtml#start">Back</a></p>'),
	};
	if (modern) {
		entries['OPS/nav.xhtml'] = chapter(
			'<nav epub:type="toc"><ol><li><a href="ch.xhtml#start">Chapter</a><ol><li><a href="note.xhtml#note">Footnote</a></li></ol></li></ol></nav>',
		);
		entries['OPS/font.otf'] = font;
		entries['META-INF/encryption.xml'] =
			`<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><CipherData><CipherReference URI="OPS/${encrypted ? 'ch.xhtml' : 'font.otf'}"/></CipherData></EncryptedData></encryption>`;
	} else {
		entries['OPS/book.ncx'] =
			'<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="id"/></head><docTitle><text>Book</text></docTitle><navMap><navPoint id="one" playOrder="1"><navLabel><text>Chapter</text></navLabel><content src="ch.xhtml#start"/></navPoint></navMap></ncx>';
	}
	for (const [path, data] of Object.entries(entries)) {
		zip.addBuffer(Buffer.from(data), path, { compress: path !== 'mimetype' });
	}
	zip.end();
	return await buffer(zip.outputStream);
}

async function unzip(input) {
	assert.equal(input.readUInt16LE(8), 0);
	assert.equal(input.readUInt16LE(28), 0);
	assert.equal(input.subarray(30, 38).toString(), 'mimetype');
	const zip = await fromBufferPromise(input, { lazyEntries: true, autoClose: false });
	const files = new Map();
	try {
		for await (const entry of zip.eachEntry()) {
			files.set(entry.fileName, await buffer(await zip.openReadStreamPromise(entry)));
		}
		return files;
	} finally {
		zip.close();
	}
}

function execute(
	inputs,
	{
		continueOnFail = false,
		contextOptions = {},
		calls = [],
		request,
		signal,
		prepareBinaryData,
	} = {},
) {
	const node = new EpubTranslate();
	const items = inputs.map((_, index) => ({
		json: { index },
		binary: { data: { fileName: 'book.EPUB' }, extra: { fileName: 'extra.txt' } },
	}));
	const context = {
		getInputData: () => items,
		getNode: () => ({ name: node.description.name }),
		getNodeParameter: (name, index, fallback) =>
			(typeof contextOptions === 'function' ? contextOptions(index) : contextOptions)[name] ??
			{ translationService: 'chatModel', translateTo: 'fr' }[name] ??
			fallback,
		getExecutionCancelSignal: () => signal,
		continueOnFail: () => continueOnFail,
		helpers: {
			httpRequest: request,
			assertBinaryData: (index, field) => items[index].binary[field],
			getBinaryDataBuffer: async (index) => inputs[index],
			prepareBinaryData:
				prepareBinaryData ?? (async (data, fileName, mimeType) => ({ data, fileName, mimeType })),
		},
		getInputConnectionData: async () => ({
			async invoke([, message]) {
				calls.push(message.content);
				return {
					content: message.content
						.split('\n')
						.map((line) => {
							const [id, source] = JSON.parse(line);
							const translated = source.replace(
								/Chapter|Hello|world|Note|Back|Footnote/g,
								(word) =>
									({
										Chapter: 'Chapitre',
										Hello: 'Bonjour',
										world: 'monde',
										Note: 'Remarque',
										Back: 'Retour',
										Footnote: 'Note de bas de page',
									})[word],
							);
							return JSON.stringify([id, translated]);
						})
						.join('\n'),
				};
			},
		}),
	};
	return node.execute.call(context);
}

test('translates EPUB 2 and 3 through binary workflow interfaces and preserves navigation and resources', async () => {
	const calls = [];
	const [items] = await execute([await fixture(2), await fixture(3)], { calls });
	for (const [index, item] of items.entries()) {
		assert.deepEqual(item.pairedItem, { item: index });
		assert.deepEqual(item.json, { index });
		const output = item.binary.data;
		assert.equal(output.fileName, 'book.fr.epub');
		assert.equal(output.mimeType, mime);
		const files = await unzip(output.data);
		const dom = new JSDOM(files.get('OPS/ch.xhtml').toString(), {
			contentType: 'application/xhtml+xml',
		});
		try {
			const doc = dom.window.document;
			assert.equal(doc.documentElement.getAttributeNS(xml, 'lang'), 'fr');
			assert.equal(doc.querySelector('h1').getAttribute('id'), 'start');
			assert.equal(doc.querySelector('h1').textContent, 'Chapitre');
			assert.equal(doc.querySelector('em').textContent, 'monde');
			assert.equal(doc.querySelector('br').namespaceURI, xhtml);
			assert.equal(doc.querySelector('a').getAttribute('href'), 'note.xhtml#note');
			if (index === 1) assert.equal(doc.querySelector('a').getAttributeNS(ops, 'type'), 'noteref');
		} finally {
			dom.window.close();
		}
		assert.match(files.get('OPS/note.xhtml').toString(), /Remarque.*href="ch.xhtml#start">Retour/);
		assert.match(files.get('OPS/book.opf').toString(), /<dc:language>fr<\/dc:language>/);
		if (index === 0) {
			assert.match(
				files.get('OPS/book.ncx').toString(),
				/<text>Chapitre<\/text>.*src="ch.xhtml#start"/,
			);
		} else {
			assert.match(files.get('OPS/nav.xhtml').toString(), /href="ch.xhtml#start">Chapitre<\/a>/);
			assert.match(
				files.get('OPS/nav.xhtml').toString(),
				/href="note.xhtml#note">Note de bas de page/,
			);
			assert.deepEqual(files.get('OPS/font.otf'), font);
			assert.match(files.get('META-INF/encryption.xml').toString(), /URI="OPS\/font.otf"/);
		}
	}
	const sources = calls.flatMap((call) => call.split('\n').map((row) => JSON.parse(row)[1]));
	assert.equal(sources.filter((source) => source === 'Chapter').length, 7);
});

test('encrypted chapters fail before model requests and leave the input file available', async () => {
	const calls = [];
	const [items] = await execute([await fixture(3, { encrypted: true })], {
		continueOnFail: true,
		calls,
	});
	assert.match(items[0].json.error, /encryption.xml.*OPS\/ch.xhtml/);
	assert.equal(items[0].binary.data.fileName, 'book.EPUB');
	assert.deepEqual(calls, []);
});

test('continues a valid book alongside a failed item and supports a custom output field', async () => {
	const [items] = await execute([Buffer.from('invalid zip'), await fixture(2)], {
		continueOnFail: true,
		contextOptions: { 'options.outputBinaryField': 'book' },
	});
	assert.ok(items[0].error);
	assert.equal(items[0].binary.book, undefined);
	assert.equal(items[1].binary.book.fileName, 'book.fr.epub');
	assert.equal(items[1].binary.data, undefined);
	assert.equal(items[1].binary.extra.fileName, 'extra.txt');
	assert.deepEqual(items[1].pairedItem, { item: 1 });
});

test('retries a transient Google connection error and uses the default output field when blank', async () => {
	let attempts = 0;
	const [items] = await execute([await fixture(2)], {
		contextOptions: { translationService: 'google', 'options.outputBinaryField': ' ' },
		request({ body }) {
			if (++attempts === 1) throw new Error('socket closed', { cause: { code: 'ECONNRESET' } });
			return new URLSearchParams(body)
				.getAll('q')
				.map((source) => source.replace('Chapter', 'Chapitre'));
		},
	});
	assert.ok(attempts > 1);
	assert.equal(items[0].binary.data.fileName, 'book.fr.epub');
});

test('keeps the Google HTTP status and adds the failing chapter path', async () => {
	const [items] = await execute([await fixture(2)], {
		continueOnFail: true,
		contextOptions: { translationService: 'google' },
		request() {
			throw { statusCode: 403 };
		},
	});
	assert.match(items[0].json.error, /^OPS\/ch.xhtml: /);
	assert.equal(items[0].error.httpCode, '403');
});

test('retranslates plain text when Google returns an empty result for XHTML placeholders', async () => {
	let empty = 0;
	const [items] = await execute([await fixture(2)], {
		contextOptions: { translationService: 'google' },
		request({ body }) {
			return new URLSearchParams(body).getAll('q').map((source) => {
				if (source.includes('<b10>')) {
					empty++;
					return '';
				}
				return source.replace('world', 'monde');
			});
		},
	});
	assert.ok(empty > 1);
	const files = await unzip(items[0].binary.data.data);
	assert.match(files.get('OPS/ch.xhtml').toString(), /<em>monde<\/em>/);
});

test('translates oversized XHTML links without splitting anchors and handles CDATA and region tags', async () => {
	const longLink = 'Hello '.repeat(100).trim();
	const input = await fixture(2, {
		chapterBody: `<h1 id="start">Chapter</h1><p><a href="note.xhtml#note" id="ref">${longLink}</a></p><p xml:lang="en-US"><![CDATA[Hello world]]></p><p xml:lang="en" translate="no">Hello</p><p xml:lang="ja">日本語</p>`,
	});
	const [items] = await execute([input], { contextOptions: { options: { batchSize: 25 } } });
	const files = await unzip(items[0].binary.data.data);
	const output = files.get('OPS/ch.xhtml').toString();
	const dom = new JSDOM(output, { contentType: 'application/xhtml+xml' });
	try {
		const doc = dom.window.document;
		assert.equal(doc.querySelectorAll('a').length, 1);
		assert.equal(doc.querySelector('#ref').textContent, 'Bonjour '.repeat(100).trim());
		assert.match(output, /<p xml:lang="fr">Bonjour monde<\/p>/);
		assert.match(output, /<p xml:lang="en" translate="no">Hello<\/p>/);
		assert.match(output, /<p xml:lang="ja">日本語<\/p>/);
	} finally {
		dom.window.close();
	}
});

test('rejects a provider translation containing an invalid XML character', async () => {
	const [items] = await execute([await fixture(2)], {
		continueOnFail: true,
		contextOptions: { translationService: 'google' },
		request({ body }) {
			return new URLSearchParams(body).getAll('q').map((source) => source + '\u0001');
		},
	});
	assert.match(items[0].json.error, /^OPS\/ch.xhtml: .*forbidden in XML/);
	assert.equal(items[0].binary.data.fileName, 'book.EPUB');
});

test('isolates output field expression errors and resolves options only inside the item boundary', async () => {
	const input = await fixture(2);
	const [items] = await execute([input, input], {
		continueOnFail: true,
		contextOptions(index) {
			return {
				get ['options.outputBinaryField']() {
					if (index === 0) throw new Error('Missing output expression value');
					return 'book';
				},
				get options() {
					if (index === 0) throw new Error('Missing output expression value');
					return {};
				},
			};
		},
	});
	assert.match(items[0].json.error, /Missing output expression value/);
	assert.equal(items[1].binary.book.fileName, 'book.fr.epub');
});

test('cancellation during binary preparation prevents a successful item', async () => {
	const controller = new AbortController();
	await assert.rejects(
		execute([await fixture(2)], {
			signal: controller.signal,
			continueOnFail: true,
			async prepareBinaryData(data, fileName, mimeType) {
				controller.abort(new Error('Cancelled during write'));
				return { data, fileName, mimeType };
			},
		}),
		/Cancelled during write/,
	);
});
