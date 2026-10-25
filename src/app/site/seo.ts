import { DOCUMENT } from '@angular/common';
import { Injectable, inject } from '@angular/core';
import { Meta, Title } from '@angular/platform-browser';
import { siteOrigin } from './origin';

export interface SeoPage {
	title: string;
	description: string;
	path: string;
	image?: string;
	jsonLd?: Record<string, unknown> | null;
}

@Injectable({ providedIn: 'root' })
export class SeoService {
	private readonly document = inject(DOCUMENT);
	private readonly title = inject(Title);
	private readonly meta = inject(Meta);

	apply(page: SeoPage): void {
		const description = page.description.replace(/\s+/g, ' ').trim().slice(0, 200);
		const imagePath = page.image ?? 'preview-tr-light.png';
		const pageUrl = absolute(page.path);
		const imageUrl = absolute(`/${imagePath}`) ?? imagePath;

		this.title.setTitle(page.title);
		this.named('description', description);
		this.named('robots', 'index, follow');
		this.property('og:title', page.title);
		this.property('og:description', description);
		this.property('og:type', 'website');
		this.property('og:image', imageUrl);
		this.named('twitter:card', 'summary_large_image');
		this.named('twitter:title', page.title);
		this.named('twitter:description', description);
		this.named('twitter:image', imageUrl);
		this.link('canonical', pageUrl);
		this.property('og:url', pageUrl ?? '');
		this.jsonLd(page.jsonLd ?? null);
	}

	private named(name: string, content: string): void {
		this.upsert('name', name, content);
	}

	private property(property: string, content: string): void {
		if (!content) {
			this.meta.removeTag(`property="${property}"`);
			return;
		}
		this.upsert('property', property, content);
	}

	private upsert(attr: 'name' | 'property', key: string, content: string): void {
		const selector = `${attr}="${key}"`;
		const tag = { [attr]: key, content };
		if (this.meta.getTag(selector)) this.meta.updateTag(tag, selector);
		else this.meta.addTag(tag);
	}

	private link(rel: string, href: string | null): void {
		const current = this.document.head.querySelector(`link[rel="${rel}"]`);
		if (!href) {
			current?.remove();
			return;
		}
		const link = current ?? this.document.createElement('link');
		link.setAttribute('rel', rel);
		link.setAttribute('href', href);
		this.document.head.appendChild(link);
	}

	private jsonLd(data: Record<string, unknown> | null): void {
		const current = this.document.getElementById('site-jsonld');
		if (!data) {
			current?.remove();
			return;
		}
		const script = current ?? this.document.createElement('script');
		script.id = 'site-jsonld';
		script.setAttribute('type', 'application/ld+json');
		script.textContent = JSON.stringify(data);
		this.document.head.appendChild(script);
	}
}

function absolute(path: string): string | null {
	if (!siteOrigin) return null;
	if (path === '/') return `${siteOrigin}/`;

	return `${siteOrigin}${path}`;
}
