import { decodeHTMLStrict } from 'entities';
import { JSDOM } from 'jsdom';

export const xhtml = 'http://www.w3.org/1999/xhtml';
export const xml = 'http://www.w3.org/XML/1998/namespace';

export function parseXml(input: Buffer, contentType = 'application/xml', legacyEntities = false) {
	let encoding = 'utf-8';
	if (input[0] === 0xff && input[1] === 0xfe) encoding = 'utf-16le';
	else if (input[0] === 0xfe && input[1] === 0xff) encoding = 'utf-16be';
	else if (input[0] === 0 && input[1] === 60) encoding = 'utf-16be';
	else if (input[0] === 60 && input[1] === 0) encoding = 'utf-16le';
	else {
		const declaration = /^<\?xml\s+[^?]*?\bencoding\s*=\s*(['"])([^'"]+)\1/i.exec(
			input.subarray(0, 256).toString('ascii'),
		);
		if (declaration) encoding = declaration[2];
	}
	let source = new TextDecoder(encoding, { fatal: true }).decode(input);
	// EPUB XHTML can reference the external XHTML DTD. Only resolve known entities locally.
	if (legacyEntities) {
		source = source.replace(
			/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^>"'[]|"[^"]*"|'[^']*'|\[[\s\S]*?\])*?>|&[A-Za-z][A-Za-z0-9]*;/g,
			(token) => {
				if (!token.startsWith('&') || /^&(amp|apos|quot|lt|gt);$/.test(token)) return token;
				const decoded = decodeHTMLStrict(token);
				return decoded === token
					? token
					: Array.from(decoded, (character) => `&#${character.codePointAt(0)};`).join('');
			},
		);
	}
	return new JSDOM(source, { contentType });
}

export function elements(root: Document | Element, namespace: string, name: string) {
	return Array.from(root.getElementsByTagNameNS(namespace, name));
}

export function resolveReference(base: string, reference: string) {
	const origin = 'https://epub.invalid';
	const url = new URL(reference, origin + '/' + base.split('/').map(encodeURIComponent).join('/'));
	if (url.origin !== origin || /^[a-z][a-z\d+.-]*:|^\s*\/\//i.test(reference.trim())) return;
	const path = url.pathname
		.slice(1)
		.split('/')
		.map((segment) => {
			const decoded = decodeURIComponent(segment);
			if (/[/\\\0]/.test(decoded)) throw new Error('Invalid EPUB reference: ' + reference);
			return decoded;
		})
		.join('/');
	return { path, fragment: decodeURIComponent(url.hash.slice(1)) };
}

export function serializeXml(source: string) {
	// eslint-disable-next-line no-control-regex -- XML 1.0 allows tab, line feed, and carriage return.
	if (/[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(source))
		throw new Error('Translated content contains characters forbidden in XML 1.0.');
	return Buffer.from(source);
}
