import { JSDOM } from 'jsdom';
import { blocks, ignored, translationClassName, visibleText } from '../shared/htmlElements';

export interface TranslationOptions {
	signal?: AbortSignal;
	exclude?: (element: Element) => boolean;
	target: string;
	bilingual: boolean;
	translate: (
		texts: string[],
		placeholders: boolean,
		validate?: (source: string, text: string) => void,
	) => Promise<string[]>;
	fitsChunk: (source: string) => boolean;
}

interface Template {
	node: Node;
	opaque: boolean;
}
interface Chunk {
	source: string;
	templates: Map<string, Template>;
	leading: string;
	trailing: string;
	translatable: boolean;
}
interface Unit {
	parent: Element;
	nodes: Node[];
	chunks: Chunk[];
	plain?: DocumentFragment;
}

function encode(fragment: DocumentFragment): Chunk {
	const templates = new Map<string, Template>();
	function visit(node: Node): string {
		if (node.nodeType === 3 || node.nodeType === 4)
			return (node.textContent || '')
				.replace(/&/g, '&amp;')
				.replace(/</g, '&lt;')
				.replace(/>/g, '&gt;');
		const tag = `b${10 + templates.size}`;
		const opaque = node.nodeType !== 1 || ignored(node as Element) || !node.textContent?.trim();
		templates.set(tag, { node, opaque });
		return `<${tag}>${opaque ? '' : Array.from(node.childNodes, visit).join('')}</${tag}>`;
	}
	return {
		source: Array.from(fragment.childNodes, visit).join(''),
		templates,
		translatable: /\p{L}/u.test(Array.from(fragment.childNodes, visibleText).join('')),
		leading: /^\s*/u.exec(fragment.textContent || '')![0],
		trailing: /\s*$/u.exec(fragment.textContent || '')![0],
	};
}

function split(
	fragment: DocumentFragment,
	doc: Document,
	fitsChunk: TranslationOptions['fitsChunk'],
): Chunk[] {
	const whole = encode(fragment);
	if (!whole.translatable || fitsChunk(whole.source)) return [whole];
	const walker = doc.createTreeWalker(fragment, 4, {
		acceptNode(node) {
			for (let parent = node.parentElement; parent; parent = parent.parentElement) {
				if (ignored(parent)) return 2;
			}
			return 1;
		},
	});
	const entries: { node: Node; start: number }[] = [];
	let node: Node | null,
		text = '';
	while ((node = walker.nextNode())) {
		entries.push({ node, start: text.length });
		text += node.textContent;
	}
	function point(offset: number): [Node, number] {
		let index = entries.length - 1;
		while (entries[index].start > offset) index--;
		const entry = entries[index];
		return [entry.node, offset - entry.start];
	}
	function slice(start: number, end: number): Chunk {
		const range = doc.createRange();
		if (start === 0) range.setStart(fragment, 0);
		else range.setStart(...point(start));
		if (end === text.length) range.setEnd(fragment, fragment.childNodes.length);
		else range.setEnd(...point(end));
		return encode(range.cloneContents());
	}

	return splitText(text, slice, (chunk) => !chunk.translatable || fitsChunk(chunk.source));
}

function splitText<T>(
	text: string,
	slice: (start: number, end: number) => T,
	fits: (chunk: T) => boolean,
): T[] {
	const chunks: T[] = [];
	let nextWidth = Math.ceil(text.length / 2);
	for (let start = 0; start < text.length; ) {
		let width = Math.min(nextWidth, text.length - start);
		while (true) {
			let end = start + width;
			if (end < text.length) {
				const window = text.slice(start, end);
				const sentenceEnd = [...window.matchAll(/[.!?。！？](?=\s|$)|\n/g)].at(-1)?.index ?? -1;
				const boundary = sentenceEnd >= width / 2 ? sentenceEnd : window.lastIndexOf(' ');
				if (boundary >= width / 2) end = start + boundary + 1;
				if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
			}
			if (end > start) {
				const chunk = slice(start, end);
				if (fits(chunk)) {
					nextWidth = Math.max(2, width * 2);
					chunks.push(chunk);
					start = end;
					break;
				}
			}
			if (width <= 1)
				throw new Error('Translation input size is too small for this HTML. Increase Input Size.');
			width = Math.floor(width / 2);
		}
	}
	return chunks;
}

