import { JSDOM } from 'jsdom';

import { visibleText } from '../shared/htmlElements';

export function htmlText(html: string): string {
	const dom = new JSDOM(html);
	try {
		return visibleText(dom.window.document.body);
	} finally {
		dom.window.close();
	}
}
