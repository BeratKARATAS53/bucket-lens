import { NgTemplateOutlet } from '@angular/common';
import {
	Component,
	DestroyRef,
	ElementRef,
	HostListener,
	computed,
	effect,
	inject,
	signal,
	untracked,
	viewChild,
} from '@angular/core';
import { Title } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { isAxiosError, isCancel } from 'axios';
import { readStorage, writeStorage } from './helpers/browser-storage';
import { classifyS3Error } from './helpers/errors';
import {
	formatBytes,
	formatCount,
	formatDate,
	formatRelativePast,
	formatScanned,
	formatStatsShareBytes,
	formatStatsShareCount,
	isCardImage,
	kindLabel,
	sharePercent,
	matchesFilter,
	messageForError,
	sortEntries,
} from './helpers/format';
import { usableName } from './helpers/move';
import { collectZipItems, ZipLimit } from './helpers/zip-select';
import { connectionMeta, connectionTitle, providerLabelKey } from './helpers/regions';
import { BucketEntry, BucketStats, KindFilter, S3Failure, SortKey } from './models/bucket';
import { DetailDialog } from './components/detail-dialog';
import { Icon, iconForEntry } from './components/icon';
import { MoveDialog } from './components/move-dialog';
import { SettingsDialog } from './components/settings-dialog';
import { UploadDialog } from './components/upload-dialog';
import { api } from './services/api';
import { BucketService } from './services/bucket.service';
import { desktopBridge } from './services/desktop';
import { DownloadNotice, archiveFileName, downloadPercent } from './services/download-notice';
import { ConnectionService } from './services/connection.service';
import { I18nService } from './services/i18n.service';
import { ThemeService } from './services/theme.service';
import { DEMO_MODE } from './demo/demo';

@Component({
	selector: 'app-browser',
	imports: [NgTemplateOutlet, Icon, SettingsDialog, DetailDialog, UploadDialog, MoveDialog],
	templateUrl: './app.html',
	styleUrl: './app.css',
})
export class App {
	protected readonly demo = inject(DEMO_MODE, { optional: true }) === true;
	protected readonly i18n = inject(I18nService);
	protected readonly providerLabelKey = providerLabelKey;
	protected readonly connectionTitle = connectionTitle;
	protected readonly connectionMeta = connectionMeta;
	protected readonly theme = inject(ThemeService);
	protected readonly store = inject(ConnectionService);
	protected readonly iconFor = iconForEntry;
	protected readonly formatBytes = formatBytes;
	protected readonly formatDate = formatDate;
	protected readonly formatRelativePast = formatRelativePast;
	protected readonly isCardImage = isCardImage;
	protected readonly formatCount = formatCount;
	protected readonly formatScanned = formatScanned;
	protected readonly formatStatsShareCount = formatStatsShareCount;
	protected readonly formatStatsShareBytes = formatStatsShareBytes;
	protected readonly sharePercent = sharePercent;
	protected readonly kindLabel = kindLabel;
	protected readonly messageForError = messageForError;
	protected readonly downloadPercent = downloadPercent;
	protected readonly notice = inject(DownloadNotice);
	protected readonly skeletons = [46, 32, 58, 40, 28, 52, 36, 44];
	protected readonly filters = [
		['all', 'filterAll'],
		['folders', 'filterFolders'],
		['images', 'filterImages'],
		['videos', 'filterVideos'],
		['audio', 'filterAudio'],
		['documents', 'filterDocuments'],
		['archives', 'filterArchives'],
		['other', 'filterOther'],
	] as const;

