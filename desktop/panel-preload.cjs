const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("majsoulDesktop", {
  switchRegion: (url) => ipcRenderer.invoke("desktop:switch-region", url),
  reloadGame: () => ipcRenderer.invoke("desktop:reload-game"),
  resyncGame: () => ipcRenderer.invoke("desktop:resync-game"),
  togglePanel: () => ipcRenderer.invoke("desktop:toggle-panel"),
});
