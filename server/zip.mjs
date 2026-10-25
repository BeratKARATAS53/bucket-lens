import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { RequestError } from './request-error.mjs';
import { isObjectKey, openDownload } from './s3.mjs';

export const ZIP_FILE_LIMIT = 100;
export const ZIP_BYTE_LIMIT = 8 * 1024 * 1024 * 1024;

export function createZipWriter(output) {
	const entries = [];
	let offset = 0;

	return {
		async add(name, source, onBytes) {
			const encoded = Buffer.from(name, 'utf8');
			if (!encoded.length || encoded.length > 60_000) {
				throw new RequestError(400, 'InvalidKey', 'Invalid path');
			}
			const localAt = offset;
			const header = localHeader(encoded);
			await write(output, header);
			await write(output, encoded);
			offset += header.length + encoded.length;
			const counted = countBytes(onBytes);
			let size = 0;
			let crc = 0;
			try {
				for await (const chunk of source) {
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					crc = crc32(buf, crc) >>> 0;
					size += buf.length;
					if (size > ZIP_BYTE_LIMIT) {
						throw new RequestError(413, 'FileTooLarge', 'The archive is too large');
					}
					counted(buf.length);
					await write(output, buf);
				}
			} finally {
				if (source.readableEnded === false) source.destroy?.();
			}
			const descriptor = Buffer.alloc(16);
			descriptor.writeUInt32LE(0x08074b50, 0);
			descriptor.writeUInt32LE(crc, 4);
			descriptor.writeUInt32LE(size, 8);
			descriptor.writeUInt32LE(size, 12);
			await write(output, descriptor);
			offset += size + descriptor.length;
			entries.push({ name: encoded, crc, size, offset: localAt });
		},
		async finish() {
			const centralAt = offset;
			for (const entry of entries) {
				const central = centralHeader(entry);
				await write(output, central);
				await write(output, entry.name);
				offset += central.length + entry.name.length;
			}
			const end = Buffer.alloc(22);
			end.writeUInt32LE(0x06054b50, 0);
			end.writeUInt16LE(entries.length, 8);
			end.writeUInt16LE(entries.length, 10);
			end.writeUInt32LE(offset - centralAt, 12);
			end.writeUInt32LE(centralAt, 16);
			await write(output, end);
		},
	};
}

export function createZipRunner(
	download = openDownload,
	directory = join(tmpdir(), 'bucket-lens-zip'),
) {
	const jobs = new Map();

	return {
		start({ connection, files, name }) {
			prune(jobs);
			if (busy(jobs))
				throw new RequestError(409, 'ZipBusy', 'Another archive is being built');
			const planned = plan(files);
			const controller = new AbortController();
			const job = {
				id: randomUUID(),
				status: 'packing',
				loaded: 0,
				total: planned.total,
				name: archiveName(name),
				code: null,
				bytes: 0,
				path: null,
				connection,
				files: planned.files,
				controller,
				updated: Date.now(),
			};
			jobs.set(job.id, job);
			void run(job, download, directory);
			return publicJob(job);
		},
		get(id) {
			prune(jobs);
			const job = jobs.get(id);
			return job ? publicJob(job) : null;
		},
		open(id) {
			const job = jobs.get(id);
			if (!job || job.status !== 'ready' || !job.path) return null;
			return { name: job.name, bytes: job.bytes, stream: createReadStream(job.path) };
		},
		async release(id) {
			const job = jobs.get(id);
			if (!job) return;
			job.status = job.status === 'error' ? 'error' : 'ready';
			const path = job.path;
			job.path = null;
			if (path) await rm(path, { force: true });
		},
		cancel(id) {
			const job = jobs.get(id);
			if (!job) return null;
			job.controller.abort();
			const path = job.path;
			job.path = null;
			if (path) void rm(path, { force: true });
			if (job.status === 'packing' || job.status === 'ready') {
				job.status = 'error';
				job.code = 'Canceled';
				job.updated = Date.now();
			}
			return publicJob(job);
		},
	};
}