	protected readonly settingsOpen = signal(false);
	protected readonly uploadOpen = signal(false);
	protected readonly folderOpen = signal(false);
	protected readonly folderName = signal('');
	protected readonly folderBusy = signal(false);
	protected readonly folderError = signal<string | null>(null);
	protected readonly folderDemo = signal(false);
	protected readonly viewMode = signal<'table' | 'cards'>(readViewMode());
	protected readonly brokenThumbs = signal<ReadonlySet<string>>(new Set());
	protected readonly zipWarn = signal<ZipLimit | null>(null);
	protected readonly updating = signal<'idle' | 'download' | 'start' | 'error'>('idle');
	protected readonly updateLoaded = signal(0);
	protected readonly updateTotal = signal(0);
	protected readonly moveItems = signal<BucketEntry[] | null>(null);
	protected readonly picked = signal<string[]>([]);
	protected readonly batchDemo = signal(false);
	protected readonly uploadBatch = signal(0);
	protected readonly uploadFiles = signal<File[]>([]);
	protected readonly dragging = signal(false);
	protected readonly selected = signal<BucketEntry | null>(null);
	protected readonly prefix = signal('');
	protected readonly query = signal('');
	protected readonly includeSubfolders = signal(false);
	protected readonly kind = signal<KindFilter>('all');
	protected readonly sortKey = signal<SortKey>('name');
	protected readonly sortDir = signal<'asc' | 'desc'>('asc');
	protected readonly entries = signal<BucketEntry[]>([]);
	protected readonly shown = signal(200);
	protected readonly token = signal<string | null>(null);
	protected readonly loading = signal(false);
	protected readonly loadingMore = signal(false);
	protected readonly scanned = signal(0);
	protected readonly error = signal<S3Failure | null>(null);
	protected readonly update = signal<{
		version: string;
		url: string;
		downloadUrl: string | null;
		fileName: string | null;
	} | null>(null);
	protected readonly folderStats = signal<BucketStats | null>(null);
	protected readonly bucketStats = signal<BucketStats | null>(null);
	protected readonly statsLoading = signal(false);
	protected readonly statsSlow = signal(false);

	private readonly appliedQuery = signal('');
	protected readonly searchMode = computed(() =>
		this.includeSubfolders() && this.appliedQuery().trim().length >= 2 ? 'deep' : 'folder',
	);
	protected readonly filtering = computed(
		() => this.query().trim().length > 0 || this.kind() !== 'all',
	);
	protected readonly queryPending = computed(
		() => this.query().trim() !== this.appliedQuery().trim(),
	);
	protected readonly scanning = computed(() => {
		if (!this.filtering() || this.error()) return false;

		return this.queryPending() || this.loading() || this.loadingMore();
	});
	protected readonly crumbs = computed(() => {
		const parts = this.prefix().split('/').filter(Boolean);
		return parts.map((name, index) => ({
			name,
			prefix: `${parts.slice(0, index + 1).join('/')}/`,
		}));
	});
	protected readonly visible = computed(() => {
		const lang = this.i18n.lang();
		const needle = this.appliedQuery()
			.trim()
			.toLocaleLowerCase(lang === 'tr' ? 'tr' : 'en');
		const filter = this.kind();
		const deep = this.searchMode() === 'deep';
		let list = this.entries();
		if (needle) {
			list = list.filter((entry) =>
				`${entry.name} ${entry.relative}`
					.toLocaleLowerCase(lang === 'tr' ? 'tr' : 'en')
					.includes(needle),
			);
		}
		if (filter !== 'all') list = list.filter((entry) => matchesFilter(entry, filter));
		return sortEntries(list, this.sortKey(), this.sortDir(), lang, (entry) =>
			this.rowLabel(entry, deep),
		);
	});
	protected readonly rendered = computed(() => this.visible().slice(0, this.shown()));
	protected readonly cardFolders = computed(() =>
		this.rendered().filter((entry) => entry.kind === 'folder'),
	);
	protected readonly cardFiles = computed(() =>
		this.rendered().filter((entry) => entry.kind === 'file'),
	);
	protected readonly pickedEntries = computed(() => {
		const keys = new Set(this.picked());
		return this.entries().filter((entry) => keys.has(entry.key));
	});
	protected readonly pickedFiles = computed(
		() => this.pickedEntries().filter((entry) => entry.kind === 'file').length,
	);
	protected readonly allRenderedPicked = computed(() => {
		const keys = new Set(this.picked());
		const rows = this.rendered();
		return rows.length > 0 && rows.every((entry) => keys.has(entry.key));
	});

	private readonly bucket = inject(BucketService);
	private readonly appHeader = viewChild<ElementRef<HTMLElement>>('appHeader');
	private readonly crumbBar = viewChild<ElementRef<HTMLElement>>('crumbBar');
	private readonly searchBox = viewChild<ElementRef<HTMLInputElement>>('searchBox');
	private generation = 0;
	private listAbort: AbortController | null = null;
	private statsAbort: AbortController | null = null;
	private statsGeneration = 0;
	private statsSlowTimer = 0;
	private bucketStatsFor: string | null = null;
	private queryTimer: ReturnType<typeof setTimeout> | null = null;
	private uploadRefresh: ReturnType<typeof setTimeout> | null = null;
	private pickAnchor: string | null = null;
	private activeConnectionId: string | null | undefined = undefined;

