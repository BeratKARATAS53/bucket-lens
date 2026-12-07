import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const releaseApi = 'https://api.github.com/repos/BeratKARATAS53/bucket-lens/releases/latest';
const releaseRoots = [
	'https://github.com/beratkaratas53/bucket-lens/releases',
	'https://github.com/beratkaratas53/bucketlens/releases',
];

export function readAppVersion() {
	const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
	const parsed = JSON.parse(readFileSync(file, 'utf8'));
	return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
}

export async function lookupGitHubRelease(signal) {
	const response = await fetch(releaseApi, {
		headers: {
			Accept: 'application/vnd.github+json',
			'User-Agent': 'bucket-lens',
		},
		signal,
	});
	if (!response.ok) return null;

	const body = await response.json();
	return {
		version: typeof body.tag_name === 'string' ? body.tag_name : '',
		url: typeof body.html_url === 'string' ? body.html_url : '',
		assets: Array.isArray(body.assets) ? body.assets : [],
	};
}

export async function checkForUpdate(current, lookup) {
	try {
		const latest = await lookup(AbortSignal.timeout(8000));
		return describeRelease(current, latest);
	} catch {
		return quiet(current);
	}
}

export function describeRelease(current, latest, options = {}) {
	const version = normalizeVersion(latest?.version);
	const url = releasePage(latest?.url);
	if (!version || !url || !isNewer(version, current)) return quiet(current);

	const installer = pickInstaller(latest?.assets, options.platform, options.debian);
	return {
		current,
		latest: version,
		url,
		downloadUrl: installer?.url ?? null,
		fileName: installer?.name ?? null,
	};
}

export function pickInstaller(assets, platform = process.platform, debian = isDebian()) {
	if (!Array.isArray(assets)) return null;

	const files = [];
	for (const asset of assets) {
		const name = typeof asset?.name === 'string' ? asset.name : '';
		const url = assetUrl(asset);
		if (!name || !url) continue;

		files.push({ name, url });
	}
	if (platform === 'win32') return files.find((item) => /windows-x64\.exe$/i.test(item.name)) ?? null;
	if (platform === 'linux') {
		const deb = files.find((item) => /linux-amd64\.deb$/i.test(item.name));
		const appImage = files.find((item) => /linux-x64\.appimage$/i.test(item.name));
		return debian ? (deb ?? appImage ?? null) : (appImage ?? deb ?? null);
	}

	return null;
}

export function isNewer(latest, current) {
	const next = versionParts(latest);
	const now = versionParts(current);
	if (!next || !now) return false;

	for (let index = 0; index < 3; index += 1) {
		if (next[index] !== now[index]) return next[index] > now[index];
	}
	return false;
}

export function isReleaseAsset(value) {
	if (typeof value !== 'string') return false;

	let url;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.protocol !== 'https:' || url.username || url.password) return false;

	const page = `${url.origin}${url.pathname}`.toLowerCase();
	return releaseRoots.some((root) => page.startsWith(`${root}/download/`));
}

function quiet(current) {
	return { current, latest: null, url: null, downloadUrl: null, fileName: null };
}

function assetUrl(asset) {
	const url = typeof asset?.browser_download_url === 'string' ? asset.browser_download_url : '';
	return isReleaseAsset(url) ? url : null;
}

function isDebian() {
	return existsSync('/etc/debian_version');
}

function normalizeVersion(value) {
	const parts = versionParts(value);
	return parts ? parts.join('.') : null;
}

function versionParts(value) {
	if (typeof value !== 'string') return null;

	const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
	if (!match) return null;

	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function releasePage(value) {
	if (typeof value !== 'string') return null;

	let url;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' || url.username || url.password) return null;

	const page = `${url.origin}${url.pathname}`.toLowerCase();
	const allowed = releaseRoots.some((root) => page === root || page.startsWith(`${root}/`));
	if (!allowed) return null;

	return url.origin + url.pathname;
}