function collect(
	root: Element,
	doc: Document,
	fitsChunk: TranslationOptions['fitsChunk'],
	exclude?: TranslationOptions['exclude'],
): Unit[] {
	const units: Unit[] = [];
	function walk(parent: Element) {
		if (ignored(parent) || exclude?.(parent)) return;
		let inline: Node[] = [];
		function flush() {
			if (/\p{L}/u.test(inline.map(visibleText).join(''))) {
				const fragment = doc.createDocumentFragment();
				inline.forEach((node) => fragment.append(node.cloneNode(true)));
				if (doc.contentType === 'application/xhtml+xml') {
					const whole = encode(fragment);
					units.push(
						fitsChunk(whole.source)
							? { parent, nodes: inline, chunks: [whole] }
							: { parent, nodes: inline, chunks: [], plain: fragment },
					);
				} else {
					units.push({ parent, nodes: inline, chunks: split(fragment, doc, fitsChunk) });
				}
			}
			inline = [];
		}
		for (const node of parent.childNodes) {
			if (node.nodeType === 1) {
				const element = node as Element;
				if (exclude?.(element)) {
					flush();
					continue;
				}
				if (ignored(element)) {
					if (
						blocks.has(element.localName) ||
						['pre', 'script', 'style'].includes(element.localName)
					)
						flush();
					else inline.push(node);
					continue;
				}
				if (
					blocks.has(element.localName) ||
					Array.from(element.querySelectorAll('*')).some(
						(child) => blocks.has(child.localName) || exclude?.(child),
					)
				) {
					flush();
					walk(element);
					continue;
				}
			}
			inline.push(node);
		}
		flush();
	}
	walk(root);
	return units;
}

function decode(chunk: Chunk, text: string, doc: Document): DocumentFragment {
	const template = (
		doc.contentType === 'text/html' ? doc : doc.implementation.createHTMLDocument()
	).createElement('template');
	template.innerHTML = text;
	const fragment = doc.createDocumentFragment();
	const seen = new Set<string>();
	function visit(node: Node, parent?: Node): Node {
		if (node.nodeType === 3) return doc.createTextNode(node.textContent || '');
		const tag = (node as Element).localName;
		const original = chunk.templates.get(tag);
		if (!original || seen.has(tag) || (node as Element).attributes.length > 0)
			throw new Error('Translation changed HTML placeholders; try another provider');
		if (
			doc.contentType === 'application/xhtml+xml' &&
			(parent ? original.node.parentNode !== parent : original.node.parentNode?.nodeType !== 11)
		)
			throw new Error('Translation changed XHTML placeholder nesting');
		seen.add(tag);
		if (original.opaque && node.childNodes.length)
			throw new Error('Translation changed a protected HTML placeholder');
		const restored = doc.importNode(original.node, original.opaque);
		if (!original.opaque)
			for (const child of node.childNodes) restored.appendChild(visit(child, original.node));
		return restored;
	}
	for (const node of template.content.childNodes) fragment.append(visit(node));
	if (seen.size !== chunk.templates.size || (chunk.translatable && !fragment.textContent?.trim()))
		throw new Error('Translation lost HTML content or placeholders');
	const leading = /^\s*/u.exec(fragment.textContent || '')![0];
	const trailing = /\s*$/u.exec(fragment.textContent || '')![0];
	if (chunk.leading.length > leading.length)
		fragment.prepend(doc.createTextNode(chunk.leading.slice(leading.length)));
	if (chunk.trailing.length > trailing.length)
		fragment.append(doc.createTextNode(chunk.trailing.slice(trailing.length)));
	return fragment;
}