	constructor() {
		const title = inject(Title);
		effect(() => title.setTitle(this.i18n.t().appTitle));
		effect((onCleanup) => {
			const header = this.appHeader()?.nativeElement;
			const crumbs = this.crumbBar()?.nativeElement;
			if (!header || typeof ResizeObserver === 'undefined') return;

			const root = header.ownerDocument.documentElement;
			const apply = (): void => {
				const headerHeight = header.offsetHeight;
				root.style.setProperty('--app-header', `${headerHeight}px`);
				root.style.setProperty(
					'--app-crumbs',
					`${headerHeight + (crumbs?.offsetHeight ?? 0)}px`,
				);
			};
			apply();
			const observer = new ResizeObserver(apply);
			observer.observe(header);
			if (crumbs) observer.observe(crumbs);
			onCleanup(() => observer.disconnect());
		});

		if (!this.demo && !isDesktopShell()) {
			void inject(Router).navigateByUrl('/demo', { replaceUrl: true });
			return;
		}

		void this.store.load();
		if (!this.demo) void this.lookForUpdate();
		effect(() => {
			const locked =
				this.settingsOpen() ||
				this.selected() ||
				this.uploadOpen() ||
				this.folderOpen() ||
				this.moveItems();
			document.body.style.overflow = locked ? 'hidden' : '';
		});
		effect(() => {
			const id = this.store.config()?.id ?? null;
			const previous = this.activeConnectionId;
			this.activeConnectionId = id;
			if (previous === undefined || previous === id) return;

			untracked(() => {
				this.prefix.set('');
				this.query.set('');
				this.appliedQuery.set('');
				this.includeSubfolders.set(false);
				this.kind.set('all');
				this.uploadOpen.set(false);
				this.folderOpen.set(false);
				this.dragging.set(false);
				this.brokenThumbs.set(new Set());
				this.zipWarn.set(null);
				this.picked.set([]);
				this.moveItems.set(null);
				this.batchDemo.set(false);
				this.folderStats.set(null);
				this.bucketStats.set(null);
				this.bucketStatsFor = null;
			});
		});
		effect(() => {
			this.prefix();
			this.searchMode();
			this.appliedQuery();
			this.kind();
			this.store.config();
			this.store.ready();
			untracked(() => {
				void this.reload(true);
			});
		});
		effect(() => {
			const prefix = this.prefix();
			const cfg = this.store.config();
			const ready = this.store.ready();
			untracked(() => {
				void this.refreshStats(prefix, cfg?.id ?? null, ready);
			});
		});
		inject(DestroyRef).onDestroy(() => {
			document.body.style.overflow = '';
			if (this.queryTimer) clearTimeout(this.queryTimer);
			if (this.uploadRefresh) clearTimeout(this.uploadRefresh);
			this.listAbort?.abort();
			this.statsAbort?.abort();
		});
	}

	@HostListener('document:keydown', ['$event'])
	protected onKeydown(event: KeyboardEvent): void {
		if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
		if (
			this.settingsOpen() ||
			this.selected() ||
			this.uploadOpen() ||
			this.folderOpen() ||
			this.moveItems()
		) {
			return;
		}

		const target = event.target;
		if (
			target instanceof HTMLInputElement ||
			target instanceof HTMLTextAreaElement ||
			target instanceof HTMLSelectElement
		) {
			return;
		}

		event.preventDefault();
		this.searchBox()?.nativeElement.focus();
	}

	protected rowLabel(entry: BucketEntry, deep = this.searchMode() === 'deep'): string {
		return deep ? entry.relative || entry.name : entry.name;
	}

	protected dismissUpdate(): void {
		if (this.updating() === 'download' || this.updating() === 'start') return;

		const version = this.update()?.version;
		if (version) writeStorage(updateSeenKey, version);
		this.update.set(null);
		this.updating.set('idle');
	}

