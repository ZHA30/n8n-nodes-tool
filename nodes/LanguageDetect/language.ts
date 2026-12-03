import MarkdownIt from 'markdown-it';
import { detect } from 'tinyld';
import { htmlText } from './html';

const markdown = new MarkdownIt({ html: true });

export function detectLanguage(input: string, format: 'text' | 'markdown' | 'html'): string {
	const normalized = format === 'markdown' ? markdown.render(input) : input;
	const text = format === 'text' ? normalized : htmlText(normalized);
	return /\p{L}/u.test(text) ? detect(text) || 'und' : 'und';
}
