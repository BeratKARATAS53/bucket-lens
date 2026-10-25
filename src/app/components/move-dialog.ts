import {
	Component,
	DestroyRef,
	ElementRef,
	HostListener,
	Injector,
	afterNextRender,
	effect,
	inject,
	input,
	output,
	signal,
	untracked,
	viewChild,
} from '@angular/core';
import { moveCode, moveFailure, planMoves } from '../helpers/move';
import { BucketEntry } from '../models/bucket';
import { DEMO_MODE } from '../demo/demo';
import { BucketService } from '../services/bucket.service';
import { DownloadNotice } from '../services/download-notice';
import { I18nService } from '../services/i18n.service';
import { Icon } from './icon';

@Component({
	selector: 'app-move-dialog',
	imports: [Icon],
	templateUrl: './move-dialog.html',
})
export class MoveDialog {
	readonly items = input.required<BucketEntry[]>();
	readonly closed = output<void>();
	readonly finished = output<void>();

	protected readonly demo = inject(DEMO_MODE, { optional: true }) === true;
	protected readonly i18n = inject(I18nService);

	private readonly bucket = inject(BucketService);
	private readonly notice = inject(DownloadNotice);
	private readonly injector = inject(Injector);
	private readonly panel = viewChild<ElementRef<HTMLElement>>('panel');
	private readonly feedback = viewChild<ElementRef<HTMLElement>>('feedback');
	private ticket = 0;
	private jobId: string | null = null;
	private held = false;
	private touched = false;

	protected readonly folder = signal('');
	protected readonly name = signal('');
	protected readonly moving = signal(false);
	protected readonly loaded = signal(0);
	protected readonly total = signal(0);
	protected readonly error = signal<string | null>(null);
	protected readonly exists = signal(false);
	protected readonly done = signal(false);
	protected readonly demoNote = signal(false);

	constructor() {
		const destroyRef = inject(DestroyRef);
		destroyRef.onDestroy(() => this.stop(false));
		afterNextRender(() => this.panel()?.nativeElement.focus());
		effect(() => {
			const items = this.items();
			untracked(() => {
				this.folder.set('');
				this.name.set(items.length === 1 ? items[0].name.replace(/\/$/, '') : '');
				this.clearResult();
				this.touched = false;
			});
		});
	}

	@HostListener('document:keydown.escape')
	protected onEscape(): void {
		this.requestClose();
	}

	protected requestClose(): void {
		if (this.moving()) return;
		if (this.touched) this.finished.emit();
		else this.closed.emit();
	}

	protected single(): boolean {
		return this.items().length === 1;
	}

	protected onFolder(event: Event): void {
		if (!(event.target instanceof HTMLInputElement)) return;

		this.folder.set(event.target.value);
		this.clearResult();
	}

	protected onName(event: Event): void {
		if (!(event.target instanceof HTMLInputElement)) return;

		this.name.set(event.target.value);
		this.clearResult();
	}

	protected submit(event: Event, overwrite = false): void {
		event.preventDefault();
		void this.begin(overwrite);
	}

	protected stopMove(): void {
		this.stop(true);
	}

	protected progressLabel(): string {
		return this.i18n
			.t()
			.moveProgress.replace('{done}', String(this.loaded()))
			.replace('{total}', String(this.total()));
	}

	private async begin(overwrite: boolean): Promise<void> {
		if (this.moving()) return;

		this.clearResult();
		const planned = planMoves(this.items(), this.folder(), this.single() ? this.name() : null);
		if ('error' in planned) {
			const t = this.i18n.t();
			this.error.set(
				planned.error === 'name'
					? t.renameBadName
					: planned.error === 'many'
						? t.moveTooMany
						: t.moveBadPath,
			);
			this.reveal();
			return;
		}
		if (planned.moves.every((item) => item.from === item.to)) {
			this.error.set(this.i18n.t().moveSame);
			this.reveal();
			return;
		}
		if (this.demo) {
			this.demoNote.set(true);
			this.reveal();
			return;
		}

		const ticket = ++this.ticket;
		this.moving.set(true);
		this.loaded.set(0);
		this.total.set(0);
		this.hold(true);
		try {
			const job = await this.bucket.startMove({ moves: planned.moves, overwrite });
			if (ticket !== this.ticket) {
				void this.bucket.cancelMove(job.id).catch(() => undefined);
				return;
			}

			this.jobId = job.id;
			const result = await this.bucket.watchMove(
				job.id,
				(current) => {
					if (ticket !== this.ticket) return;

					this.loaded.set(current.loaded);
					if (current.total > 0) this.total.set(current.total);
					if (current.loaded > 0) this.touched = true;
				},
				() => ticket !== this.ticket,
			);
			if (ticket !== this.ticket || !result) return;

			this.jobId = null;
			this.moving.set(false);
			this.hold(false);
			if (result.status === 'done') {
				this.done.set(true);
				this.touched = true;
				this.reveal();
				return;
			}

			this.fail(result.code);
		} catch (error) {
			if (ticket !== this.ticket) return;

			this.jobId = null;
			this.moving.set(false);
			this.hold(false);
			this.fail(moveCode(error));
		}
	}

	private fail(code: string | null): void {
		if (code === 'DestinationExists') this.exists.set(true);
		else if (code && code !== 'Canceled') this.error.set(moveFailure(code, this.i18n.t()));
		else if (code === 'Canceled') this.error.set(this.i18n.t().moveCanceled);
		if (this.loaded() > 0) this.touched = true;
		if (this.exists() || this.error()) this.reveal();
	}

	private stop(announce: boolean): void {
		const id = this.jobId;
		this.ticket += 1;
		this.jobId = null;
		this.moving.set(false);
		this.hold(false);
		if (id) void this.bucket.cancelMove(id).catch(() => undefined);
		if (!announce) return;

		this.done.set(false);
		this.exists.set(false);
		this.error.set(this.i18n.t().moveCanceled);
		this.reveal();
	}

	private hold(on: boolean): void {
		if (on === this.held) return;

		this.held = on;
		if (on) this.notice.pin();
		else this.notice.unpin();
	}

	private clearResult(): void {
		this.error.set(null);
		this.exists.set(false);
		this.done.set(false);
		this.demoNote.set(false);
	}

	private reveal(): void {
		afterNextRender(
			() => {
				this.feedback()?.nativeElement.scrollIntoView({ block: 'nearest' });
			},
			{ injector: this.injector },
		);
	}
}