	protected async installUpdate(): Promise<void> {
		const note = this.update();
		if (!note || this.updating() === 'download' || this.updating() === 'start') return;

		const install = desktopBridge()?.installUpdate;
		if (!install || !note.downloadUrl || !isReleaseAsset(note.downloadUrl)) {
			window.open(note.url, '_blank', 'noopener,noreferrer');
			return;
		}

		this.updating.set('download');
		this.updateLoaded.set(0);
		this.updateTotal.set(0);
		try {
			await install(note.downloadUrl, note.fileName || 'bucket-lens-update', (progress) => {
				this.updateLoaded.set(progress.received);
				if (progress.total > 0) this.updateTotal.set(progress.total);
			});
			this.updating.set('start');
		} catch {
			this.updating.set('error');
		}
	}

	protected updatePercent(): number {
		const total = this.updateTotal();
		if (total <= 0) return 0;

		return Math.min(100, Math.round((this.updateLoaded() / total) * 100));
	}

	private async lookForUpdate(): Promise<void> {
		try {
			const { data } = await api.get<UpdateNotice>('/update');
			const version = typeof data.latest === 'string' ? data.latest : '';
			const url = typeof data.url === 'string' ? data.url : '';
			const downloadUrl = typeof data.downloadUrl === 'string' ? data.downloadUrl : null;
			const fileName = typeof data.fileName === 'string' ? data.fileName : null;
			if (!version || !isReleasePage(url) || readStorage(updateSeenKey) === version) return;

			this.update.set({
				version,
				url,
				downloadUrl: downloadUrl && isReleaseAsset(downloadUrl) ? downloadUrl : null,
				fileName,
			});
		} catch {
			/* The desktop app stays quiet when the release page cannot be reached. */
		}
	}

	protected openSettings(): void {
		if (this.demo) return;

		this.selected.set(null);
		this.settingsOpen.set(true);
	}

	protected goHome(): void {
		this.selected.set(null);
		this.settingsOpen.set(false);
		if (this.store.config()) this.goTo('');
	}

	protected goTo(prefix: string): void {
		this.picked.set([]);
		this.pickAnchor = null;
		this.batchDemo.set(false);
		this.query.set('');
		this.includeSubfolders.set(false);
		this.kind.set('all');
		this.prefix.set(prefix);
	}

	protected goUp(): void {
		const parts = this.prefix().split('/').filter(Boolean);
		parts.pop();
		this.goTo(parts.length ? `${parts.join('/')}/` : '');
	}

	protected isPicked(key: string): boolean {
		return this.picked().includes(key);
	}

	protected selectedLabel(): string {
		return this.i18n.t().selectedCount.replace('{count}', String(this.picked().length));
	}

	protected togglePick(entry: BucketEntry, event: MouseEvent): void {
		event.stopPropagation();
		event.preventDefault();
		this.batchDemo.set(false);
		const rows = this.rendered();
		if (event.shiftKey && this.pickAnchor) {
			const start = rows.findIndex((item) => item.key === this.pickAnchor);
			const end = rows.findIndex((item) => item.key === entry.key);
			if (start >= 0 && end >= 0) {
				const [from, to] = start < end ? [start, end] : [end, start];
				const range = rows.slice(from, to + 1).map((item) => item.key);
				this.picked.update((keys) => [...new Set([...keys, ...range])]);
				this.pickAnchor = entry.key;
				return;
			}
		}
		this.pickAnchor = entry.key;
		this.picked.update((keys) =>
			keys.includes(entry.key)
				? keys.filter((key) => key !== entry.key)
				: [...keys, entry.key],
		);
	}

	protected toggleAll(): void {
		const rows = this.rendered();
		this.batchDemo.set(false);
		if (this.allRenderedPicked()) {
			const hide = new Set(rows.map((entry) => entry.key));
			this.picked.update((keys) => keys.filter((key) => !hide.has(key)));
			return;
		}

		this.picked.update((keys) => [...new Set([...keys, ...rows.map((entry) => entry.key)])]);
	}

	protected clearPick(): void {
		this.picked.set([]);
		this.pickAnchor = null;
		this.batchDemo.set(false);
		this.zipWarn.set(null);
	}

	protected openMove(entries = this.pickedEntries()): void {
		if (!entries.length || this.notice.busy()) return;

		this.batchDemo.set(false);
		this.selected.set(null);
		this.moveItems.set(entries);
	}

