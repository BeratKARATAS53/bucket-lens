import { Component, computed, effect, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { map } from 'rxjs';
import { I18nService } from '../services/i18n.service';
import { SiteFooter } from '../site/footer';
import { SiteHeader } from '../site/header';
import { SeoService } from '../site/seo';
import { LegalId, legalDocuments } from './documents';

const paths: Record<LegalId, string> = {
	content: '/icerik',
	kvkk: '/kvkk',
	privacy: '/gizlilik',
	terms: '/kosullar',
};

@Component({
	selector: 'app-legal',
	imports: [SiteHeader, SiteFooter],
	templateUrl: './legal.html',
	styleUrl: '../app.css',
})
export class LegalPage {
	private readonly i18n = inject(I18nService);
	private readonly seo = inject(SeoService);
	private readonly id = toSignal(
		inject(ActivatedRoute).data.pipe(map((data) => data['id'] as LegalId)),
		{ requireSync: true },
	);
	protected readonly doc = computed(() => legalDocuments[this.i18n.lang()][this.id()]);

	constructor() {
		effect(() => {
			const page = this.doc();
			this.seo.apply({
				title: `${page.title} | BucketLens`,
				description: page.blocks[0]?.body ?? page.title,
				path: paths[this.id()],
			});
		});
	}
}
