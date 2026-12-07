import { Injectable } from '@angular/core';
import { isAxiosError } from 'axios';
import { Lang } from '../helpers/i18n';
import { BucketStats, KindFilter, ListPage, ObjectMeta } from '../models/bucket';
import { api } from './api';
import { saveBlob } from './desktop';

export interface PresignLink {
	url: string;
	expiresIn: number;
}

export interface CopyRequest {
	key: string;
	destinationId: string;
	destinationKey: string;
	overwrite?: boolean;
}

export interface CopyJob {
	id: string;
	status: 'checking' | 'copying' | 'done' | 'error';
	loaded: number;
	total: number;
	key: string;
	code: string | null;
	method: 'server' | 'stream' | null;
}

export interface MovePair {
	from: string;
	to: string;
}

export interface MoveRequest {
	moves: MovePair[];
	overwrite?: boolean;
}

export interface MoveJob {
	id: string;
	status: 'checking' | 'moving' | 'done' | 'error';
	loaded: number;
	total: number;
	key: string;
	code: string | null;
}

export interface ZipJob {
	id: string;
	status: 'packing' | 'ready' | 'error';
	loaded: number;
	total: number;
	name: string;
	code: string | null;
	bytes: number;
}

export const COPY_LIMIT_BYTES = 1024 * 1024 * 1024;

export interface ListFilter {
	q: string;
	kind: KindFilter;
	lang: Lang;
}

@Injectable({ providedIn: 'root' })
export class BucketService {
	async list(
		prefix: string,
		token: string | null,
		delimited: boolean,
		maxKeys = 200,
		filter?: ListFilter,
		signal?: AbortSignal,
	): Promise<ListPage> {
		const { data } = await api.get<ListPage>('/objects', {
			params: {
				prefix,
				token: token ?? undefined,
				delimited,
				maxKeys,
				q: filter?.q || undefined,
				kind: filter && filter.kind !== 'all' ? filter.kind : undefined,
				lang: filter?.lang,
			},
			signal,
		});
		return data;
	}

	async stats(prefix: string, signal?: AbortSignal): Promise<BucketStats> {
		const { data } = await api.get<BucketStats>('/objects/stats', {
			params: { prefix },
			signal,
		});
		return data;
	}

	async meta(key: string): Promise<ObjectMeta> {
		const { data } = await api.get<ObjectMeta>('/objects/meta', { params: { key } });
		return data;
	}

	async exists(key: string): Promise<boolean> {
		try {
			await this.meta(key);
			return true;
		} catch (error) {
			if (!isAxiosError(error)) throw error;
			const code = (error.response?.data as { code?: string } | undefined)?.code;
			if (error.response?.status === 404 || code === 'NoSuchKey') return false;

			throw error;
		}
	}

	async createFolder(prefix: string, name: string): Promise<{ key: string }> {
		const { data } = await api.post<{ key: string }>('/objects/folder', { prefix, name });
		return data;
	}

	async fetchBlob(key: string, signal?: AbortSignal): Promise<Blob> {
		const { data } = await api.get<Blob>('/objects/download', {
			params: { key },
			responseType: 'blob',
			signal,
		});
		return data;
	}

	async upload(
		key: string,
		file: File,
		onProgress?: (loaded: number, total: number) => void,
		signal?: AbortSignal,
	): Promise<void> {
		await api.put('/objects', file, {
			params: { key },
			headers: { 'content-type': file.type || 'application/octet-stream' },
			signal,
			onUploadProgress: (event) => {
				onProgress?.(event.loaded, event.total ?? file.size);
			},
		});
	}

	async startCopy(request: CopyRequest): Promise<CopyJob> {
		const { data } = await api.post<CopyJob>('/objects/copy', request);
		return data;
	}

	async copyStatus(id: string): Promise<CopyJob> {
		const { data } = await api.get<CopyJob>('/objects/copy', { params: { id } });
		return data;
	}

	async cancelCopy(id: string): Promise<void> {
		await api.delete('/objects/copy', { params: { id } });
	}

	async startMove(request: MoveRequest): Promise<MoveJob> {
		const { data } = await api.post<MoveJob>('/objects/move', request);
		return data;
	}

	async moveStatus(id: string): Promise<MoveJob> {
		const { data } = await api.get<MoveJob>('/objects/move', { params: { id } });
		return data;
	}

	async cancelMove(id: string): Promise<void> {
		await api.delete('/objects/move', { params: { id } });
	}

	async watchMove(
		id: string,
		onUpdate: (job: MoveJob) => void,
		stopped: () => boolean,
	): Promise<MoveJob | null> {
		for (;;) {
			if (stopped()) return null;

			const job = await this.moveStatus(id);
			if (stopped()) return null;

			onUpdate(job);
			if (job.status === 'done' || job.status === 'error') return job;

			await wait(400);
		}
	}

	async presign(key: string, minutes: number): Promise<PresignLink> {
		const { data } = await api.get<PresignLink>('/objects/presign', {
			params: { key, minutes },
		});
		return data;
	}

	async startZip(
		files: { key: string; size: number | null }[],
		name: string,
		signal?: AbortSignal,
	): Promise<ZipJob> {
		const { data } = await api.post<ZipJob>('/objects/zip', { files, name }, { signal });
		return data;
	}

	async zipStatus(id: string): Promise<ZipJob> {
		const { data } = await api.get<ZipJob>('/objects/zip', { params: { id } });
		return data;
	}

	async cancelZip(id: string): Promise<void> {
		await api.delete('/objects/zip', { params: { id } });
	}

	async downloadZip(
		id: string,
		filename: string,
		onProgress?: (loaded: number, total: number) => void,
		onSave?: (loaded: number, total: number) => void,
		signal?: AbortSignal,
	): Promise<void> {
		const response = await api.get<Blob>('/objects/zip/file', {
			params: { id },
			responseType: 'blob',
			signal,
			onDownloadProgress: (event) => {
				onProgress?.(event.loaded, event.total ?? 0);
			},
		});
		await saveBlob(response.data, filename, onSave, signal);
	}

	async download(
		key: string,
		filename: string,
		onProgress?: (loaded: number, total: number) => void,
		onSave?: (loaded: number, total: number) => void,
		signal?: AbortSignal,
	): Promise<void> {
		const response = await api.get<Blob>('/objects/download', {
			params: { key },
			responseType: 'blob',
			signal,
			onDownloadProgress: (event) => {
				onProgress?.(event.loaded, event.total ?? 0);
			},
		});
		await saveBlob(response.data, filename, onSave, signal);
	}
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => {
		window.setTimeout(resolve, ms);
	});
}
