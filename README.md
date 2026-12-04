# n8n-nodes-tool

A community node package for detecting language, translating text, HTML, and EPUB, extracting articles, and serving RSS feeds in n8n.

## Features

The package includes seven nodes for language detection, text, HTML, and EPUB translation, article extraction, and RSS webhooks.

- **Language Detect** detects the primary language of plain text, Markdown, or HTML locally and adds a `language` field to each input item by default.
- **Google Translate Free** translates plain text without an API key and returns the detected source language when available.
- **HTML Translate** preserves HTML formatting and links while translating with Google Translate Free or a connected chat model, with optional bilingual output, translation instructions, concurrent batches, and fallbacks.
- **EPUB Translate** translates reflowable EPUB 2 and EPUB 3 chapters and navigation with Google Translate Free or a connected chat model, reading and replacing binary `data` with a single-language EPUB by default.
- **Readability** extracts the main article and its metadata from HTML and can resolve relative links and images using the original page URL.
- **RSS Webhook** starts a workflow when a reader requests the configured feed URL.
- **Respond to RSS Webhook** returns input items as an RSS 2.0 feed, including an empty feed when no articles are supplied.

## References

- [n8n community nodes](https://docs.n8n.io/integrations/community-nodes/)
- [tinyld](https://github.com/komodojp/tinyld)
- [Mozilla Readability](https://github.com/mozilla/readability)
- [RSS 2.0 specification](https://www.rssboard.org/rss-specification)
- [Lucide](https://lucide.dev/)
