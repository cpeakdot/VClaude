const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vclaude', {
  onSnapshot: cb => ipcRenderer.on('snapshot', (_e, snap) => cb(snap)),
  getUi: () => ipcRenderer.invoke('get-ui'),
  onUi: cb => ipcRenderer.on('ui', (_e, ui) => cb(ui)),
  resize: (width, height) => ipcRenderer.send('resize', { width, height }),
  setPinned: on => ipcRenderer.send('set-pinned', on),
  setClickThrough: on => ipcRenderer.send('set-click-through', on),
  setLevel: level => ipcRenderer.send('set-level', level)
});
