export interface SaveUpdate {
	state: 'progressing' | 'completed' | 'cancelled' | 'interrupted' | 'timeout';
	terminal: boolean;
	received: number;
	total: number;
}

export interface BucketLensBridge {
	setDownloadLock(locked: boolean): void;
	trackSave?(onProgress: (update: SaveUpdate) => void): Promise<SaveUpdate>;
	downloadDir?(): Promise<string | null>;
	chooseDownloadDir?(): Promise<string | null>;
	clearDownloadDir?(): Promise<void>;
	cancelSave?(): void;
	installUpdate?(
		url: string,
		filename: string,
		onProgress?: (update: { received: number; total: number }) => void,
	): Promise<{ ok: boolean }>;
}

declare global {
	interface Window {
		bucketLens?: BucketLensBridge;
	}
}

const SAVE_BYTES_PER_SECOND = 25 * 1024 * 1024;
const SAVE_BUFFER_MIN_MS = 1_200;
const SAVE_BUFFER_MAX_MS = 180_000;
const LARGE_SAVE = 50 * 1024 * 1024;

export function desktopBridge(): BucketLensBridge | undefined {
	if (typeof window === 'undefined') return undefined;

	return window.bucketLens;
}

type PinnedWrite = (
	blob: Blob,
	filename: string,
	onProgress?: (loaded: number, total: number) => void,
	signal?: AbortSignal,
) => Promise<boolean>;

let pinnedWrite: PinnedWrite | null = null;

export function setPinnedWriter(writer: PinnedWrite | null): void {
	pinnedWrite = writer;
}

export async function saveBlob(
	blob: Blob,
	filename: string,
	onProgress?: (loaded: number, total: number) => void,
	signal?: AbortSignal,
): Promise<void> {
	throwIfAborted(signal);
	try {
		if (await pinnedWrite?.(blob, filename, onProgress, signal)) return;
	} catch (error) {
		if (isAbort(error) || signal?.aborted) throw error;
		/* A pinned folder that cannot be written falls back to the save dialog. */
	}
	throwIfAborted(signal);

	const url = URL.createObjectURL(blob);
	const large = blob.size > LARGE_SAVE;
	try {
		const tracked = desktopBridge()?.trackSave?.((update) => {
			if (update.total > 0) onProgress?.(update.received, update.total);
		});
		clickDownload(url, filename);
		if (tracked) {
			const stop = () => desktopBridge()?.cancelSave?.();
			signal?.addEventListener('abort', stop, { once: true });
			try {
				const result = await tracked;
				if (signal?.aborted) throw abortError();
				if (result.state === 'completed') {
					onProgress?.(Math.max(blob.size, 1), Math.max(blob.size, 1));
					return;
				}
				if (result.state === 'cancelled' || result.state === 'interrupted') {
					throw new Error('save-failed');
				}
			} finally {
				signal?.removeEventListener('abort', stop);
			}
		}
		if (large) await saveBuffer(blob.size, onProgress, signal);
	} finally {
		if (large) URL.revokeObjectURL(url);
		else window.setTimeout(() => URL.revokeObjectURL(url), 1500);
	}
}

function clickDownload(url: string, filename: string): void {
	const link = document.createElement('a');
	link.href = url;
	link.download = filename;
	document.body.appendChild(link);
	link.click();
	link.remove();
}

function saveBuffer(
	size: number,
	onProgress?: (loaded: number, total: number) => void,
	signal?: AbortSignal,
): Promise<void> {
	const ms = Math.min(
		SAVE_BUFFER_MAX_MS,
		Math.max(SAVE_BUFFER_MIN_MS, Math.round((size / SAVE_BYTES_PER_SECOND) * 1000)),
	);
	const total = Math.max(size, 1);
	const start = performance.now();
	return new Promise((resolve, reject) => {
		const tick = (now: number) => {
			if (signal?.aborted) {
				reject(abortError());
				return;
			}
			const ratio = Math.min(1, (now - start) / ms);
			onProgress?.(Math.round(total * ratio), total);
			if (ratio >= 1) resolve();
			else requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	});
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw abortError();
}

function isAbort(error: unknown): boolean {
	return error instanceof DOMException && error.name === 'AbortError';
}

function abortError(): DOMException {
	return new DOMException('The download was canceled.', 'AbortError');
}