	protected onEntriesChanged(): void {
		this.moveItems.set(null);
		this.selected.set(null);
		this.clearPick();
		this.refresh();
	}

	protected async downloadPicked(): Promise<void> {
		const items = this.pickedEntries();
		if (!items.length || this.notice.busy()) return;

		this.batchDemo.set(false);
		this.zipWarn.set(null);
		if (this.demo) {
			this.batchDemo.set(true);
			return;
		}

		const packed = await collectZipItems(items, this.bucket);
		if ('error' in packed) {
			this.zipWarn.set(packed.error);
			return;
		}

		try {
			await this.notice.saveAll(
				packed.files,
				archiveFileName(this.store.config()?.bucket ?? '', this.prefix()),
			);
		} catch {
			/* The toast already reports the failed file. */
		}
	}

	protected zipWarnText(): string {
		const t = this.i18n.t();
		switch (this.zipWarn()) {
			case 'many':
				return t.zipTooMany;
			case 'large':
				return t.zipTooLarge;
			case 'empty':
				return t.zipEmpty;
			case 'unknown':
				return t.zipUnknownSize;
			default:
				return '';
		}
	}

	protected setView(mode: 'table' | 'cards'): void {
		this.viewMode.set(mode);
		writeStorage(viewModeKey, mode);
	}

	protected thumbUrl(entry: BucketEntry): string {
		return `/api/objects/download?key=${encodeURIComponent(entry.key)}`;
	}

	protected hideThumb(key: string): void {
		this.brokenThumbs.update((current) => {
			const next = new Set(current);
			next.add(key);
			return next;
		});
	}

	protected openFolderDialog(): void {
		this.folderError.set(null);
		this.folderDemo.set(false);
		this.folderName.set('');
		this.folderOpen.set(true);
	}

	protected closeFolderDialog(): void {
		if (this.folderBusy()) return;

		this.folderOpen.set(false);
	}

	protected onFolderName(event: Event): void {
		if (!(event.target instanceof HTMLInputElement)) return;

		this.folderName.set(event.target.value);
		this.folderError.set(null);
		this.folderDemo.set(false);
	}

	protected submitFolder(event: Event): void {
		event.preventDefault();
		void this.createFolder();
	}

	private async createFolder(): Promise<void> {
		if (this.folderBusy()) return;

		const name = this.folderName().trim();
		this.folderError.set(null);
		this.folderDemo.set(false);
		if (!usableName(name)) {
			this.folderError.set(this.i18n.t().renameBadName);
			return;
		}
		const key = `${this.prefix()}${name}/`;
		if (this.entries().some((entry) => entry.key === key || entry.key === `${this.prefix()}${name}`)) {
			this.folderError.set(this.i18n.t().newFolderExists);
			return;
		}
		if (this.demo) {
			this.folderDemo.set(true);
			return;
		}

		this.folderBusy.set(true);
		try {
			await this.bucket.createFolder(this.prefix(), name);
			this.folderOpen.set(false);
			this.folderName.set('');
			this.onUploaded();
		} catch (error) {
			if (isCancel(error)) return;

			const code = isAxiosError(error)
				? ((error.response?.data as { code?: string } | undefined)?.code ?? null)
				: null;
			this.folderError.set(
				code === 'DestinationExists'
					? this.i18n.t().newFolderExists
					: this.i18n.t().errorGeneric,
			);
		} finally {
			this.folderBusy.set(false);
		}
	}

	protected open(entry: BucketEntry): void {
		if (entry.kind === 'folder') {
			this.goTo(entry.key);
			return;
		}

		this.selected.set(entry);
	}

	protected onQuery(event: Event): void {
		if (!(event.target instanceof HTMLInputElement)) return;

		this.query.set(event.target.value);
		this.scheduleQuery(event.target.value);
	}

	protected clearQuery(): void {
		if (this.queryTimer) clearTimeout(this.queryTimer);
		this.queryTimer = null;
		this.listAbort?.abort();
		this.query.set('');
		this.appliedQuery.set('');
	}

	private scheduleQuery(value: string): void {
		if (this.queryTimer) clearTimeout(this.queryTimer);
		this.listAbort?.abort();
		if (!value.trim()) {
			this.queryTimer = null;
			this.appliedQuery.set('');
			return;
		}

		this.queryTimer = setTimeout(() => {
			this.queryTimer = null;
			this.appliedQuery.set(value);
		}, 300);
	}

