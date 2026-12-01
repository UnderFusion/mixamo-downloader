const { app, BrowserWindow, ipcMain, dialog, session, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { downloadAll, downloadAllGifs } = require('./src/downloader.js');

let mainWindow;
let abortController = null;
let running = false;

// Hosts allowed inside the app (Mixamo + Adobe login incl. social sign-in providers).
// Everything else opens in the system browser.
const ALLOWED_HOSTS = /(^|\.)(mixamo\.com|adobe\.com|adobelogin\.com|adobe\.io|behance\.net|google\.com|googleusercontent\.com|apple\.com|facebook\.com|live\.com|microsoftonline\.com|microsoft\.com)$/i;
function isAllowedUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && ALLOWED_HOSTS.test(u.hostname);
  } catch { return false; }
}

// Default output folder lives next to the app (same as the "Animations" placeholder in the UI)
function resolveOutputDir(dir) {
  const d = (dir || '').trim() || 'Animations';
  return path.isAbsolute(d) ? d : path.join(__dirname, d);
}

function send(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
}

// ── Character ID auto-detection ─────────────────────────────────────
// The Mixamo web app calls /api/v1/products/{id}?character_id=<uuid> and
// /api/v1/characters/<uuid>/... for whichever character the user has loaded.
// Watching those requests is the only reliable way to learn the user's own
// character ID (exporting with someone else's ID returns 404 — issue #1).
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CHAR_PATTERNS = [
  new RegExp(`[?&]character_id=(${UUID})`, 'i'),
  new RegExp(`/api/v1/characters/(${UUID})(?:/|$|\\?)`, 'i'),
];
let lastCharacterId = null;

function watchCharacterRequests() {
  const ses = session.fromPartition('persist:mixamo');
  ses.webRequest.onCompleted({ urls: ['https://www.mixamo.com/api/*'] }, (details) => {
    if (details.statusCode < 200 || details.statusCode >= 300) return;
    for (const re of CHAR_PATTERNS) {
      const m = details.url.match(re);
      if (m && m[1].toLowerCase() !== lastCharacterId) {
        lastCharacterId = m[1].toLowerCase();
        send('character-detected', lastCharacterId);
        break;
      }
    }
  });
}

app.whenReady().then(() => {
  mainWindow = new BrowserWindow({
    width: 1300,
    height: 900,
    title: 'Mixamo Downloader',
    webPreferences: {
      preload: path.join(__dirname, 'src', 'preload.js'),
      webviewTag: true,
      nodeIntegration: false,
      contextIsolation: true,
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'app.html'));
  watchCharacterRequests();

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedUrl(url)) return { action: 'allow' };
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
});

// Harden the embedded <webview>: popups only for Mixamo/Adobe (login), the rest goes to the system browser
app.on('web-contents-created', (_e, contents) => {
  if (contents.getType() !== 'webview') return;
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedUrl(url)) return { action: 'allow' };
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
});

app.on('window-all-closed', () => app.quit());

// ── IPC Handlers ────────────────────────────────────────────────────

ipcMain.handle('select-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select animations folder',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: resolveOutputDir('Animations')
  });
  return result.canceled ? null : (result.filePaths[0] || null);
});

ipcMain.handle('get-character-id', () => lastCharacterId);

// Shared runner: only one download/GIF job at a time
async function runJob(fn, opts) {
  if (running) return { ok: false, error: 'A download is already running.' };
  running = true;
  abortController = new AbortController();
  try {
    const stats = await fn({
      bearer: opts.token,
      characterId: opts.characterId,
      outputDir: resolveOutputDir(opts.outputDir),
      forceRefresh: !!opts.forceRefresh,
      rigBones: parseInt(opts.rigBones, 10) || 65,
      abortSignal: abortController.signal,
      onProgress: (data) => send('download-progress', data),
    });
    return { ok: true, stats, aborted: abortController.signal.aborted };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    running = false;
    abortController = null;
  }
}

ipcMain.handle('start-download', (_e, opts) => runJob(downloadAll, opts || {}));
ipcMain.handle('download-gifs', (_e, opts) => runJob(downloadAllGifs, opts || {}));

ipcMain.handle('stop-download', () => {
  if (abortController) abortController.abort();
  return true;
});

ipcMain.handle('open-folder', async (_e, folderPath) => {
  const absPath = resolveOutputDir(folderPath);
  if (!fs.existsSync(absPath)) return 'Folder does not exist yet.';
  return shell.openPath(absPath);
});
