import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startServer } from './index.mjs';
import {
	MOVE_OBJECT_BYTES,
	createMoveRunner,
	moveBatch,
	moveWithin,
	prepareMoves,
} from './move.mjs';

const s3 = { provider: 's3', bucket: 'photos' };

test('a file is copied in the bucket and the original is removed', async () => {
	const calls = [];
	const io = {
		async headObject(_connection, key) {
			if (key === 'a/c.txt') missing();
			return { size: 12 };
		},
		async copyS3Object(_destination, _source, from, to) {
			calls.push(['copy', from, to]);
		},
		async deleteObject(_connection, key) {
			calls.push(['delete', key]);
		},
	};

	const moved = await moveBatch({
		connection: s3,
		moves: [{ from: 'a/b.txt', to: 'a/c.txt' }],
		io,
	});

	assert.equal(moved.total, 1);
	assert.deepEqual(calls, [
		['copy', 'a/b.txt', 'a/c.txt'],
		['delete', 'a/b.txt'],
	]);
});

test('an existing destination stops the move before anything is copied', async () => {
	const calls = [];
	await assert.rejects(
		() =>
			prepareMoves(s3, [{ from: 'a.txt', to: 'b.txt' }], {
				io: {
					async headObject() {
						calls.push('head');
						return { size: 1 };
					},
				},
			}),
		(error) => error.code === 'DestinationExists',
	);
	assert.deepEqual(calls, ['head']);
});

test('replacing an existing file still removes the source', async () => {
	const calls = [];
	await moveWithin(s3, 'a.txt', 'b.txt', {
		overwrite: true,
		io: {
			async headObject() {
				return { size: 4 };
			},
			async copyS3Object() {
				calls.push('copy');
			},
			async deleteObject() {
				calls.push('delete');
			},
		},
	});
	assert.deepEqual(calls, ['copy', 'delete']);
});

test('a file larger than 5 GB is refused', async () => {
	await assert.rejects(
		() =>
			moveWithin(s3, 'a.txt', 'b.txt', {
				io: {
					async headObject() {
						return { size: MOVE_OBJECT_BYTES + 1 };
					},
					async copyS3Object() {
						throw new Error('should not copy');
					},
				},
			}),
		(error) => error.code === 'FileTooLarge',
	);
});

test('a failed delete leaves a specific error after the copy', async () => {
	await assert.rejects(
		() =>
			moveWithin(s3, 'a.txt', 'b.txt', {
				io: {
					async headObject() {
						return { size: 1 };
					},
					async copyS3Object() {},
					async deleteObject() {
						throw new Error('denied');
					},
				},
			}),
		(error) => error.code === 'MoveIncomplete',
	);
});

test('ftp rename is used instead of a download', async () => {
	const calls = [];
	await moveWithin({ provider: 'ftp', bucket: '/' }, 'a.txt', 'docs/b.txt', {
		io: {
			async headObject() {
				return { size: 3 };
			},
			async copyS3Object() {
				throw new Error('should not copy');
			},
			async renameFtp(_connection, from, to) {
				calls.push([from, to]);
			},
		},
	});
	assert.deepEqual(calls, [['a.txt', 'docs/b.txt']]);
});

test('a folder move keeps the nested paths', async () => {
	const planned = await prepareMoves(s3, [{ from: 'photos/', to: 'archive/photos/' }], {
		listObjects: async () => ({
			entries: [
				{ kind: 'file', key: 'photos/a.txt' },
				{ kind: 'folder', key: 'photos/old/' },
				{ kind: 'file', key: 'photos/old/b.txt' },
			],
			nextToken: null,
		}),
		io: {
			async headObject() {
				missing();
			},
		},
	});
	assert.deepEqual(planned, [
		{ from: 'photos/a.txt', to: 'archive/photos/a.txt' },
		{ from: 'photos/old/b.txt', to: 'archive/photos/old/b.txt' },
	]);
});

