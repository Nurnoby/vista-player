import { app, BrowserWindow, dialog, Menu, session, shell } from 'electron';
import path from 'node:path';
import { existsSync } from 'node:fs';
import updater from 'electron-updater';
import { server } from './server.js';

// Fixed port: saved playlists and favorites belong to this exact address
const PORT = Number(process.env.IPTV_PORT) || 47420;
const HOME = `http://localhost:${PORT}/`;
let win;

// Keep the folder used before the app was renamed, so saved servers survive the update
if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', path.join(app.getPath('appData'), 'IPTV Player'));
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

/** Checks for a new version at start and every few hours, and downloads it in the background. */
function startUpdates() {
  const { autoUpdater } = updater;
  if (process.env.VISTA_UPDATE_URL) autoUpdater.setFeedURL({ provider: 'generic', url: process.env.VISTA_UPDATE_URL });
  // The address is written into the package by the build ("publish" in package.json)
  else if (!app.isPackaged || !existsSync(path.join(process.resourcesPath, 'app-update.yml'))) return;
  autoUpdater.on('error', e => console.error('Update check failed:', e.message));
  autoUpdater.on('update-downloaded', async ({ version }) => {
    console.log('Update downloaded:', version);
    if (!win || win.isFullScreen()) return; // never interrupt a film; it installs when the app closes
    const { response } = await dialog.showMessageBox(win, { type: 'info', title: 'VISTA', message: `VISTA ${version} is ready`,
      detail: 'Restart now to use it, or keep watching. It installs by itself when you close the app.', buttons: ['Restart now', 'Later'], defaultId: 1, cancelId: 1 });
    if (response === 0) autoUpdater.quitAndInstall(true, true);
  });
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, 6 * 3600e3);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360, height: 850, minWidth: 420, minHeight: 560,
    backgroundColor: '#04080d', autoHideMenuBar: true, title: 'VISTA',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(HOME)) e.preventDefault(); });
  win.on('closed', () => { win = null; });
  win.loadURL(HOME);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    const allowed = ['fullscreen', 'clipboard-sanitized-write'];
    session.defaultSession.setPermissionRequestHandler((_, name, done) => done(allowed.includes(name)));
    server.on('error', e => {
      dialog.showErrorBox('VISTA could not start',
        e.code === 'EADDRINUSE' ? `Another program is using port ${PORT}. Close it and try again.` : e.message);
      app.quit();
    });
    server.listen(PORT, '127.0.0.1', () => { createWindow(); startUpdates(); });
  });
}