	protected setKind(filter: KindFilter): void {
		this.kind.set(filter);
	}

	protected toggleSort(key: SortKey): void {
		if (this.sortKey() === key) {
			this.sortDir.update((dir) => (dir === 'asc' ? 'desc' : 'asc'));
			return;
		}

		this.sortKey.set(key);
		this.sortDir.set(key === 'name' ? 'asc' : 'desc');
	}

	protected setSortKey(event: Event): void {
		const value = event.target instanceof HTMLSelectElement ? event.target.value : '';
		if (value !== 'name' && value !== 'size' && value !== 'modified') return;
		if (this.sortKey() !== value) this.toggleSort(value);
	}

	protected refresh(): void {
		this.bucketStatsFor = null;
		void this.reload(true);
		void this.refreshStats(this.prefix(), this.store.config()?.id ?? null, this.store.ready());
	}

	protected openUpload(): void {
		this.queueUpload([]);
	}

	protected onUploaded(): void {
		if (this.uploadRefresh) clearTimeout(this.uploadRefresh);
		this.uploadRefresh = setTimeout(() => {
			this.uploadRefresh = null;
			this.bucketStatsFor = null;
			void this.reload(true);
			void this.refreshStats(
				this.prefix(),
				this.store.config()?.id ?? null,
				this.store.ready(),
			);
		}, 400);
	}

	@HostListener('document:dragover', ['$event'])
	protected onWindowDragOver(event: DragEvent): void {
		if (!this.hasFiles(event)) return;

		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = this.canUpload() ? 'copy' : 'none';
		this.dragging.set(this.canUpload());
	}

	@HostListener('document:dragleave', ['$event'])
	protected onWindowDragLeave(event: DragEvent): void {
		if (event.relatedTarget instanceof Node) return;

		this.dragging.set(false);
	}

	@HostListener('document:dragend')
	protected onWindowDragEnd(): void {
		this.dragging.set(false);
	}

	@HostListener('document:drop', ['$event'])
	protected onWindowDrop(event: DragEvent): void {
		if (!this.hasFiles(event)) return;

		event.preventDefault();
		this.dragging.set(false);
		if (!this.canUpload()) return;

		const files = [...(event.dataTransfer?.files ?? [])];
		if (!files.length) return;

		this.selected.set(null);
		this.queueUpload(files);
	}

	protected loadMore(): void {
		if (this.filtering()) {
			this.shown.update((count) => count + 200);
			return;
		}
		if (!this.token() || this.loading() || this.loadingMore()) return;

		void this.reload(false);
	}

	private canUpload(): boolean {
		return this.store.ready() && Boolean(this.store.config()) && !this.settingsOpen();
	}

	private hasFiles(event: DragEvent): boolean {
		const types = event.dataTransfer?.types;
		return Boolean(types && Array.from(types).includes('Files'));
	}

	private queueUpload(files: File[]): void {
		this.uploadFiles.set(files);
		this.uploadBatch.update((value) => value + 1);
		this.uploadOpen.set(true);
	}

	private async refreshStats(
		prefix: string,
		connectionId: string | null,
		ready: boolean,
	): Promise<void> {
		if (!ready || !connectionId) {
			this.folderStats.set(null);
			this.bucketStats.set(null);
			this.statsLoading.set(false);
			this.clearStatsSlow();
			return;
		}

		const id = ++this.statsGeneration;
		this.statsAbort?.abort();
		const abort = new AbortController();
		this.statsAbort = abort;
		this.statsLoading.set(true);
		this.folderStats.set(null);
		this.armStatsSlow(id);

		try {
			const folder = await this.bucket.stats(prefix, abort.signal);
			if (id !== this.statsGeneration || abort.signal.aborted) return;

			this.folderStats.set(folder);
			if (this.bucketStatsFor !== connectionId || !this.bucketStats()) {
				const bucket = await this.bucket.stats('', abort.signal);
				if (id !== this.statsGeneration || abort.signal.aborted) return;

				this.bucketStats.set(bucket);
				this.bucketStatsFor = connectionId;
			}
		} catch {
			if (id !== this.statsGeneration || abort.signal.aborted) return;

			this.folderStats.set(null);
		} finally {
			if (id === this.statsGeneration) {
				this.statsLoading.set(false);
				this.clearStatsSlow();
			}
		}
	}

