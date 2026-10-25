import { DOCUMENT } from '@angular/common';
import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { readStorage, writeStorage } from '../helpers/browser-storage';
import { Lang, translations } from '../helpers/i18n';

const LANG_KEY = 'bucket-lens.lang';

@Injectable({ providedIn: 'root' })
export class I18nService {
	private readonly document = inject(DOCUMENT);
	readonly lang = signal<Lang>(this.read());
	readonly t = computed(() => translations[this.lang()]);

	constructor() {
		effect(() => {
			const lang = this.lang();
			this.document.documentElement.lang = lang;
			writeStorage(LANG_KEY, lang);
		});
	}

	set(lang: Lang): void {
		this.lang.set(lang);
	}

	private read(): Lang {
		const stored = readStorage(LANG_KEY);
		if (stored === 'tr' || stored === 'en') return stored;

		if (typeof navigator === 'undefined') return 'tr';

		return navigator.language.toLowerCase().startsWith('tr') ? 'tr' : 'en';
	}
}