test('a folder cannot move into itself and an empty folder is refused', async () => {
	await assert.rejects(
		() => prepareMoves(s3, [{ from: 'photos/', to: 'photos/old/' }]),
		(error) => error.code === 'IntoItself',
	);
	await assert.rejects(
		() =>
			prepareMoves(s3, [{ from: 'photos/', to: 'archive/photos/' }], {
				listObjects: async () => ({ entries: [], nextToken: null }),
			}),
		(error) => error.code === 'EmptyFolder',
	);
	await assert.rejects(
		() => prepareMoves(s3, [{ from: 'a.txt', to: 'a.txt' }]),
		(error) => error.code === 'SamePath',
	);
});

test('two files cannot land on one path or on each other', async () => {
	const list = async () => ({ entries: [], nextToken: null });
	await assert.rejects(
		() =>
			prepareMoves(
				s3,
				[
					{ from: 'a.txt', to: 'c.txt' },
					{ from: 'b.txt', to: 'c.txt' },
				],
				{
					io: {
						async headObject() {
							missing();
						},
					},
					listObjects: list,
				},
			),
		(error) => error.code === 'DuplicateDestination',
	);
	await assert.rejects(
		() =>
			prepareMoves(
				s3,
				[
					{ from: 'a.txt', to: 'b.txt' },
					{ from: 'b.txt', to: 'c.txt' },
				],
				{
					io: {
						async headObject() {
							missing();
						},
					},
				},
			),
		(error) => error.code === 'DestinationBusy',
	);
});

test('a move job can be read back and only one runs at a time', async () => {
	let release;
	const runner = createMoveRunner(
		() =>
			new Promise((resolve) => {
				release = resolve;
			}),
	);
	const started = runner.start({
		connection: s3,
		moves: [{ from: 'a.txt', to: 'b.txt' }],
		overwrite: false,
	});
	assert.equal(started.status, 'checking');
	assert.throws(
		() =>
			runner.start({
				connection: s3,
				moves: [{ from: 'c.txt', to: 'd.txt' }],
				overwrite: false,
			}),
		(error) => error.code === 'MoveBusy',
	);
	release({ key: 'b.txt', total: 1 });
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	assert.equal(runner.get(started.id).status, 'done');
	assert.equal(runner.get(started.id).loaded, 1);
});

test('canceling a move marks the job canceled', async () => {
	const runner = createMoveRunner(
		({ signal }) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener('abort', () => {
					const error = new Error('canceled');
					error.code = 'ERR_CANCELED';
					reject(error);
				});
			}),
	);
	const started = runner.start({
		connection: s3,
		moves: [{ from: 'a.txt', to: 'b.txt' }],
		overwrite: false,
	});
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	const canceled = runner.cancel(started.id);
	assert.equal(canceled.code, 'Canceled');
	await new Promise((resolve) => {
		setImmediate(resolve);
	});
	assert.equal(runner.get(started.id).status, 'error');
	assert.equal(runner.get(started.id).code, 'Canceled');
});

test('move requires a saved connection', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'bucket-lens-move-'));
	const server = await startServer({ port: 0, dataDir: dir });
	try {
		const port = server.address().port;
		const response = await fetch(`http://127.0.0.1:${port}/api/objects/move`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ moves: [{ from: 'a.txt', to: 'b.txt' }] }),
		});
		assert.equal(response.status, 404);
		assert.equal((await response.json()).code, 'NotConfigured');
		const missing = await fetch(`http://127.0.0.1:${port}/api/objects/move?id=none`);
		assert.equal(missing.status, 404);
		const empty = await fetch(`http://127.0.0.1:${port}/api/objects/move`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ moves: [] }),
		});
		assert.equal(empty.status, 400);
		assert.equal((await empty.json()).code, 'MissingKey');
	} finally {
		await close(server);
		await rm(dir, { recursive: true, force: true });
	}
});

function missing() {
	const error = new Error('missing');
	error.status = 404;
	error.code = 'NoSuchKey';
	throw error;
}

function close(server) {
	return new Promise((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
	});
}
