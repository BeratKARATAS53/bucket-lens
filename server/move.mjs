import { randomUUID } from 'node:crypto';
import { renameFtp } from './ftp.mjs';
import { RequestError } from './request-error.mjs';
import { copyS3Object, deleteObject, headObject, isObjectKey, listObjects } from './s3.mjs';

export const MOVE_ITEM_LIMIT = 100;
export const MOVE_FILE_LIMIT = 500;
export const MOVE_OBJECT_BYTES = 5 * 1024 * 1024 * 1024;

export async function prepareMoves(connection, moves, options = {}) {
	const list = options.listObjects ?? listObjects;
	const flat = [];
	for (const move of moves) {
		const from = clean(move?.from);
		const to = clean(move?.to);
		if (!folderOrFileKey(from) || !folderOrFileKey(to)) {
			throw new RequestError(400, 'InvalidKey', 'Invalid path');
		}
		if (from.endsWith('/')) {
			if (!to.endsWith('/')) throw new RequestError(400, 'InvalidKey', 'Invalid path');
			if (to === from) throw new RequestError(400, 'SamePath', 'Already in this folder');
			if (to.startsWith(from)) {
				throw new RequestError(400, 'IntoItself', 'A folder cannot move into itself');
			}
			const keys = await listFiles(connection, from, list, options.signal);
			for (const key of keys) flat.push({ from: key, to: `${to}${key.slice(from.length)}` });
			continue;
		}
		if (to.endsWith('/')) throw new RequestError(400, 'InvalidKey', 'Invalid path');
		flat.push({ from, to });
	}

	const active = flat.filter((item) => item.from !== item.to);
	if (!active.length) {
		throw new RequestError(
			400,
			flat.length ? 'SamePath' : 'EmptyFolder',
			flat.length ? 'Already in this folder' : 'Folder has no files',
		);
	}
	if (active.length > MOVE_FILE_LIMIT) {
		throw new RequestError(413, 'TooMany', 'Too many files to move at once');
	}

	const destinations = new Set();
	const sources = new Set(active.map((item) => item.from));
	for (const item of active) {
		if (!isObjectKey(item.from) || !isObjectKey(item.to)) {
			throw new RequestError(400, 'InvalidKey', 'Invalid path');
		}
		if (destinations.has(item.to)) {
			throw new RequestError(409, 'DuplicateDestination', 'Two files would share one path');
		}
		if (sources.has(item.to)) {
			throw new RequestError(409, 'DestinationBusy', 'Destination is also being moved');
		}
		destinations.add(item.to);
	}

	if (!options.overwrite) {
		const head = options.io?.headObject ?? headObject;
		for (const item of active) {
			if (options.signal?.aborted) throw canceled();
			try {
				await head(connection, item.to);
				throw new RequestError(
					409,
					'DestinationExists',
					'Destination already has this file',
				);
			} catch (error) {
				if (error instanceof RequestError && error.code === 'DestinationExists')
					throw error;
				if (!isMissing(error) && !isAccessDenied(error)) throw error;
			}
		}
	}

	return active;
}

export async function moveWithin(connection, sourceKey, destinationKey, options = {}) {
	const io = {
		headObject,
		copyS3Object,
		deleteObject,
		renameFtp: (fromConnection, from, to, renameOptions) =>
			renameFtp(fromConnection, from, to, undefined, renameOptions),
		...options.io,
	};
	if (sourceKey === destinationKey) return { key: destinationKey };
	if (options.signal?.aborted) throw canceled();

	let meta;
	try {
		meta = await io.headObject(connection, sourceKey);
	} catch (error) {
		if (isMissing(error)) throw new RequestError(404, 'NoSuchKey', 'File was not found');
		throw mapDenied(error, 'SourceDenied');
	}
	const size = meta?.size;
	if (connection?.provider !== 'ftp' && size != null && size > MOVE_OBJECT_BYTES) {
		throw new RequestError(413, 'FileTooLarge', 'File is larger than 5 GB');
	}

	if (connection?.provider === 'ftp') {
		await io.renameFtp(connection, sourceKey, destinationKey, {
			overwrite: options.overwrite === true,
			signal: options.signal,
		});
		return { key: destinationKey };
	}

	try {
		await io.copyS3Object(connection, connection, sourceKey, destinationKey, options.signal);
	} catch (error) {
		throw mapDenied(error, 'DestinationDenied');
	}
	try {
		await io.deleteObject(connection, sourceKey, options.signal);
	} catch {
		throw new RequestError(
			409,
			'MoveIncomplete',
			'The copy exists and the original is still there',
		);
	}
	return { key: destinationKey };
}