	private armStatsSlow(id: number): void {
		this.clearStatsSlow();
		this.statsSlowTimer = window.setTimeout(() => {
			if (id === this.statsGeneration) this.statsSlow.set(true);
		}, 10_000);
	}

	protected dismissStatsSlow(): void {
		this.statsSlow.set(false);
	}

	private clearStatsSlow(): void {
		window.clearTimeout(this.statsSlowTimer);
		this.statsSlowTimer = 0;
		this.statsSlow.set(false);
	}

	private async reload(reset: boolean): Promise<void> {
		if (!this.store.ready()) return;
		if (!reset && !this.token()) return;

		const id = ++this.generation;
		this.listAbort?.abort();
		const abort = new AbortController();
		this.listAbort = abort;
		const cfg = this.store.config();
		const prefix = this.prefix();
		const deep = this.searchMode() === 'deep';
		if (!cfg) {
			this.entries.set([]);
			this.token.set(null);
			this.scanned.set(0);
			this.loading.set(false);
			this.loadingMore.set(false);
			this.error.set(null);
			return;
		}

		const query = this.appliedQuery().trim();
		const kind = this.kind();
		const broad = query.length > 0 || kind !== 'all';
		const filter = broad ? { q: query, kind, lang: this.i18n.lang() } : undefined;
		const startToken = reset ? null : this.token();
		if (reset) {
			this.loading.set(true);
			this.loadingMore.set(false);
			this.entries.set([]);
			this.token.set(null);
			this.scanned.set(0);
			this.shown.set(200);
			this.error.set(null);
		} else {
			this.loadingMore.set(true);
			this.error.set(null);
		}

		try {
			let next = startToken;
			let previous = startToken;
			let items = reset ? [] : this.entries();
			let seen = reset ? 0 : this.scanned();
			let pages = 0;
			do {
				const page = await this.bucket.list(
					prefix,
					next,
					!deep,
					broad ? 1000 : 200,
					filter,
					abort.signal,
				);
				if (id !== this.generation) return;

				items = items.concat(page.entries);
				seen += page.scanned ?? page.entries.length;
				previous = next;
				next = page.nextToken;
				pages += 1;
				this.scanned.set(seen);
				if (broad && items.length) this.entries.set(items);
				if (!next || next === previous || (!broad && pages >= 1)) break;
			} while (true);
			if (id !== this.generation) return;

			this.entries.set(items);
			this.token.set(next);
		} catch (error) {
			if (id !== this.generation || isCancel(error)) return;

			this.error.set(classifyS3Error(error));
		} finally {
			if (id === this.generation) {
				this.loading.set(false);
				this.loadingMore.set(false);
			}
		}
	}
}

const updateSeenKey = 'bucket-lens.update';
const viewModeKey = 'bucket-lens.view';
const releaseRoots = [
	'https://github.com/beratkaratas53/bucket-lens/releases',
	'https://github.com/beratkaratas53/bucketlens/releases',
];

type UpdateNotice = {
	latest?: unknown;
	url?: unknown;
	downloadUrl?: unknown;
	fileName?: unknown;
};

function readViewMode(): 'table' | 'cards' {
	return readStorage(viewModeKey) === 'cards' ? 'cards' : 'table';
}

function isReleaseAsset(value: string): boolean {
	try {
		const url = new URL(value);
		const page = `${url.origin}${url.pathname}`.toLowerCase();
		return (
			url.protocol === 'https:' &&
			!url.username &&
			!url.password &&
			releaseRoots.some((root) => page.startsWith(`${root}/download/`))
		);
	} catch {
		return false;
	}
}

function isReleasePage(value: string): boolean {
	try {
		const url = new URL(value);
		const page = `${url.origin}${url.pathname}`.toLowerCase();
		return (
			url.protocol === 'https:' &&
			!url.username &&
			!url.password &&
			releaseRoots.some((root) => page === root || page.startsWith(`${root}/`))
		);
	} catch {
		return false;
	}
}

function isDesktopShell(): boolean {
	const host = location.hostname;
	const local = host === '127.0.0.1' || host === 'localhost';
	return local && new URLSearchParams(location.search).has('desktop');
}
