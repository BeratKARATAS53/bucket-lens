import { Injectable, effect, inject, signal } from '@angular/core';
import { classifyS3Error } from '../helpers/errors';
import { S3ErrorKind } from '../models/bucket';
import { BucketService, ZipJob } from './bucket.service';
import { desktopBridge } from './desktop';

export const LARGE_DOWNLOAD = 50 * 1024 * 1024;
const FETCH_BAR = 72;

export interface DownloadToast {
	name: string;
	loaded: number;
	total: number;
	stage: 'pack' | 'fetch' | 'save';
	saveLoaded: number;
	saveTotal: number;
	phase: 'active' | 'done' | 'error';
	error: S3ErrorKind | null;
	batch: boolean;
	archive: boolean;
	index: number;
	confirming: boolean;
}

export interface DownloadItem {
	key: string;
	filename: string;
	size: number | null;
}

@Injectable({ providedIn: 'root' })
export class DownloadNotice {
	readonly toast = signal<DownloadToast | null>(null);
	private readonly pinned = signal(0);

	private readonly bucket = inject(BucketService);
	private hideTimer = 0;
	private controller = new AbortController();
	private zipId: string | null = null;

	constructor() {
		effect(() => {
			const locked = this.toast()?.phase === 'active' || this.pinned() > 0;
			if (typeof window === 'undefined') return;

			desktopBridge()?.setDownloadLock(locked);
		});
	}

	pin(): void {
		this.pinned.update((count) => count + 1);
	}

	unpin(): void {
		this.pinned.update((count) => Math.max(0, count - 1));
	}

	busy(): boolean {
		return this.toast()?.phase === 'active';
	}

	askCancel(): void {
		const current = this.toast();
		if (!current || current.phase !== 'active') return;
		if (!current.confirming) {
			this.toast.set({ ...current, confirming: true });
			return;
		}

		this.stop();
	}

	async saveAll(items: DownloadItem[], name = 'bucket-lens.zip'): Promise<void> {
		if (items.length === 0) return;
		if (items.length === 1) {
			await this.save(items[0].key, items[0].filename, items[0].size);
			return;
		}

		const total = items.reduce((sum, item) => sum + (item.size ?? 0), 0);
		const signal = this.startRun();
		window.clearTimeout(this.hideTimer);
		this.toast.set({
			name,
			loaded: 0,
			total,
			stage: 'pack',
			saveLoaded: 0,
			saveTotal: 0,
			phase: 'active',
			error: null,
			batch: false,
			archive: true,
			index: 1,
			confirming: false,
		});
		try {
			const started = await this.bucket.startZip(
				items.map((item) => ({ key: item.key, size: item.size })),
				name,
				signal,
			);
			if (signal.aborted) return;
			this.zipId = started.id;
			const packed = await this.watchZip(started.id, signal);
			this.toast.update((current) =>
				current
					? {
							...current,
							name: packed.name || name,
							stage: 'fetch',
							loaded: 0,
							total: packed.bytes,
						}
					: current,
			);
			await this.bucket.downloadZip(
				packed.id,
				packed.name || name,
				(loaded, reported) => {
					this.toast.update((current) => {
						if (!current || current.phase !== 'active' || current.stage === 'save') {
							return current;
						}
						const zipTotal = reported > 0 ? reported : current.total;
						const received = zipTotal > 0 && loaded >= zipTotal;
						return {
							...current,
							stage: received ? 'save' : 'fetch',
							loaded,
							total: zipTotal,
							saveTotal: received ? current.saveTotal || zipTotal : current.saveTotal,
						};
					});
				},
				(written, saveTotal) => this.saving(written, saveTotal),
				signal,
			);
			if (signal.aborted) return;
			this.finish();
		} catch (error) {
			if (this.quiet(signal, error)) return;
			this.fail(zipFailure(error));
			throw error;
		}
	}

	private async watchZip(id: string, signal: AbortSignal): Promise<ZipJob> {
		for (;;) {
			if (signal.aborted) throw abortError();
			const job = await this.bucket.zipStatus(id);
			if (job.status === 'error') {
				if (job.code === 'Canceled' || signal.aborted) throw abortError();
				const error = new Error(job.code || 'ZipFailed');
				(error as { code?: string }).code = job.code ?? undefined;
				throw error;
			}
			this.toast.update((current) =>
				current && current.phase === 'active' && current.stage === 'pack'
					? {
							...current,
							loaded: job.loaded,
							total: job.total || current.total,
						}
					: current,
			);
			if (job.status === 'ready') return job;
			await wait(400, signal);
		}
	}

	async save(key: string, filename: string, size: number | null): Promise<void> {
		const signal = this.startRun();
		let tracked = (size ?? 0) > LARGE_DOWNLOAD;
		let total = size ?? 0;
		if (tracked) this.begin(filename, total);
		try {
			await this.bucket.download(
				key,
				filename,
				(loaded, reported) => {
					if (signal.aborted) return;
					if (reported > 0) total = reported;
					if (!tracked && total > LARGE_DOWNLOAD) {
						tracked = true;
						this.begin(filename, total);
					}
					if (tracked) this.progress(loaded, total);
				},
				(written, saveTotal) => {
					if (signal.aborted) return;
					if (!tracked && saveTotal > LARGE_DOWNLOAD) {
						tracked = true;
						this.begin(filename, saveTotal);
					}
					if (tracked) this.saving(written, saveTotal);
				},
				signal,
			);
			if (signal.aborted) return;
			if (tracked) this.finish();
		} catch (error) {
			if (this.quiet(signal, error)) return;
			if (tracked) this.fail(classifyS3Error(error).kind);
			throw error;
		}
	}

