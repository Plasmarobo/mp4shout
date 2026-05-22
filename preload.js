const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
    pickVideo: () => ipcRenderer.invoke('pick-video'),
    probe: (file) => ipcRenderer.invoke('probe', file),
    analyzeLoudness: (file, sampleRate) => ipcRenderer.invoke('analyze-loudness', file, sampleRate),
    confirmOverwrite: (file) => ipcRenderer.invoke('confirm-overwrite', file),
    pickSaveTarget: (suggestedName) => ipcRenderer.invoke('pick-save-target', suggestedName),
    exportFile: (opts) => ipcRenderer.invoke('export', opts),
    onExportProgress: (cb) => {
        const listener = (_e, p) => cb(p);
        ipcRenderer.on('export-progress', listener);
        return () => ipcRenderer.removeListener('export-progress', listener);
    },
});
