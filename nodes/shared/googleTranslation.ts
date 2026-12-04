import type { IHttpRequestOptions } from 'n8n-workflow';

const googleLanguageAliases = new Map([
	['zh-Hans', 'zh-CN'],
	['zh-Hant', 'zh-TW'],
]);

export function googleTranslationRequest(
	texts: string[],
	source: string,
	target: string,
): IHttpRequestOptions {
	return {
		method: 'POST',
		url: 'https://translate.googleapis.com/translate_a/t',
		qs: {
			client: 'dict-chrome-ex',
			sl: googleLanguageAliases.get(source) ?? source,
			tl: googleLanguageAliases.get(target) ?? target,
		},
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: texts.map((text) => `q=${encodeURIComponent(text)}`).join('&'),
		json: true,
		timeout: 25_000,
		disableFollowRedirect: true,
	};
}

export function readGoogleTranslation(result: unknown) {
	const text: unknown = Array.isArray(result) ? result[0] : result;
	const source: unknown = Array.isArray(result) ? result[1] : undefined;
	return { text, source };
}

export function googleTranslationStatus(error: unknown): number | undefined {
	const failure = error as
		| {
				statusCode?: number;
				response?: { status?: number; statusCode?: number };
		  }
		| null
		| undefined;
	return failure?.statusCode ?? failure?.response?.statusCode ?? failure?.response?.status;
}
