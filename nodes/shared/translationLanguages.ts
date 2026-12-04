const languageCodes =
	'af am ar az be bg bn bs ca ceb co cs cy da de el en eo es et eu fa fi fil fr fy ga gd gl gu ha haw he hi hmn hr ht hu hy id ig is it ja jv ka kk km kn ko ku ky la lb lo lt lv mg mi mk ml mn mr ms mt my ne nl no ny or pa pl ps pt ro ru rw sd si sk sl sm sn so sq sr st su sv sw ta te tg th tk tr tt uk ur ug uz vi xh yi yo zh-CN zh-TW zu'.split(
		' ',
	);
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });

export const translationLanguages = languageCodes
	.map((code) => ({ name: languageNames.of(code) ?? code, value: code }))
	.sort((left, right) => left.name.localeCompare(right.name, 'en'));

export const isLanguageCode = (value: unknown): value is string =>
	typeof value === 'string' && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value);
