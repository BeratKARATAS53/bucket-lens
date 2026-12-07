import { BucketEntry } from '../models/bucket';
import { BucketService } from '../services/bucket.service';
import { DownloadItem } from '../services/download-notice';

export const FOLDER_ZIP_FILES = 50;
export const FOLDER_ZIP_BYTES = 1024 * 1024 * 1024;

export type ZipLimit = 'empty' | 'many' | 'large' | 'unknown';

export async function collectZipItems(
	items: BucketEntry[],
	bucket: BucketService,
	signal?: AbortSignal,
): Promise<{ files: DownloadItem[] } | { error: ZipLimit }> {
	const files: DownloadItem[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		if (item.kind === 'file') {
			const error = addFile(files, seen, item);
			if (error) return { error };
			continue;
		}

		const nested = await listFolderFiles(item.key, bucket, signal);
		if ('error' in nested) return nested;
		for (const file of nested.files) {
			const error = addFile(files, seen, file);
			if (error) return { error };
		}
	}
	if (files.length === 0) return { error: 'empty' };

	return { files };
}

function addFile(
	files: DownloadItem[],
	seen: Set<string>,
	entry: { key: string; name: string; size: number | null },
): ZipLimit | null {
	if (seen.has(entry.key)) return null;
	if (entry.size == null) return 'unknown';
	if (files.length >= FOLDER_ZIP_FILES) return 'many';

	const total = files.reduce((sum, file) => sum + (file.size ?? 0), 0) + entry.size;
	if (total > FOLDER_ZIP_BYTES) return 'large';

	seen.add(entry.key);
	files.push({ key: entry.key, filename: entry.name, size: entry.size });
	return null;
}

async function listFolderFiles(
	prefix: string,
	bucket: BucketService,
	signal?: AbortSignal,
): Promise<{ files: BucketEntry[] } | { error: ZipLimit }> {
	const folder = prefix.endsWith('/') ? prefix : `${prefix}/`;
	const files: BucketEntry[] = [];
	let token: string | null = null;
	do {
		const page = await bucket.list(folder, token, false, 200, undefined, signal);
		for (const entry of page.entries) {
			if (entry.kind !== 'file') continue;
			if (files.length >= FOLDER_ZIP_FILES) return { error: 'many' };
			if (entry.size == null) return { error: 'unknown' };

			files.push(entry);
			const total = files.reduce((sum, file) => sum + (file.size ?? 0), 0);
			if (total > FOLDER_ZIP_BYTES) return { error: 'large' };
		}
		token = page.nextToken;
	} while (token);

	return { files };
}
