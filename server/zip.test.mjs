import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { createZipRunner } from './zip.mjs';

test('selected files become one zip and the temp file is removed after download', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'bucket-lens-zip-'));
	const files = new Map([
		['photos/a.txt', Buffer.from('alpha')],
		['photos/b.txt', Buffer.from('beta-file')],
	]);
	const runner = createZipRunner(async (_connection, key) => {
		const body = files.get(key);
		if (!body) {
			const error = new Error('missing');
			error.code = 'NoSuchKey';
			throw error;
		}
		return { data: Readable.from([body]) };
	}, dir);
	try {
		const started = runner.start({
			connection: { provider: 's3' },
			name: 'secilen.zip',
			files: [
				{ key: 'photos/a.txt', size: 5 },
				{ key: 'photos/b.txt', size: 9 },
			],
		});
		const ready = await waitReady(runner, started.id);
		assert.equal(ready.status, 'ready');
		assert.equal(ready.name, 'secilen.zip');
		assert.equal(ready.loaded, 14);
		const opened = runner.open(ready.id);
		assert.ok(opened);
		const zip = await readStream(opened.stream);
		assert.deepEqual(readStored(zip), [
			['photos/a.txt', Buffer.from('alpha')],
			['photos/b.txt', Buffer.from('beta-file')],
		]);
		await runner.release(ready.id);
		assert.equal(runner.open(ready.id), null);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('a second archive waits until the first one finishes', async () => {
	let release;
	const runner = createZipRunner(
		() =>
			new Promise((resolve) => {
				release = () => resolve({ data: Readable.from([Buffer.from('x')]) });
			}),
		await mkdtemp(join(tmpdir(), 'bucket-lens-zip-busy-')),
	);
	const started = runner.start({
		connection: {},
		files: [{ key: 'a.txt', size: 1 }],
	});
	assert.throws(
		() => runner.start({ connection: {}, files: [{ key: 'b.txt', size: 1 }] }),
		(error) => error.code === 'ZipBusy',
	);
	await new Promise((resolve) => {
		const timer = setInterval(() => {
			if (typeof release === 'function') {
				clearInterval(timer);
				resolve();
			}
		}, 5);
	});
	release();
	await waitReady(runner, started.id);
	runner.cancel(started.id);
	await runner.release(started.id);
});

function waitReady(runner, id) {
	return new Promise((resolve, reject) => {
		const timer = setInterval(() => {
			const job = runner.get(id);
			if (!job) {
				clearInterval(timer);
				reject(new Error('missing job'));
				return;
			}
			if (job.status === 'ready' || job.status === 'error') {
				clearInterval(timer);
				if (job.status === 'error')
					reject(Object.assign(new Error(job.code), { code: job.code }));
				else resolve(job);
			}
		}, 10);
	});
}

async function readStream(stream) {
	const chunks = [];
	for await (const chunk of stream) chunks.push(chunk);
	return Buffer.concat(chunks);
}

function readStored(zip) {
	const entries = [];
	let offset = 0;
	while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
		const nameLength = zip.readUInt16LE(offset + 26);
		const name = zip.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
		const dataAt = offset + 30 + nameLength;
		const descriptor = zip.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]), dataAt);
		assert.ok(descriptor > dataAt);
		const data = zip.subarray(dataAt, descriptor);
		assert.equal(crc32(data) >>> 0, zip.readUInt32LE(descriptor + 4));
		entries.push([name, data]);
		offset = descriptor + 16;
	}
	return entries;
}
