import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startServer } from '../server/index.mjs';

let downloadDir = null;

let rendererLocked = false;
let diskSaves = 0;
let downloadLocked = false;
let activeDownload = null;

function applyLock(win) {
	downloadLocked = rendererLocked || diskSaves > 0;
	if (win && !win.isDestroyed()) win.setClosable(!downloadLocked);
}

ipcMain.on('download-save-cancel', () => {
	activeDownload?.cancel();
});

ipcMain.on('download-lock', (event, locked) => {
	rendererLocked = Boolean(locked);
	applyLock(BrowserWindow.fromWebContents(event.sender));
});

function watchDiskSave() {
	session.defaultSession.on('will-download', (_event, item, webContents) => {
		const win = BrowserWindow.fromWebContents(webContents);
		const target = saveTarget(item.getFilename());
		if (target) item.setSavePath(target);
		activeDownload = item;
		diskSaves += 1;
		applyLock(win);
		const send = (state, terminal) => {
			if (webContents.isDestroyed()) return;
			webContents.send('download-save', {
				state,
				terminal,
				received: item.getReceivedBytes(),
				total: item.getTotalBytes(),
			});
		};
		item.on('updated', (_event, state) => send(state, false));
		item.once('done', (_event, state) => {
			if (activeDownload === item) activeDownload = null;
			diskSaves = Math.max(0, diskSaves - 1);
			send(state, true);
			applyLock(win);
		});
	});
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	let mainWindow = null;
	let server = null;

	app.on('second-instance', () => {
		if (!mainWindow) return;
		if (mainWindow.isMinimized()) mainWindow.restore();
		mainWindow.focus();
	});

	app.whenReady().then(async () => {
		downloadDir = await readDownloadDir();
		watchDiskSave();
		try {
			const staticRoot = join(app.getAppPath(), 'dist', 'bucket-lens', 'browser');
			server = await startServer({
				port: 0,
				host: '127.0.0.1',
				staticRoot,
				dataDir: app.getPath('userData'),
			});
			const address = server.address();
			mainWindow = new BrowserWindow({
				width: 1280,
				height: 800,
				minWidth: 900,
				minHeight: 640,
				title: 'Bucket Lens',
				autoHideMenuBar: true,
				backgroundColor: '#efeae1',
				icon: join(staticRoot, 'icon.png'),
				webPreferences: {
					preload: join(app.getAppPath(), 'electron', 'preload.cjs'),
					contextIsolation: true,
					nodeIntegration: false,
					sandbox: true,
				},
			});
			mainWindow.on('close', (event) => {
				if (downloadLocked) event.preventDefault();
			});
			mainWindow.webContents.setWindowOpenHandler(({ url }) => {
				if (isReleasePage(url)) void shell.openExternal(url);
				return { action: 'deny' };
			});
			await mainWindow.loadURL(`http://127.0.0.1:${address.port}/app?desktop`);
		} catch (error) {
			dialog.showErrorBox(
				'Bucket Lens',
				error instanceof Error ? error.message : 'The app could not start.',
			);
			app.quit();
		}
	});

	app.on('before-quit', (event) => {
		if (downloadLocked) {
			event.preventDefault();
			return;
		}

		server?.close();
	});

	app.on('window-all-closed', () => {
		app.quit();
	});
}

const releaseRoots = [
	'https://github.com/beratkaratas53/bucket-lens/releases',
	'https://github.com/beratkaratas53/bucketlens/releases',
];

ipcMain.handle('download-dir-get', () => downloadDir);

ipcMain.handle('download-dir-choose', async (event) => {
	const win = BrowserWindow.fromWebContents(event.sender);
	try {
		const options = { properties: ['openDirectory', 'createDirectory'] };
		const result = win
			? await dialog.showOpenDialog(win, options)
			: await dialog.showOpenDialog(options);
		if (result.canceled || !result.filePaths[0]) return downloadDir;

		downloadDir = result.filePaths[0];
		try {
			await writeFile(downloadDirFile(), downloadDir);
		} catch {
			/* The choice still applies until the app quits. */
		}
		return downloadDir;
	} finally {
		if (win && !win.isDestroyed()) win.setEnabled(true);
	}
});

ipcMain.handle('download-dir-clear', async () => {
	downloadDir = null;
	await writeFile(downloadDirFile(), '');
});

function downloadDirFile() {
	return join(app.getPath('userData'), 'download-dir.txt');
}

async function readDownloadDir() {
	try {
		const text = (await readFile(downloadDirFile(), 'utf8')).trim();
		return text && existsSync(text) ? text : null;
	} catch {
		return null;
	}
}

function saveTarget(filename) {
	if (!downloadDir || !existsSync(downloadDir)) return null;

	const clean = safeFileName(filename);
	const dot = clean.lastIndexOf('.');
	const stem = dot > 0 ? clean.slice(0, dot) : clean;
	const ext = dot > 0 ? clean.slice(dot) : '';
	for (let index = 0; index < 1000; index += 1) {
		const name = index === 0 ? clean : `${stem} (${index})${ext}`;
		const target = join(downloadDir, name);
		if (!existsSync(target)) return target;
	}
	return join(downloadDir, `${stem}-${Date.now()}${ext}`);
}

function safeFileName(name) {
	const base = String(name || 'download')
		.split(/[/\\]/)
		.pop();
	const clean = base.replace(/[\u0000-\u001f<>:"|?*]/g, '').trim();
	return clean || 'download';
}

function isReleasePage(value) {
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
