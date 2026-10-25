import { readFileSync, rmSync, writeFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/app/site/origin.ts', import.meta.url), 'utf8');
const match = source.match(/export const siteOrigin = '([^']*)'/);
if (!match) throw new Error('siteOrigin is missing from src/app/site/origin.ts');

const origin = match[1];
const pages = ['/', '/icerik', '/kvkk', '/gizlilik', '/kosullar'];
const robots = [
	'User-agent: *',
	'Allow: /',
	'Disallow: /app',
	'Disallow: /demo',
	...(origin ? ['', `Sitemap: ${origin}/sitemap.xml`] : []),
	'',
].join('\n');

writeFileSync(new URL('../public/robots.txt', import.meta.url), robots);

const sitemap = new URL('../public/sitemap.xml', import.meta.url);
if (!origin) {
	rmSync(sitemap, { force: true });
	console.warn('siteOrigin is empty; sitemap.xml was not written.');
	process.exit(0);
}

const urls = pages.map((path) => `  <url>\n    <loc>${origin}${path}</loc>\n  </url>`).join('\n');
writeFileSync(
	new URL('../public/sitemap.xml', import.meta.url),
	`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
);
