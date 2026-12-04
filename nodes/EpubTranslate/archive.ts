import { addAbortSignal, PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { fromBufferPromise } from 'yauzl';
import type { Entry, ZipFile as InputZip } from 'yauzl';
import { ZipFile as OutputZip } from 'yazl';

export const epubMimeType = 'application/epub+zip';
const maxInputSize = 100 * 1024 * 1024;
const maxExpandedSize = 512 * 1024 * 1024;
const maxXmlSize = 8 * 1024 * 1024;

export async function openEpub(input: Buffer, signal: AbortSignal) {
	signal.throwIfAborted();
	if (input.length > maxInputSize) throw new Error('EPUB exceeds the 100 MiB input limit.');
	const zip = await fromBufferPromise(input, {
		autoClose: false,
		lazyEntries: true,
		strictFileNames: true,
	});
	try {
		const entries = new Map<string, Entry>();
		let size = 0;
		if (zip.entryCount > 20000) throw new Error('EPUB contains more than 20,000 ZIP entries.');
		for await (const entry of zip.eachEntry()) {
			signal.throwIfAborted();
			const path = entry.fileName;
			if (entry.generalPurposeBitFlag & 1)
				throw new Error('EPUB has an encrypted ZIP entry: ' + path);
			if (path.endsWith('/')) continue;
			if (entries.has(path)) throw new Error('Duplicate EPUB ZIP entry: ' + path);
			size += entry.uncompressedSize;
			if (size > maxExpandedSize) throw new Error('EPUB exceeds the 512 MiB expanded size limit.');
			entries.set(path, entry);
		}
		return new EpubArchive(zip, entries, size, signal);
	} catch (error) {
		zip.close();
		// eslint-disable-next-line @n8n/community-nodes/require-node-api-error -- The node wraps format errors with item context.
		throw error;
	}
}

class EpubArchive {
	constructor(
		private readonly zip: InputZip,
		private readonly entries: Map<string, Entry>,
		private readonly size: number,
		private readonly signal: AbortSignal,
	) {}

	has(path: string) {
		return this.entries.has(path);
	}

	private async stream(entry: Entry) {
		this.signal.throwIfAborted();
		return addAbortSignal(this.signal, await this.zip.openReadStreamPromise(entry));
	}

	async readXml(path: string): Promise<Buffer> {
		const entry = this.entries.get(path);
		if (!entry) throw new Error('Missing EPUB entry: ' + path);
		if (entry.uncompressedSize > maxXmlSize)
			throw new Error('EPUB XML entry exceeds the 8 MiB limit: ' + path);
		return await buffer(await this.stream(entry));
	}

	async write(changes: Map<string, Buffer>): Promise<Buffer> {
		this.signal.throwIfAborted();
		let size = this.size;
		for (const [path, value] of changes)
			size += value.length - this.entries.get(path)!.uncompressedSize;
		if (size > maxExpandedSize)
			throw new Error('Translated EPUB exceeds the 512 MiB expanded size limit.');
		const output = new OutputZip();
		const stream = addAbortSignal(this.signal, output.outputStream.pipe(new PassThrough()));
		output.on('error', (error: Error) => stream.destroy(error));
		const result = buffer(stream);
		try {
			output.addBuffer(Buffer.from(epubMimeType), 'mimetype', {
				compress: false,
				forceDosTimestamp: true,
			});
			for (const [path, entry] of this.entries) {
				if (path === 'mimetype') continue;
				const value = changes.get(path);
				if (value) output.addBuffer(value, path);
				else {
					output.addReadStreamLazy(path, { size: entry.uncompressedSize }, (callback) => {
						void this.stream(entry).then(
							(source) => {
								source.once('error', (error) => stream.destroy(error));
								if (stream.destroyed) {
									source.destroy();
									return;
								}
								stream.once('close', closeSource);
								source.once('close', () => stream.removeListener('close', closeSource));
								function closeSource() {
									source.destroy();
								}
								callback(null, source);
							},
							(error: Error) => stream.destroy(error),
						);
					});
				}
			}
			output.end();
			return await result;
		} catch (error) {
			stream.destroy();
			await result.catch(() => {});
			// eslint-disable-next-line @n8n/community-nodes/require-node-api-error -- The node wraps format errors with item context.
			throw error;
		}
	}

	close() {
		this.zip.close();
	}
}
