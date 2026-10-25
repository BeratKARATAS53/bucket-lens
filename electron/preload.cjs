const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bucketLens', {
	setDownloadLock(locked) {
		ipcRenderer.send('download-lock', Boolean(locked));
	},
	downloadDir() {
		return ipcRenderer.invoke('download-dir-get');
	},
	chooseDownloadDir() {
		return ipcRenderer.invoke('download-dir-choose');
	},
	clearDownloadDir() {
		return ipcRenderer.invoke('download-dir-clear');
	},
	cancelSave() {
		ipcRenderer.send('download-save-cancel');
	},
	trackSave(onProgress) {
		return new Promise((resolve) => {
			let settled = false;
			let timer = setTimeout(() => {
				finish({ state: 'timeout', terminal: true, received: 0, total: 0 });
			}, 8000);
			const finish = (payload) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				ipcRenderer.removeListener('download-save', handler);
				resolve(payload);
			};
			const handler = (_event, payload) => {
				if (!payload || typeof payload !== 'object') return;
				if (!payload.terminal) {
					clearTimeout(timer);
					if (typeof onProgress === 'function') onProgress(payload);
					return;
				}
				if (typeof onProgress === 'function') onProgress(payload);
				finish(payload);
			};
			ipcRenderer.on('download-save', handler);
		});
	},
});
