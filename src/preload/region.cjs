const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('regionBridge', {
  onInit: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('region:init', listener);
    return () => ipcRenderer.removeListener('region:init', listener);
  },
  ready: () => ipcRenderer.send('region:ready'),
  complete: (rect, action) => ipcRenderer.send('region:complete', { rect, action }),
  cancel: () => ipcRenderer.send('region:cancel'),
});
