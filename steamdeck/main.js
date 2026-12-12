// Jens Run voor de Steam Deck: een volledig scherm met de echte site erin.
// Zo is de game altijd de nieuwste versie; offline speelt hij uit de cache van de service worker.
const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');

const SITE = 'https://jensrun.timvanbergen.nl/';

app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('ignore-gpu-blocklist');

function maak() {
  const win = new BrowserWindow({
    width: 1280, height: 800, fullscreen: true, autoHideMenuBar: true, backgroundColor: '#000000', title: 'Jens Run',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, backgroundThrottling: false },
  });
  win.setMenu(null);
  win.webContents.setUserAgent(`${win.webContents.getUserAgent()} JensRunDeck/${app.getVersion()}`);
  // links naar buiten (timvanbergen.nl e.d.) niet in de game openen
  win.webContents.setWindowOpenHandler(({ url }) => { if (!process.env.SteamDeck) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(SITE) && !url.startsWith('file:')) e.preventDefault(); });
  win.webContents.on('did-fail-load', (e, code, desc, url, hoofd) => { if (hoofd && code !== -3) win.loadFile(path.join(__dirname, 'offline.html')); });
  // F11 wisselt volledig scherm (handig in de bureaubladmodus)
  win.webContents.on('before-input-event', (e, inp) => { if (inp.type === 'keyDown' && inp.key === 'F11') win.setFullScreen(!win.isFullScreen()); });
  win.loadURL(SITE);
}

// alles wat misgaat komt in log.txt (zie start.sh in steamdeck.sh)
process.on('uncaughtException', (e) => console.error('fout:', e));
app.on('child-process-gone', (e, d) => console.error('proces weg:', d.type, d.reason, d.exitCode));
app.on('render-process-gone', (e, w, d) => console.error('pagina weg:', d.reason, d.exitCode));
console.log('Jens Run', app.getVersion(), 'Electron', process.versions.electron, 'SteamDeck', process.env.SteamDeck || '-');

ipcMain.on('jr-quit', () => app.quit());
ipcMain.on('jr-retry', (e) => e.sender.loadURL(SITE));
app.whenReady().then(maak);
app.on('window-all-closed', () => app.quit());
