// The only desktop functions the page can reach. index.html uses window.ghostDesktop.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ghostDesktop', {
  minimize: () => ipcRenderer.send('minimize-hud'),
  close: () => ipcRenderer.send('close-hud'),
  editApiKeys: () => ipcRenderer.send('edit-api-keys'),
  onApiKeysChanged: (callback) => { ipcRenderer.on('api-keys-changed', () => callback()); },
});
