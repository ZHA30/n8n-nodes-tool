import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import { openEpub, epubMimeType } from './archive';
import { elements, parseXml, resolveReference, serializeXml, xhtml, xml } from './xml';
import { translateElements } from '../HtmlTranslate/html';
import type { TranslationOptions } from '../HtmlTranslate/html';
import { ignored } from '../shared/htmlElements';

const opf = 'http://www.idpf.org/2007/opf';
const container = 'urn:oasis:names:tc:opendocument:xmlns:container';
const dc = 'http://purl.org/dc/elements/1.1/';
const ncx = 'http://www.daisy.org/z3986/2005/ncx/';
const xenc = 'http://www.w3.org/2001/04/xmlenc#';
const fontAlgorithms = new Set([
	'http://www.idpf.org/2008/embedding',
	'http://ns.adobe.com/pdf/enc#RC',
]);
const fontTypes = /^(font\/|application\/(font-|x-font-|vnd\.ms-opentype))/;
type Archive = Awaited<ReturnType<typeof openEpub>>;
type Heading = { source: string; translation: string };
const chapterType = 'application/xhtml+xml';

function required(value: string | null | undefined, description: string): string {
	if (!value) throw new Error('Missing ' + description);
	return value;
}

async function withDocument<T>(
	archive: Archive,
	path: string,
	use: (document: Document, serialize: () => Buffer) => T | Promise<T>,
	contentType?: string,
): Promise<T> {
	try {
		const dom = parseXml(await archive.readXml(path), contentType, contentType === chapterType);
		try {
			return await use(dom.window.document, () => serializeXml(dom.serialize()));
		} finally {
			dom.window.close();
		}
	} catch (error) {
		if (error instanceof NodeApiError || error instanceof NodeOperationError) {
			error.message = path + ': ' + error.message;
			// eslint-disable-next-line @n8n/community-nodes/require-node-api-error -- Preserve the existing n8n error and HTTP status.
			throw error;
		}
		// eslint-disable-next-line @n8n/community-nodes/require-node-api-error -- The node wraps format errors with item context.
		throw new Error(path + ': ' + (error instanceof Error ? error.message : String(error)), {
			cause: error,
		});
	}
}

async function readPackage(archive: Archive, path: string) {
	return await withDocument(archive, path, (doc) => {
		const root = doc.documentElement;
		const version = root.getAttribute('version') ?? '';
		if (root.namespaceURI !== opf || root.localName !== 'package' || !/^[23]\./.test(version))
			throw new Error('Expected an EPUB 2 or EPUB 3 package document.');
		if (
			elements(doc, opf, 'meta').some(
				(meta) =>
					meta.getAttribute('property') === 'rendition:layout' &&
					meta.textContent?.trim() === 'pre-paginated',
			) ||
			elements(doc, opf, 'itemref').some((item) =>
				(item.getAttribute('properties') ?? '')
					.split(/\s+/)
					.some((property) => /^(?:rendition:)?layout-pre-paginated$/.test(property)),
			)
		)
			throw new Error('Fixed-layout EPUB is unsupported.');
		const byId = new Map<string, { path: string; type: string; properties: string[] }>();
		const byPath = new Map<string, string>();
		for (const item of elements(doc, opf, 'item')) {
			const id = required(item.getAttribute('id'), 'manifest ID');
			const href = required(item.getAttribute('href'), 'manifest href');
			const type = required(item.getAttribute('media-type'), 'manifest media type');
			const properties = (item.getAttribute('properties') ?? '').trim().split(/\s+/);
			if (item.hasAttribute('media-overlay') || type === 'application/smil+xml')
				throw new Error('EPUB media overlays are unsupported.');
			if (byId.has(id)) throw new Error('Duplicate manifest ID: ' + id);
			const reference = resolveReference(path, href);
			if (!reference) continue;
			if (!archive.has(reference.path))
				throw new Error('Missing manifest resource: ' + reference.path);
			byId.set(id, { path: reference.path, type, properties });
			byPath.set(reference.path, type);
		}
		const packageLanguage = required(
			elements(doc, dc, 'language')[0]?.textContent?.trim(),
			'dc:language',
		);
		const spine = elements(doc, opf, 'spine')[0];
		if (!spine) throw new Error('Missing EPUB spine.');
		const chapters = new Set<string>();
		for (const item of elements(spine, opf, 'itemref')) {
			const id = required(item.getAttribute('idref'), 'spine ID reference');
			const resource = byId.get(id);
			if (resource?.type !== chapterType) throw new Error('Unsupported spine resource: ' + id);
			chapters.add(resource.path);
		}
		if (!chapters.size) throw new Error('The EPUB spine has no chapters.');
		const navs = [...byId.values()].filter((item) => item.properties.includes('nav'));
		if (version.startsWith('3.') && (navs.length !== 1 || navs[0].type !== chapterType))
			throw new Error('Expected one EPUB 3 XHTML navigation document.');
		const toc = spine.getAttribute('toc');
		const ncxPath = toc ? byId.get(toc) : undefined;
		if ((toc || version.startsWith('2.')) && ncxPath?.type !== 'application/x-dtbncx+xml')
			throw new Error('Missing EPUB NCX navigation document.');
		return { chapters, byPath, packageLanguage, nav: navs[0]?.path, ncxPath: ncxPath?.path };
	});
}