export async function translateElements(
	doc: Document,
	root: Element,
	options: TranslationOptions,
): Promise<boolean> {
	const units = collect(root, doc, options.fitsChunk, options.exclude);
	const chunks = units.flatMap((unit) => unit.chunks);
	const chunksBySource = new Map(
		chunks.filter(({ translatable }) => translatable).map((chunk) => [chunk.source, chunk]),
	);
	async function translateSources(
		sources: string[],
		placeholders: boolean,
	): Promise<Map<string, string>> {
		const unique = [...new Set(sources)];
		if (!unique.length) return new Map();
		const translated = await options.translate(
			unique,
			placeholders,
			placeholders
				? (source, text) => {
						decode(chunksBySource.get(source)!, text, doc);
					}
				: undefined,
		);
		return new Map(unique.map((source, index) => [source, translated[index]]));
	}
	const translations = await translateSources(
		chunks.filter((chunk) => chunk.translatable).map((chunk) => chunk.source),
		true,
	);
	async function restore(chunk: Chunk): Promise<DocumentFragment> {
		if (!chunk.translatable) return decode(chunk, chunk.source, doc);
		try {
			return decode(chunk, translations.get(chunk.source)!, doc);
		} catch {
			// Some services remove empty tags or alter nesting; translate text in the original layout.
			const template = (
				doc.contentType === 'text/html' ? doc : doc.implementation.createHTMLDocument()
			).createElement('template');
			template.innerHTML = chunk.source;
			const walker = doc.createTreeWalker(template.content, 4);
			const nodes: Node[] = [];
			let node: Node | null;
			while ((node = walker.nextNode()))
				if (/\p{L}/u.test(node.textContent || '')) nodes.push(node);
			const repaired = await translateSources(
				nodes.map((node) => node.textContent!),
				false,
			);
			for (const node of nodes) {
				const original = node.textContent!;
				node.textContent =
					/^\s*/u.exec(original)![0] + repaired.get(original)!.trim() + /\s*$/u.exec(original)![0];
			}
			return decode(chunk, template.innerHTML, doc);
		}
	}
	async function translatePlain(fragment: DocumentFragment) {
		const walker = doc.createTreeWalker(fragment, 12, {
			acceptNode(node) {
				for (let parent = node.parentElement; parent; parent = parent.parentElement) {
					if (ignored(parent)) return 2;
				}
				return /\p{L}/u.test(node.textContent ?? '') ? 1 : 2;
			},
		});
		const entries = [];
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const source = node.textContent!;
			const parts = options.fitsChunk(source)
				? [source]
				: splitText(
						source,
						(start, end) => source.slice(start, end),
						(part) => !/\p{L}/u.test(part) || options.fitsChunk(part),
					);
			entries.push({ node, parts });
		}
		const translations = await translateSources(
			entries.flatMap(({ parts }) => parts.filter((part) => /\p{L}/u.test(part))),
			false,
		);
		for (const { node, parts } of entries) {
			const text = parts
				.map((part) => {
					const translation = translations.get(part);
					return translation === undefined
						? part
						: /^\s*/u.exec(part)![0] + translation.trim() + /\s*$/u.exec(part)![0];
				})
				.join('');
			node.parentNode!.replaceChild(doc.createTextNode(text), node);
		}
		return fragment;
	}

	for (const unit of units) {
		options.signal?.throwIfAborted();
		const translated = unit.plain ? await translatePlain(unit.plain) : doc.createDocumentFragment();
		for (const chunk of unit.chunks) translated.append(await restore(chunk));
		const ids = new Set<string>();
		for (const element of translated.querySelectorAll('*')) {
			const elementIds = new Set<string>();
			for (const name of doc.contentType === 'application/xhtml+xml'
				? ['id', 'xml:id', 'name']
				: ['id']) {
				if (name === 'name' && element.localName !== 'a') continue;
				const id = element.getAttribute(name);
				if (id === null) continue;
				if (ids.has(id)) element.removeAttribute(name);
				else elementIds.add(id);
			}
			for (const id of elementIds) ids.add(id);
		}
		if (options.bilingual) {
			const wrapper = doc.createElement('span');
			wrapper.className = translationClassName;
			wrapper.lang = options.target;
			wrapper.append(translated);
			for (const element of wrapper.querySelectorAll('[id], [name]')) {
				element.removeAttribute('id');
				element.removeAttribute('name');
			}
			const next = unit.nodes[unit.nodes.length - 1].nextSibling;
			unit.parent.insertBefore(doc.createElement('br'), next);
			unit.parent.insertBefore(wrapper, next);
		} else {
			unit.parent.insertBefore(translated, unit.nodes[0]);
			unit.nodes.forEach((node) => unit.parent.removeChild(node));
		}
	}
	return units.length > 0;
}

export async function translateHtml(html: string, options: TranslationOptions): Promise<string> {
	const fullDocument = /<!doctype\b|<html[\s>]|<head[\s>]|<body[\s>]/i.test(html);
	const dom = new JSDOM(html);
	try {
		const doc = dom.window.document;
		const translated = await translateElements(doc, doc.body, options);
		if (!options.bilingual && fullDocument && translated) doc.documentElement.lang = options.target;
		return fullDocument ? dom.serialize() : doc.body.innerHTML;
	} finally {
		dom.window.close();
	}
}
