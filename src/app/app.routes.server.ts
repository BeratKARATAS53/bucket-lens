import { RenderMode, ServerRoute } from '@angular/ssr';

export const serverRoutes: ServerRoute[] = [
	{ path: '', renderMode: RenderMode.Prerender },
	{ path: 'icerik', renderMode: RenderMode.Prerender },
	{ path: 'kvkk', renderMode: RenderMode.Prerender },
	{ path: 'gizlilik', renderMode: RenderMode.Prerender },
	{ path: 'kosullar', renderMode: RenderMode.Prerender },
	{ path: '**', renderMode: RenderMode.Client },
];