async function checkEncryption(archive: Archive, resources: Map<string, string>) {
	const path = 'META-INF/encryption.xml';
	if (!archive.has(path)) return;
	await withDocument(archive, path, (doc) => {
		const encrypted = elements(doc, xenc, 'EncryptedData');
		if (!encrypted.length) throw new Error('Unsupported encryption declaration.');
		for (const entry of encrypted) {
			const algorithm = elements(entry, xenc, 'EncryptionMethod')[0]?.getAttribute('Algorithm');
			const uri = elements(entry, xenc, 'CipherReference')[0]?.getAttribute('URI');
			const reference = uri && resolveReference('', uri);
			if (
				!algorithm ||
				!fontAlgorithms.has(algorithm) ||
				!reference ||
				!fontTypes.test(resources.get(reference.path) ?? '')
			)
				throw new Error('Unsupported encrypted EPUB resource: ' + (uri ?? '(missing URI)'));
		}
	});
}

const headingSelector = 'h1, h2, h3, h4, h5, h6';
const anchorSelector = '[id], [xml\\:id], a[name]';
const text = (element: Element) => (element.textContent ?? '').replace(/\s+/gu, ' ').trim();

function headingTargets(body: Element) {
	const targets = new Map<string, Element>();
	let firstHeading: Element | undefined;
	for (const heading of body.querySelectorAll(headingSelector)) {
		firstHeading ??= heading;
		const owner = heading.closest(anchorSelector);
		for (const element of [
			heading,
			...(owner ? [owner] : []),
			...heading.querySelectorAll(anchorSelector),
		]) {
			for (const id of [
				element.getAttribute('id'),
				element.getAttributeNS(xml, 'id'),
				element.localName === 'a' ? element.getAttribute('name') : null,
			]) {
				if (id && !targets.has(id)) targets.set(id, heading);
			}
		}
	}
	if (firstHeading) targets.set('', firstHeading);
	return targets;
}

function headingTranslation(
	headings: Map<string, Map<string, Heading>>,
	path: string,
	href: string,
	label: Element,
) {
	const reference = resolveReference(path, href);
	if (!reference) return;
	const heading = headings.get(reference.path)?.get(reference.fragment);
	return heading && text(label) === heading.source ? heading.translation : undefined;
}

function chapterBody(doc: Document): Element {
	const body = elements(doc, xhtml, 'body')[0];
	if (!body) throw new Error('Missing XHTML body.');
	return body;
}

function language(element: Element) {
	return element.getAttributeNS(xml, 'lang') ?? element.getAttribute('lang');
}

function sameLanguage(left: string, right: string) {
	if (left.toLowerCase() === right.toLowerCase()) return true;
	try {
		const first = new Intl.Locale(left);
		const second = new Intl.Locale(right);
		return (
			first.language === second.language &&
			(!(first.script || second.script) || first.maximize().script === second.maximize().script)
		);
	} catch {
		return false;
	}
}

function isForeign(element: Element, source: string) {
	const explicit = language(element);
	return Boolean(explicit && !sameLanguage(explicit, source));
}

function protectedText(element: Element, source: string) {
	for (let parent: Element | null = element; parent; parent = parent.parentElement) {
		if (ignored(parent) || isForeign(parent, source)) return true;
	}
	return false;
}

function setChapterLanguage(doc: Document, source: string, target: string) {
	// Decide against the original inherited language before updating any ancestor.
	const elements = Array.from(doc.getElementsByTagName('*')).filter((element) => {
		const explicit = language(element);
		return element.namespaceURI === xhtml && explicit && !protectedText(element, source);
	});
	for (const element of elements) {
		if (element.hasAttribute('lang')) element.setAttribute('lang', target);
		if (element.hasAttributeNS(xml, 'lang')) element.setAttributeNS(xml, 'xml:lang', target);
	}
	doc.documentElement.setAttributeNS(xml, 'xml:lang', target);
}

