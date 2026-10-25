import { isAxiosError } from 'axios';
import { Dictionary } from './i18n';
import { BucketEntry } from '../models/bucket';

export interface MovePair {
	from: string;
	to: string;
}

export const MOVE_ITEM_LIMIT = 100;

export function parentPrefix(key: string): string {
	const clean = key.endsWith('/') ? key.slice(0, -1) : key;
	const slash = clean.lastIndexOf('/');
	return slash >= 0 ? clean.slice(0, slash + 1) : '';
}

export function usableName(value: string): boolean {
	const name = value.trim();
	if (!name || name === '.' || name === '..' || name.length > 1024) return false;

	return !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

export function normalizePrefix(value: string): string | null {
	const trimmed = value.trim().replace(/^\/+/, '');
	if (!trimmed) return '';

	const body = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
	if (!body || body.length > 1024 || body.includes('\\') || body.includes('\0')) return null;
	if (!body.split('/').every((part) => part && part !== '.' && part !== '..')) return null;

	return `${body}/`;
}

export function planMoves(
	items: BucketEntry[],
	folder: string,
	name: string | null,
): { moves: MovePair[] } | { error: 'path' | 'name' | 'many' } {
	if (items.length === 0 || items.length > MOVE_ITEM_LIMIT) return { error: 'many' };

	const prefix = normalizePrefix(folder);
	if (prefix == null) return { error: 'path' };

	const moves: MovePair[] = [];
	for (const [index, item] of items.entries()) {
		const leaf =
			items.length === 1 && name != null ? name.trim() : item.name.replace(/\/$/, '');
		if (!usableName(leaf)) return { error: index === 0 ? 'name' : 'path' };

		const from = item.kind === 'folder' && !item.key.endsWith('/') ? `${item.key}/` : item.key;
		const to = item.kind === 'folder' ? `${prefix}${leaf}/` : `${prefix}${leaf}`;
		moves.push({ from, to });
	}
	return { moves };
}

export function moveCode(error: unknown): string | null {
	if (!isAxiosError(error)) return null;

	const data = error.response?.data as { code?: string } | undefined;
	return data?.code ?? null;
}

export function moveFailure(code: string | null, t: Dictionary): string {
	switch (code) {
		case 'SamePath':
			return t.moveSame;
		case 'IntoItself':
			return t.moveInside;
		case 'EmptyFolder':
			return t.moveEmpty;
		case 'TooMany':
			return t.moveTooMany;
		case 'DestinationExists':
			return t.moveExists;
		case 'DuplicateDestination':
			return t.moveDuplicate;
		case 'DestinationBusy':
			return t.moveBusyDest;
		case 'InvalidKey':
		case 'MissingKey':
			return t.moveBadPath;
		case 'SourceDenied':
			return t.moveSourceDenied;
		case 'DestinationDenied':
			return t.moveDestinationDenied;
		case 'FileTooLarge':
			return t.moveTooLarge;
		case 'MoveIncomplete':
			return t.moveIncomplete;
		case 'MoveBusy':
			return t.moveBusy;
		case 'Canceled':
			return t.moveCanceled;
		case 'NoSuchKey':
			return t.errorMissing;
		default:
			return t.moveFailed;
	}
}