	private startRun(): AbortSignal {
		this.controller.abort();
		this.controller = new AbortController();
		this.zipId = null;
		return this.controller.signal;
	}

	private stop(): void {
		const zipId = this.zipId;
		this.zipId = null;
		this.controller.abort();
		if (zipId) void this.bucket.cancelZip(zipId).catch(() => undefined);
		desktopBridge()?.cancelSave?.();
		window.clearTimeout(this.hideTimer);
		this.toast.set(null);
	}

	private quiet(signal: AbortSignal, error: unknown): boolean {
		if (!signal.aborted && !isAbort(error)) return false;
		if (this.toast()?.phase === 'active') this.toast.set(null);
		return true;
	}

	private begin(name: string, total: number): void {
		if (this.controller.signal.aborted) return;
		window.clearTimeout(this.hideTimer);
		this.toast.set({
			name,
			loaded: 0,
			total,
			stage: 'fetch',
			saveLoaded: 0,
			saveTotal: 0,
			phase: 'active',
			error: null,
			batch: false,
			archive: false,
			index: 1,
			confirming: false,
		});
	}

	private progress(loaded: number, total: number): void {
		if (this.controller.signal.aborted) return;
		this.toast.update((current) => {
			if (!current || current.phase !== 'active' || current.stage === 'save') return current;

			const received = total > 0 && loaded >= total;
			return {
				...current,
				loaded,
				total,
				stage: received ? 'save' : 'fetch',
				saveTotal: received ? current.saveTotal || total : current.saveTotal,
			};
		});
	}

	private saving(written: number, total: number): void {
		if (this.controller.signal.aborted) return;
		this.toast.update((current) =>
			current && current.phase === 'active'
				? {
						...current,
						stage: 'save',
						saveLoaded: written,
						saveTotal: total,
						loaded: current.total || current.loaded,
					}
				: current,
		);
	}

	private finish(): void {
		if (this.controller.signal.aborted) return;
		this.toast.update((current) =>
			current
				? {
						...current,
						phase: 'done',
						loaded: current.total || current.loaded,
						error: null,
					}
				: current,
		);
		this.hideLater(2800);
	}

	private fail(error: S3ErrorKind): void {
		this.toast.update((current) => (current ? { ...current, phase: 'error', error } : current));
		this.hideLater(5200);
	}

	private hideLater(ms: number): void {
		window.clearTimeout(this.hideTimer);
		this.hideTimer = window.setTimeout(() => this.toast.set(null), ms);
	}
}

export function archiveFileName(bucket: string, prefix = ''): string {
	const root = filePart(bucket) || 'bucket';
	const folder = filePart(prefix.split('/').filter(Boolean).at(-1) ?? '');
	return `${folder ? `${root}_${folder}` : root}.zip`;
}

function filePart(value: string): string {
	const segment = value.split(/[/\\]/).filter(Boolean).at(-1) ?? '';
	let clean = '';
	for (const char of segment) {
		if (char.charCodeAt(0) < 32 || '<>:"|?*'.includes(char)) continue;
		clean += char;
	}
	return clean.replace(/[. ]+$/g, '').trim();
}

const PACK_END = 34;

export function downloadPercent(item: DownloadToast): number {
	if (item.phase !== 'active') return item.phase === 'done' || item.phase === 'error' ? 100 : 0;
	if (item.archive && item.stage === 'pack') {
		if (item.total <= 0) return 0;

		return Math.min(PACK_END, Math.round((item.loaded / item.total) * PACK_END));
	}
	if (item.stage === 'save') {
		if (item.saveTotal <= 0) return FETCH_BAR;

		const ratio = Math.min(1, item.saveLoaded / item.saveTotal);
		return Math.min(99, Math.round(FETCH_BAR + (100 - FETCH_BAR) * ratio));
	}
	if (item.total <= 0) return item.archive ? PACK_END : 0;

	const start = item.archive ? PACK_END : 0;
	const span = FETCH_BAR - start;
	return Math.min(FETCH_BAR, start + Math.round((item.loaded / item.total) * span));
}

function zipFailure(error: unknown): S3ErrorKind {
	const code =
		error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
			? error.code
			: null;
	if (code === 'NoSuchKey') return 'missing';
	if (code === 'AccessDenied' || code === 'SourceDenied') return 'forbidden';
	return classifyS3Error(error).kind;
}

function isAbort(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;
	const value = error as { code?: string; name?: string };
	return (
		value.code === 'ERR_CANCELED' ||
		value.name === 'CanceledError' ||
		value.name === 'AbortError'
	);
}

function abortError(): Error {
	const error = new Error('canceled');
	error.name = 'AbortError';
	return error;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortError());
			return;
		}
		const timer = window.setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			window.clearTimeout(timer);
			reject(abortError());
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}