export async function translateEpub(
	input: Buffer,
	options: TranslationOptions & { signal: AbortSignal },
) {
	const archive = await openEpub(input, options.signal);
	try {
		if ((await archive.readXml('mimetype')).toString() !== epubMimeType)
			throw new Error('Invalid EPUB mimetype.');
		if (archive.has('META-INF/signatures.xml')) throw new Error('Signed EPUBs are unsupported.');
		const packagePath = await withDocument(archive, 'META-INF/container.xml', (doc) => {
			const roots = elements(doc, container, 'rootfile');
			if (roots.length !== 1) throw new Error('Expected exactly one EPUB rootfile.');
			return required(roots[0].getAttribute('full-path'), 'EPUB rootfile path');
		});
		const { chapters, byPath, packageLanguage, nav, ncxPath } = await readPackage(
			archive,
			packagePath,
		);
		await checkEncryption(archive, byPath);
		if (nav) chapters.add(nav);
		if (ncxPath)
			await withDocument(archive, ncxPath, (doc) => {
				if (doc.documentElement.namespaceURI !== ncx || doc.documentElement.localName !== 'ncx')
					throw new Error('Expected an NCX document.');
				for (const entry of elements(doc, ncx, 'content')) {
					const src = entry.getAttribute('src');
					const reference = src && resolveReference(ncxPath, src);
					if (reference && byPath.get(reference.path) === chapterType) chapters.add(reference.path);
				}
			});
		// Adding discovered XHTML targets to the Set extends its iteration in reading order.
		for (const path of chapters) {
			await withDocument(
				archive,
				path,
				(doc) => {
					for (const anchor of elements(chapterBody(doc), xhtml, 'a')) {
						const href = anchor.getAttribute('href');
						const reference = href && resolveReference(path, href);
						if (reference && byPath.get(reference.path) === chapterType)
							chapters.add(reference.path);
					}
				},
				chapterType,
			);
		}

		const changes = new Map<string, Buffer>();
		const headings = new Map<string, Map<string, Heading>>();
		const chapterOptions = { ...options, bilingual: false };
		for (const path of chapters) {
			const result = await withDocument(
				archive,
				path,
				async (doc, serialize) => {
					const body = chapterBody(doc);
					const source = language(doc.documentElement) || packageLanguage;
					const originals = new Map(
						Array.from(headingTargets(body), ([id, heading]) => [id, text(heading)]),
					);
					await translateElements(doc, body, {
						...chapterOptions,
						exclude: (element) =>
							(path === nav && element.localName === 'nav') || isForeign(element, source),
					});
					const translations = new Map<string, Heading>();
					for (const [id, heading] of headingTargets(body)) {
						const source = originals.get(id);
						if (source) translations.set(id, { source, translation: text(heading) });
					}
					headings.set(path, translations);
					const title = elements(doc, xhtml, 'title')[0];
					if (title)
						await translateElements(doc, title, {
							...chapterOptions,
							exclude: (element) => isForeign(element, source),
						});
					setChapterLanguage(doc, source, options.target);
					return serialize();
				},
				chapterType,
			);
			changes.set(path, result);
		}
		if (nav) {
			const dom = parseXml(changes.get(nav)!, chapterType);
			try {
				const doc = dom.window.document;
				for (const section of elements(doc, xhtml, 'nav')) {
					const reuse = new Set<Element>();
					for (const anchor of elements(section, xhtml, 'a')) {
						const href = anchor.getAttribute('href');
						const value = href && headingTranslation(headings, nav, href, anchor);
						if (value && anchor.childElementCount === 0 && !protectedText(anchor, options.target)) {
							anchor.textContent = value;
							reuse.add(anchor);
						}
					}
					await translateElements(doc, section, {
						...chapterOptions,
						exclude: (element) => reuse.has(element) || isForeign(element, options.target),
					});
				}
				changes.set(nav, serializeXml(dom.serialize()));
			} catch (error) {
				if (error instanceof NodeApiError || error instanceof NodeOperationError) {
					error.message = nav + ': ' + error.message;
					// eslint-disable-next-line @n8n/community-nodes/require-node-api-error -- Preserve the existing n8n error and HTTP status.
					throw error;
				}
				// eslint-disable-next-line @n8n/community-nodes/require-node-api-error -- The node wraps format errors with item context.
				throw new Error(nav + ': ' + (error instanceof Error ? error.message : String(error)), {
					cause: error,
				});
			} finally {
				dom.window.close();
			}
		}
		if (ncxPath)
			changes.set(
				ncxPath,
				await withDocument(archive, ncxPath, async (doc, serialize) => {
					for (const label of elements(doc, ncx, 'navLabel')) {
						const content = Array.from(label.parentElement?.children ?? []).find(
							(element) => element.namespaceURI === ncx && element.localName === 'content',
						);
						const href = content?.getAttribute('src');
						const value = href && headingTranslation(headings, ncxPath, href, label);
						const labelText = elements(label, ncx, 'text')[0];
						if (!labelText) continue;
						if (value) labelText.textContent = value;
						else await translateElements(doc, labelText, chapterOptions);
					}
					doc.documentElement.setAttributeNS(xml, 'xml:lang', options.target);
					return serialize();
				}),
			);
		changes.set(
			packagePath,
			await withDocument(archive, packagePath, (doc, serialize) => {
				const languages = elements(doc, dc, 'language');
				if (!languages.length) throw new Error('Missing dc:language.');
				languages[0].textContent = options.target;
				for (const language of languages.slice(1)) {
					if (language.textContent?.trim() === options.target) language.remove();
				}
				const modified = elements(doc, opf, 'meta').find(
					(meta) => meta.getAttribute('property') === 'dcterms:modified',
				);
				if (modified) modified.textContent = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
				return serialize();
			}),
		);
		return await archive.write(changes);
	} finally {
		archive.close();
	}
}
