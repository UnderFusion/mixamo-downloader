const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel) {
  return callback => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('api', {
  selectFolder: () => ipcRenderer.invoke('select-folder'),
  startDownload: (opts) => ipcRenderer.invoke('start-download', opts),
  stopDownload: () => ipcRenderer.invoke('stop-download'),
  openFolder: (path) => ipcRenderer.invoke('open-folder', path),
  downloadGifs: (opts) => ipcRenderer.invoke('download-gifs', opts),
  getCharacterId: () => ipcRenderer.invoke('get-character-id'),
  onProgress: subscribe('download-progress'),
  onCharacterDetected: subscribe('character-detected'),
  onUpdate: subscribe('update-state'),
  getUpdateState: () => ipcRenderer.invoke('update-state'),
  checkUpdates: () => ipcRenderer.invoke('check-updates'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  openReleases: () => ipcRenderer.invoke('open-releases'),
});
