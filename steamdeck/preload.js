const { contextBridge, ipcRenderer } = require('electron');

// De game kijkt hiernaar: controllerbediening aan en een knop om af te sluiten.
contextBridge.exposeInMainWorld('JensRunDesktop', {
  deck: true,
  steamDeck: !!process.env.SteamDeck,
  quit: () => ipcRenderer.send('jr-quit'),
  retry: () => ipcRenderer.send('jr-retry'),
});
