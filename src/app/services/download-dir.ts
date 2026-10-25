import { Injectable, signal } from '@angular/core';
import { desktopBridge, setPinnedWriter } from './desktop';

const DB_NAME = 'bucket-lens';
const STORE = 'files';
const KEY = 'download-dir';

@Injectable({ providedIn: 'root' })
export class DownloadDir {
	readonly label = signal<string | null>(null);
	readonly pinned = signal(false);
	readonly picking = signal(false);
	readonly problem = signal<'busy' | 'failed' | null>(null);
	readonly available = signal(false);

	private handle: FileSystemDirectoryHandle | null = null;
	private epoch = 0;

	constructor() {
		void this.refresh();
	}

	async refresh(): Promise<void> {
		const epoch = this.epoch;
		const bridge = desktopBridge();
		if (bridge?.downloadDir) {
			this.available.set(true);
			const path = await bridge.downloadDir();
			if (epoch !== this.epoch) return;
			this.remember(path, Boolean(path));
			setPinnedWriter(null);
			return;
		}
		if (!canPickDirectory()) {
			this.available.set(false);
			this.remember(null, false);
			setPinnedWriter(null);
			return;
		}
		this.available.set(true);
		const handle = await readHandle();
		if (epoch !== this.epoch) return;
		this.handle = handle;
		this.remember(handle?.name ?? null, Boolean(handle));
		this.bindHandle();
	}

	async choose(): Promise<void> {
		if (this.picking()) {
			this.problem.set('busy');
			return;
		}
		this.picking.set(true);
		this.problem.set(null);
		try {
			const bridge = desktopBridge();
			if (bridge?.chooseDownloadDir) {
				const path = await bridge.chooseDownloadDir();
				this.epoch += 1;
				this.remember(path, Boolean(path));
				return;
			}
			const picker = window.showDirectoryPicker;
			if (!picker) return;

			const handle = await picker.call(window, { id: 'bucket-lens', mode: 'readwrite' });
			this.epoch += 1;
			this.handle = handle;
			this.remember(handle.name, true);
			this.bindHandle();
			try {
				await storeHandle(handle);
			} catch {
				/* The chosen folder still works for this visit. */
			}
		} catch (error) {
			if (isAbort(error)) return;
			this.problem.set(pickerBusy(error) ? 'busy' : 'failed');
		} finally {
			window.setTimeout(() => this.picking.set(false), 600);
		}
	}

	async clear(): Promise<void> {
		this.epoch += 1;
		this.problem.set(null);
		const bridge = desktopBridge();
		if (bridge?.clearDownloadDir) {
			await bridge.clearDownloadDir();
			this.remember(null, false);
			return;
		}
		await deleteHandle();
		this.handle = null;
		this.remember(null, false);
		setPinnedWriter(null);
	}

	private remember(name: string | null, pinned: boolean): void {
		this.label.set(name?.trim() || null);
		this.pinned.set(pinned);
	}

	private bindHandle(): void {
		const handle = this.handle;
		if (!handle) {
			setPinnedWriter(null);
			return;
		}
		setPinnedWriter((blob, filename, onProgress, signal) =>
			writeHandle(handle, blob, filename, onProgress, signal),
		);
	}
}

function isAbort(error: unknown): boolean {
	return error instanceof DOMException && error.name === 'AbortError';
}

function pickerBusy(error: unknown): boolean {
	return error instanceof DOMException && error.name === 'InvalidStateError';
}

function canPickDirectory(): boolean {
	return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

async function writeHandle(
	handle: FileSystemDirectoryHandle,
	blob: Blob,
	filename: string,
	onProgress?: (loaded: number, total: number) => void,
	signal?: AbortSignal,
): Promise<boolean> {
	const access = handle as DirectoryAccess;
	const permission = await access.queryPermission({ mode: 'readwrite' });
	if (permission !== 'granted') {
		const next = await access.requestPermission({ mode: 'readwrite' });
		if (next !== 'granted') return false;
	}
	const name = await unusedName(handle, filename);
	const file = await handle.getFileHandle(name, { create: true });
	const writable = await file.createWritable();
	const reader = blob.stream().getReader();
	let written = 0;
	try {
		for (;;) {
			if (signal?.aborted) throw new DOMException('The download was canceled.', 'AbortError');
			const { done, value } = await reader.read();
			if (done) break;
			await writable.write(value);
			written += value.byteLength;
			onProgress?.(written, blob.size);
		}
		await writable.close();
		onProgress?.(blob.size, blob.size);
		return true;
	} catch (error) {
		await writable.abort().catch(() => undefined);
		throw error;
	}
}

async function unusedName(handle: FileSystemDirectoryHandle, filename: string): Promise<string> {
	const clean = filename.split(/[/\\]/).pop()?.trim() || 'download';
	const dot = clean.lastIndexOf('.');
	const stem = dot > 0 ? clean.slice(0, dot) : clean;
	const ext = dot > 0 ? clean.slice(dot) : '';
	for (let index = 0; index < 1000; index += 1) {
		const name = index === 0 ? clean : `${stem} (${index})${ext}`;
		try {
			await handle.getFileHandle(name);
		} catch {
			return name;
		}
	}
	return `${stem}-${Date.now()}${ext}`;
}

function database(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const open = indexedDB.open(DB_NAME, 1);
		open.onupgradeneeded = () => {
			if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE);
		};
		open.onsuccess = () => resolve(open.result);
		open.onerror = () => reject(open.error);
	});
}

async function readHandle(): Promise<FileSystemDirectoryHandle | null> {
	try {
		const db = await database();
		const handle = await request<FileSystemDirectoryHandle | undefined>(
			db.transaction(STORE, 'readonly').objectStore(STORE).get(KEY),
		);
		return handle ?? null;
	} catch {
		return null;
	}
}

async function storeHandle(handle: FileSystemDirectoryHandle): Promise<void> {
	const db = await database();
	await request(db.transaction(STORE, 'readwrite').objectStore(STORE).put(handle, KEY));
}

async function deleteHandle(): Promise<void> {
	try {
		const db = await database();
		await request(db.transaction(STORE, 'readwrite').objectStore(STORE).delete(KEY));
	} catch {
		/* The folder pin is already gone when storage cannot be opened. */
	}
}

function request<T>(query: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		query.onsuccess = () => resolve(query.result);
		query.onerror = () => reject(query.error);
	});
}

interface DirectoryAccess extends FileSystemDirectoryHandle {
	queryPermission(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
	requestPermission(descriptor: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
}

declare global {
	interface Window {
		showDirectoryPicker?: (options?: {
			id?: string;
			mode?: 'read' | 'readwrite';
		}) => Promise<FileSystemDirectoryHandle>;
	}
}