async function run(job, download, directory) {
	await mkdir(directory, { recursive: true });
	const path = join(directory, `${job.id}.zip`);
	const output = createWriteStream(path);
	const zip = createZipWriter(output);
	try {
		for (const file of job.files) {
			if (job.controller.signal.aborted) throw canceled();
			const response = await download(job.connection, file.key, job.controller.signal);
			const source = response?.data;
			if (!source || typeof source[Symbol.asyncIterator] !== 'function') {
				throw new RequestError(502, 'ZipFailed', 'The file could not be read');
			}
			await zip.add(file.key, source, (bytes) => {
				if (job.status !== 'packing') return;
				job.loaded += bytes;
				if (job.loaded > job.total) job.total = job.loaded;
				job.updated = Date.now();
			});
		}
		await zip.finish();
		output.end();
		await once(output, 'finish');
		if (job.controller.signal.aborted) throw canceled();
		const info = await stat(path);
		job.path = path;
		job.bytes = info.size;
		job.status = 'ready';
		job.code = null;
	} catch (error) {
		output.destroy();
		await rm(path, { force: true });
		if (job.status !== 'error') {
			job.status = 'error';
			job.code = job.controller.signal.aborted ? 'Canceled' : error?.code || 'ZipFailed';
		}
	} finally {
		job.updated = Date.now();
	}
}

function plan(files) {
	if (!Array.isArray(files) || files.length === 0) {
		throw new RequestError(400, 'MissingKey', 'key is required');
	}
	if (files.length > ZIP_FILE_LIMIT) {
		throw new RequestError(413, 'TooMany', 'Too many files to archive');
	}
	const seen = new Set();
	let total = 0;
	const planned = [];
	for (const file of files) {
		const key = typeof file?.key === 'string' ? file.key.replace(/^\/+/, '') : '';
		if (!isObjectKey(key) || seen.has(key)) {
			throw new RequestError(400, key ? 'InvalidKey' : 'MissingKey', 'Invalid path');
		}
		const size = Number(file.size);
		const known = Number.isFinite(size) && size >= 0 ? size : 0;
		total += known;
		if (total > ZIP_BYTE_LIMIT) {
			throw new RequestError(413, 'FileTooLarge', 'The archive is too large');
		}
		seen.add(key);
		planned.push({ key, size: known });
	}
	return { files: planned, total };
}

function archiveName(value) {
	const raw = typeof value === 'string' ? value : '';
	const base = raw
		.split(/[/\\]/)
		.pop()
		.replace(/[\u0000-\u001f<>:"|?*]/g, '')
		.trim();
	const name = base || 'bucket-lens.zip';
	return name.toLowerCase().endsWith('.zip') ? name : `${name}.zip`;
}

function localHeader(name) {
	const header = Buffer.alloc(30);
	header.writeUInt32LE(0x04034b50, 0);
	header.writeUInt16LE(20, 4);
	header.writeUInt16LE(0x0808, 6);
	header.writeUInt16LE(0, 8);
	header.writeUInt16LE(name.length, 26);
	return header;
}

function centralHeader(entry) {
	const header = Buffer.alloc(46);
	header.writeUInt32LE(0x02014b50, 0);
	header.writeUInt16LE(20, 4);
	header.writeUInt16LE(20, 6);
	header.writeUInt16LE(0x0808, 8);
	header.writeUInt16LE(0, 10);
	header.writeUInt32LE(entry.crc, 16);
	header.writeUInt32LE(entry.size, 20);
	header.writeUInt32LE(entry.size, 24);
	header.writeUInt16LE(entry.name.length, 28);
	header.writeUInt32LE(entry.offset, 42);
	return header;
}

function countBytes(onBytes) {
	return (bytes) => onBytes?.(bytes);
}

function write(output, chunk) {
	if (output.write(chunk)) return Promise.resolve();
	return once(output, 'drain').then(() => undefined);
}

function canceled() {
	const error = new Error('canceled');
	error.name = 'CanceledError';
	error.code = 'ERR_CANCELED';
	return error;
}

function busy(jobs) {
	for (const job of jobs.values()) {
		if (job.status === 'packing') return true;
	}
	return false;
}

function prune(jobs) {
	const cutoff = Date.now() - 10 * 60 * 1000;
	for (const [id, job] of jobs) {
		if (job.status !== 'packing' && job.updated < cutoff) {
			if (job.path) void rm(job.path, { force: true });
			jobs.delete(id);
		}
	}
}

function publicJob(job) {
	return {
		id: job.id,
		status: job.status,
		loaded: job.loaded,
		total: job.total,
		name: job.name,
		code: job.code,
		bytes: job.bytes,
	};
}