export async function moveBatch({ connection, moves, overwrite = false, signal, onProgress, io }) {
	const planned = await prepareMoves(connection, moves, { overwrite, signal, io });
	onProgress?.(0, planned.length, planned[0]?.to ?? '');
	let done = 0;
	for (const item of planned) {
		if (signal?.aborted) throw canceled();
		await moveWithin(connection, item.from, item.to, { overwrite, signal, io });
		done += 1;
		onProgress?.(done, planned.length, item.to);
	}
	return { key: planned.at(-1)?.to ?? '', total: planned.length };
}

export function createMoveRunner(runMove) {
	const jobs = new Map();

	return {
		start({ connection, moves, overwrite = false }) {
			prune(jobs);
			if (busy(jobs)) throw new RequestError(409, 'MoveBusy', 'Another move is running');
			const controller = new AbortController();
			const job = {
				id: randomUUID(),
				status: 'checking',
				loaded: 0,
				total: 0,
				key: '',
				code: null,
				controller,
				updated: Date.now(),
			};
			jobs.set(job.id, job);
			void runJob(job, () =>
				runMove({
					connection,
					moves,
					overwrite,
					signal: controller.signal,
					onProgress(loaded, total, key) {
						if (
							controller.signal.aborted ||
							job.status === 'error' ||
							job.status === 'done'
						) {
							return;
						}
						job.status = 'moving';
						job.loaded = loaded;
						job.total = total;
						job.key = key ?? job.key;
						job.updated = Date.now();
					},
				}),
			);
			return publicJob(job);
		},
		get(id) {
			prune(jobs);
			const job = jobs.get(id);
			return job ? publicJob(job) : null;
		},
		cancel(id) {
			const job = jobs.get(id);
			if (!job) return null;
			job.controller.abort();
			if (job.status === 'checking' || job.status === 'moving') {
				job.status = 'error';
				job.code = 'Canceled';
				job.updated = Date.now();
			}
			return publicJob(job);
		},
	};
}

async function listFiles(connection, prefix, list, signal) {
	const keys = [];
	let token = null;
	do {
		if (signal?.aborted) throw canceled();
		const page = await list(connection, prefix, token, false, 1000, signal);
		for (const entry of page.entries) {
			if (
				entry.kind === 'file' &&
				typeof entry.key === 'string' &&
				entry.key.startsWith(prefix)
			) {
				keys.push(entry.key);
			}
		}
		token = page.nextToken;
	} while (token);
	return keys;
}

async function runJob(job, work) {
	try {
		const result = await work();
		if (job.controller.signal.aborted) {
			job.status = 'error';
			job.code = 'Canceled';
			return;
		}
		job.status = 'done';
		job.loaded = result.total;
		job.total = result.total;
		job.key = result.key;
		job.code = null;
	} catch (error) {
		job.status = 'error';
		job.code = job.controller.signal.aborted ? 'Canceled' : error?.code || 'ServerError';
	} finally {
		job.updated = Date.now();
	}
}

function clean(value) {
	return typeof value === 'string' ? value.trim().replace(/^\/+/, '') : '';
}

function folderOrFileKey(value) {
	if (!value) return false;
	if (value.endsWith('/')) return isObjectKey(value.slice(0, -1));
	return isObjectKey(value);
}

function isMissing(error) {
	return error?.status === 404 || error?.code === 'NoSuchKey';
}

function isAccessDenied(error) {
	return (
		error?.status === 401 ||
		error?.status === 403 ||
		error?.code === 'AccessDenied' ||
		error?.code === 'AllAccessDisabled'
	);
}

function mapDenied(error, code) {
	if (!isAccessDenied(error)) return error;
	const message =
		code === 'SourceDenied' ? 'Source cannot be read' : 'Destination cannot be written';
	return new RequestError(403, code, message);
}

function canceled() {
	const error = new Error('canceled');
	error.name = 'CanceledError';
	error.code = 'ERR_CANCELED';
	return error;
}

function busy(jobs) {
	for (const job of jobs.values()) {
		if (job.status === 'checking' || job.status === 'moving') return true;
	}
	return false;
}

function prune(jobs) {
	const cutoff = Date.now() - 10 * 60 * 1000;
	for (const [id, job] of jobs) {
		if ((job.status === 'done' || job.status === 'error') && job.updated < cutoff)
			jobs.delete(id);
	}
}

function publicJob(job) {
	return {
		id: job.id,
		status: job.status,
		loaded: job.loaded,
		total: job.total,
		key: job.key,
		code: job.code,
	};
}
