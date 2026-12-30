const { app, BrowserWindow, ipcMain, dialog, screen, session, shell } = require('electron');
const path = require('path');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { createJobs } = require('./src/jobs');
const { createUpdates, RELEASES_URL } = require('./src/updates');
// Chromium uppercases Windows drive letters even when Nexus starts us from a lowercase path.
const page = path.join(__dirname, 'src', 'app.html').replace(/^[a-z]:/, drive => drive.toUpperCase());
const pageURL = pathToFileURL(page).href;
const jobs = createJobs(data => send('download-progress', data));

let mainWindow;
let updates;
let closeAfterJob = false;

// Hosts allowed inside the app (Mixamo + Adobe login incl. social sign-in providers).
// Deny unknown navigation and new windows.
const ALLOWED_HOSTS = /(^|\.)(mixamo\.com|adobe\.com|adobelogin\.com|adobe\.io|behance\.net|google\.com|googleusercontent\.com|apple\.com|facebook\.com|live\.com|microsoftonline\.com|microsoft\.com)$/i;
function isAllowedUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && ALLOWED_HOSTS.test(u.hostname);
  } catch { return false; }
}

function resolveOutputDir(dir) {
  const d = (dir || '').trim() || 'Animations';
  return path.resolve(app.isPackaged ? app.getPath('documents') : __dirname, d);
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
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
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

function initialBounds() {
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const width = Math.min(1600, workArea.width);
  const height = Math.min(1000, workArea.height);
  return {
    x: workArea.x + Math.floor((workArea.width - width) / 2),
    y: workArea.y + Math.floor((workArea.height - height) / 2),
    width, height,
    minWidth: Math.min(820, width),
    minHeight: Math.min(610, height),
  };
}

async function launch() {
  const installed = app.isPackaged && process.platform === 'win32';
  updates = createUpdates({
    version: app.getVersion(), updater: installed ? require('electron-updater').autoUpdater : null,
    busy: jobs.busy, notify: state => send('update-state', state),
  });
  watchCharacterRequests();
  const scrollbars = await fs.readFile(path.join(__dirname, 'src', 'scrollbars.css'), 'utf8');
  mainWindow = new BrowserWindow({
    ...initialBounds(),
    autoHideMenuBar: true,
    backgroundColor: '#0d1117',
    title: 'Mixamo Downloader',
    webPreferences: {
      preload: path.join(__dirname, 'src', 'preload.js'),
      webviewTag: true,
      nodeIntegration: false,
      sandbox: true,
      contextIsolation: true,
    }
  });

  const contents = mainWindow.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-attach-webview', (event, prefs, params) => {
    if (params.partition !== 'persist:mixamo' || params.src !== 'https://www.mixamo.com/') {
      event.preventDefault();
      return;
    }
    delete prefs.preload;
    Object.assign(prefs, { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true });
  });
  contents.on('did-attach-webview', (_event, guest) => {
    guest.on('dom-ready', () => {
      if (!guest.getURL().startsWith('https://www.mixamo.com/')) return;
      guest.insertCSS(scrollbars).catch(() => { /* The guest may have navigated away. */ });
    });
  });
  mainWindow.on('close', event => {
    if (!jobs.busy()) return;
    event.preventDefault();
    closeAfterJob = true;
    jobs.stop();
  });
  await mainWindow.loadFile(page);
  if (installed) setTimeout(updates.check, 8000).unref();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });
  app.whenReady().then(launch).catch(error => {
    dialog.showErrorBox('Unable to start Mixamo Downloader', error.message);
    app.quit();
  });
}

// Keep login popups and their descendants in the isolated guest session.
app.on('web-contents-created', (_e, contents) => {
  if (contents.session !== session.fromPartition('persist:mixamo')) return;
  const block = (event, url) => { if (!isAllowedUrl(url)) event.preventDefault(); };
  contents.on('will-navigate', block);
  contents.on('will-redirect', (event, url, _inPlace, mainFrame) => {
    if (mainFrame) block(event, url);
  });
  contents.setWindowOpenHandler(({ url }) => isAllowedUrl(url)
    ? { action: 'allow', overrideBrowserWindowOptions: {
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
      } }
    : { action: 'deny' });
});

app.on('window-all-closed', () => app.quit());

// ── IPC Handlers ────────────────────────────────────────────────────

function handle(channel, action) {
  ipcMain.handle(channel, (event, ...args) => {
    if (event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame ||
        event.senderFrame.url !== pageURL) throw new Error('Untrusted app frame.');
    return action(...args);
  });
}

handle('select-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select animations folder',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: resolveOutputDir('Animations')
  });
  return result.canceled ? null : (result.filePaths[0] || null);
});

handle('get-character-id', () => lastCharacterId);

// Shared runner: only one download/GIF job at a time
async function runJob(gifs, opts) {
  if (updates.get().phase === 'installing') return { ok: false, error: 'Installing an update.' };
  if (typeof opts?.token !== 'string' || !opts.token.trim()) return { ok: false, error: 'Sign in to Mixamo first.' };
  try {
    return await jobs.start(gifs, {
      bearer: opts.token,
      characterId: opts.characterId,
      outputDir: resolveOutputDir(opts.outputDir),
      forceRefresh: !!opts.forceRefresh,
      rigBones: opts.rigBones,
      dataDir: app.isPackaged ? app.getPath('userData') : __dirname,
    });
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    if (closeAfterJob && !jobs.busy()) mainWindow.close();
  }
}

handle('start-download', opts => runJob(false, opts));
handle('download-gifs', opts => runJob(true, opts));

handle('stop-download', () => {
  jobs.stop();
  return true;
});

handle('open-folder', async folderPath => {
  const absPath = resolveOutputDir(folderPath);
  if (!(await fs.stat(absPath).catch(() => null))?.isDirectory()) return 'Folder does not exist yet.';
  return shell.openPath(absPath);
});

handle('update-state', () => updates.get());
handle('check-updates', () => updates.check());
handle('download-update', () => updates.download());
handle('install-update', () => updates.install());
handle('open-releases', () => shell.openExternal(RELEASES_URL));
