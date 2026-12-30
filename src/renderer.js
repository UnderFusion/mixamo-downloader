'use strict';

// Renderer for app.html. All privileged work goes through window.api (preload.js);
// no Node or remote code runs in this context.

// ── DOM references ──────────────────────────────────────────
const byId = (id) => document.getElementById(id);

const webview = byId('mixamo');
const urlBar = byId('urlBar');
const statusDot = byId('statusDot');
const statusText = byId('statusText');
const btnDownload = byId('btnDownload');
const btnRefreshList = byId('btnRefreshList');
const btnStop = byId('btnStop');
const btnDownloadGifs = byId('btnDownloadGifs');
const btnFolder = byId('btnFolder');
const btnOpenFolder = byId('btnOpenFolder');
const btnBack = byId('btnBack');
const btnForward = byId('btnForward');
const btnRefresh = byId('btnRefresh');
const outputDirInput = byId('outputDir');
const characterIdInput = byId('characterId');
const characterHint = byId('characterHint');
const rigBonesInput = byId('rigBones');
const rigBonesCustomInput = byId('rigBonesCustom');
const progressBarBg = byId('progressBarBg');
const progressBarFill = byId('progressBarFill');
const statsGrid = byId('statsGrid');
const statDownloadedEl = byId('statDownloaded');
const statFailedEl = byId('statFailed');
const statExistsEl = byId('statExists');
const statPacksEl = byId('statPacks');
const statTotalEl = byId('statTotal');
const logArea = byId('logArea');

// ── Constants ───────────────────────────────────────────────
const MIXAMO_HOST = 'www.mixamo.com';

const TOKEN_POLL_FAST_MS = 3000;   // not logged in yet / not on mixamo.com
const TOKEN_POLL_SLOW_MS = 15000;  // already logged in

const MIN_RIG_BONES = 1;
const MAX_RIG_BONES = 999;

const MAX_LOG_LINES = 400;
const REFRESH_LABEL = '\u21bb Refresh animation list'; // ↻ Refresh animation list
const REFRESH_LABEL_ARMED = '\u2713 List will be refreshed'; // ✓ List will be refreshed

// ── State ───────────────────────────────────────────────────
let currentToken = null;
let isDownloading = false;
let selectedFolder = null;
let forceRefreshNext = false;

const stats = { downloaded: 0, failed: 0, packs: 0, exists: 0, total: 0 };
let serverPackCount = false; // statsUpdate from main reports packs itself

// ── Helpers ─────────────────────────────────────────────────
function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function errorMessage(err) {
  if (!err) return 'Unknown error';
  return err.message || String(err);
}

function safeWebviewUrl() {
  try { return webview.getURL() || ''; } catch { return ''; }
}

function isOnMixamo(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === MIXAMO_HOST;
  } catch {
    return false;
  }
}

// ── Log (bounded + batched per animation frame) ─────────────
const logQueue = [];
let logFlushHandle = null;
let logFlushScheduled = false;

function addLog(msg, cls = '') {
  logQueue.push({ msg: String(msg), cls });
  // Bound the pending queue too, so a burst cannot grow memory while rAF is paused.
  if (logQueue.length > MAX_LOG_LINES) logQueue.splice(0, logQueue.length - MAX_LOG_LINES);
  if (!logFlushScheduled) {
    logFlushScheduled = true;
    logFlushHandle = requestAnimationFrame(flushLog);
  }
}

function flushLog() {
  logFlushScheduled = false;
  logFlushHandle = null;
  if (logQueue.length === 0) return;

  const nearBottom = logArea.scrollHeight - logArea.scrollTop - logArea.clientHeight < 24;
  const batch = logQueue.splice(0, logQueue.length);
  const frag = document.createDocumentFragment();
  for (const entry of batch) {
    const line = document.createElement('div');
    line.className = entry.cls ? 'log-line ' + entry.cls : 'log-line';
    line.textContent = entry.msg;
    frag.appendChild(line);
  }
  logArea.appendChild(frag);

  // Drop the oldest lines so a long run keeps a bounded DOM.
  let excess = logArea.childElementCount - MAX_LOG_LINES;
  while (excess-- > 0 && logArea.firstElementChild) {
    logArea.removeChild(logArea.firstElementChild);
  }
  if (nearBottom) logArea.scrollTop = logArea.scrollHeight;
}

function clearLog() {
  logQueue.length = 0;
  logArea.replaceChildren();
}

// ── Status / controls ───────────────────────────────────────
function setIdleStatus(text) {
  const ok = !!currentToken;
  statusDot.className = ok ? 'dot ok' : 'dot';
  statusText.textContent = text || (ok ? 'Logged in' : 'Not logged in');
}

// Single place that derives every control's visibility/enabled state.
function refreshControls() {
  const loggedIn = !!currentToken;
  const running = isDownloading;

  btnDownload.classList.toggle('hidden', running);
  btnRefreshList.classList.toggle('hidden', running);
  btnDownloadGifs.classList.toggle('hidden', running || !loggedIn);
  btnStop.classList.toggle('hidden', !running);

  btnDownload.disabled = !loggedIn || running;
  btnRefreshList.disabled = !loggedIn || running;
  btnDownloadGifs.disabled = !loggedIn || running;

  // Freeze every settings input while a job runs.
  characterIdInput.disabled = running;
  rigBonesInput.disabled = running;
  rigBonesCustomInput.disabled = running;
  btnFolder.disabled = running;
}

function setRunningUI(running) {
  isDownloading = running;
  if (running) {
    btnStop.disabled = false;
    btnStop.textContent = 'Stop';
    progressBarBg.classList.remove('hidden');
    statsGrid.classList.remove('hidden');
    btnOpenFolder.classList.remove('hidden');
    lastProgressKey = '';
    progressBarFill.style.width = '0%';
  }
  refreshControls();
}

// ── Navigation ──────────────────────────────────────────────
btnBack.addEventListener('click', () => {
  try {
    if (webview.canGoBack && webview.canGoBack()) webview.goBack();
  } catch (err) {
    addLog('Cannot go back: ' + errorMessage(err), 'skip');
  }
});

btnForward.addEventListener('click', () => {
  try {
    if (webview.canGoForward && webview.canGoForward()) webview.goForward();
  } catch (err) {
    addLog('Cannot go forward: ' + errorMessage(err), 'skip');
  }
});

btnRefresh.addEventListener('click', () => {
  try { webview.reload(); } catch (err) { addLog('Reload failed: ' + errorMessage(err), 'err'); }
});

function setUrlBar(url) {
  if (!url) return;
  urlBar.textContent = url;
  urlBar.title = url;
}

webview.addEventListener('did-navigate', (e) => {
  setUrlBar(e.url);
  scheduleTokenCheck(0);
});
webview.addEventListener('did-navigate-in-page', (e) => {
  if (e.isMainFrame === false) return;
  setUrlBar(e.url);
  scheduleTokenCheck(0);
});

// ── Webview error handling ──────────────────────────────────
webview.addEventListener('did-fail-load', (e) => {
  if (e.isMainFrame === false) return;       // ignore sub-frame / ad failures
  if (e.errorCode === -3) return;            // ERR_ABORTED (user navigated away)
  applyToken(null);
  const target = 'Mixamo';
  addLog(`Failed to load ${target} (${e.errorDescription || 'error ' + e.errorCode}).`, 'err');
  if (!isDownloading) setIdleStatus('Page failed to load');
  scheduleTokenCheck(TOKEN_POLL_FAST_MS);
});

webview.addEventListener('render-process-gone', (e) => {
  applyToken(null);
  addLog(`Mixamo page stopped (${e.reason || 'crashed'}).`, 'err');
  if (isDownloading) return; // never reload the guest out from under a running job
  setIdleStatus('Page crashed');
  try { webview.reload(); } catch { /* ignore */ }
});

webview.addEventListener('destroyed', () => {
  stopTokenPolling();
});

// ── Token detection ─────────────────────────────────────────
// Polls with a chained timeout (never setInterval), never overlaps a check,
// and only reads localStorage while the guest is on https://www.mixamo.com.
let tokenTimer = null;
let tokenCheckInFlight = false;
let tokenPollingStopped = false;

function stopTokenPolling() {
  tokenPollingStopped = true;
  if (tokenTimer !== null) {
    clearTimeout(tokenTimer);
    tokenTimer = null;
  }
}

function scheduleTokenCheck(delay) {
  if (tokenPollingStopped) return;
  if (tokenTimer !== null) clearTimeout(tokenTimer);
  tokenTimer = setTimeout(() => {
    tokenTimer = null;
    runTokenCheck();
  }, delay);
}

function startTokenPolling() {
  tokenPollingStopped = false;
  scheduleTokenCheck(0); // check immediately, then adaptively
}

async function runTokenCheck() {
  if (tokenPollingStopped || tokenCheckInFlight) return;
  tokenCheckInFlight = true;
  let delay = TOKEN_POLL_FAST_MS;
  try {
    const url = safeWebviewUrl();
    if (!isOnMixamo(url)) {
      applyToken(null);
      // Login pages and other providers are left alone; only mixamo.com is read.
      delay = TOKEN_POLL_FAST_MS;
    } else {
      const token = await webview.executeJavaScript(
        'location.origin === "https://www.mixamo.com" && localStorage.getItem("access_token") || ""',
        false
      );
      const valid = typeof token === 'string' && token.length > 20;
      applyToken(valid ? token : null);
      delay = valid ? TOKEN_POLL_SLOW_MS : TOKEN_POLL_FAST_MS;
    }
  } catch {
    // Webview not ready yet, or it navigated away mid-check; retry later.
    delay = TOKEN_POLL_FAST_MS;
  } finally {
    tokenCheckInFlight = false;
    scheduleTokenCheck(delay);
  }
}

function applyToken(token) {
  if (currentToken === token) return;
  const hadToken = !!currentToken;
  currentToken = token;

  if (token) {
    if (!isDownloading) statusText.textContent = 'Logged in';
    statusDot.className = isDownloading ? 'dot working' : 'dot ok';
    if (!hadToken) addLog('Logged in to Mixamo.', 'ok');
  } else {
    if (!isDownloading) {
      statusDot.className = 'dot';
      statusText.textContent = 'Not logged in';
    }
    if (hadToken) {
      addLog('Logged out of Mixamo — sign in again to download.', 'skip');
      forceRefreshNext = false;
      btnRefreshList.textContent = REFRESH_LABEL;
    }
  }
  refreshControls();
}

webview.addEventListener('dom-ready', () => {
  startTokenPolling();
});

// ── Character ID ────────────────────────────────────────────
// Main process watches the Mixamo panel's API requests and reports the
// character currently loaded there. Exporting with a character that is
// not in your account fails with 404 (issue #1).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let characterManuallyEdited = false;

function setCharacterHint(text, cls = '') {
  characterHint.textContent = text;
  characterHint.className = 'field-hint' + (cls ? ' ' + cls : '');
}

function validateCharacterInput() {
  const v = characterIdInput.value.trim();
  const bad = v !== '' && !UUID_RE.test(v);
  characterIdInput.classList.toggle('invalid', bad);
  return !bad;
}

function applyDetectedCharacter(id) {
  if (!id || !UUID_RE.test(id) || isDownloading) return;
  if (characterManuallyEdited && characterIdInput.value.trim()) return;
  if (characterIdInput.value.trim().toLowerCase() === id.toLowerCase()) return;
  characterIdInput.value = id;
  localStorage.setItem('characterId', id);
  validateCharacterInput();
  setCharacterHint('Detected from the character loaded in Mixamo.', 'ok');
}

characterIdInput.value = localStorage.getItem('characterId') || '';
validateCharacterInput();
characterIdInput.addEventListener('input', () => {
  characterManuallyEdited = true;
  if (validateCharacterInput()) localStorage.setItem('characterId', characterIdInput.value.trim());
});

window.api.onCharacterDetected(applyDetectedCharacter);
Promise.resolve(window.api.getCharacterId())
  .then(applyDetectedCharacter)
  .catch(() => { /* no character detected yet */ });

function readCharacterId() {
  if (!validateCharacterInput()) {
    addLog('Character ID is not a valid UUID — fix it or leave it empty for auto-detection.', 'err');
    return null;
  }
  return characterIdInput.value.trim();
}

// ── Rig bones ───────────────────────────────────────────────
function validateRigBones() {
  if (rigBonesInput.value !== 'custom') {
    rigBonesCustomInput.classList.remove('invalid');
    const n = parseInt(rigBonesInput.value, 10);
    if (!Number.isInteger(n) || n < MIN_RIG_BONES || n > MAX_RIG_BONES) {
      return { ok: false, error: 'Invalid rig type — pick one of the listed skeletons.' };
    }
    return { ok: true, value: n };
  }
  const n = Number(rigBonesCustomInput.value);
  const valid = Number.isInteger(n) && n >= MIN_RIG_BONES && n <= MAX_RIG_BONES;
  rigBonesCustomInput.classList.toggle('invalid', !valid);
  return valid
    ? { ok: true, value: n }
    : { ok: false, error: `Custom rig must be a whole number from ${MIN_RIG_BONES} to ${MAX_RIG_BONES}.` };
}

rigBonesInput.addEventListener('change', () => {
  rigBonesCustomInput.classList.toggle('hidden', rigBonesInput.value !== 'custom');
  validateRigBones();
});

rigBonesCustomInput.addEventListener('input', validateRigBones);

// ── Folder selection ────────────────────────────────────────
btnFolder.addEventListener('click', async () => {
  try {
    const folder = await window.api.selectFolder();
    if (folder) {
      selectedFolder = folder;
      outputDirInput.value = folder;
      localStorage.setItem('outputDir', folder);
    }
  } catch (err) {
    addLog('Folder selection failed: ' + errorMessage(err), 'err');
  }
});

if (localStorage.getItem('outputDir')) {
  selectedFolder = localStorage.getItem('outputDir');
  outputDirInput.value = selectedFolder;
}

btnOpenFolder.addEventListener('click', async () => {
  const dir = selectedFolder || outputDirInput.value;
  if (!dir) return;
  try {
    const err = await window.api.openFolder(dir);
    if (err) addLog(err, 'skip');
  } catch (err) {
    addLog('Could not open folder: ' + errorMessage(err), 'err');
  }
});

// ── Stats ───────────────────────────────────────────────────
function updateStats() {
  statDownloadedEl.textContent = stats.downloaded;
  statFailedEl.textContent = stats.failed;
  statExistsEl.textContent = stats.exists;
  statPacksEl.textContent = stats.packs;
  statTotalEl.textContent = stats.total;
}

function resetStats() {
  stats.downloaded = 0;
  stats.failed = 0;
  stats.packs = 0;
  stats.exists = 0;
  stats.total = 0;
  serverPackCount = false;
  updateStats();
}

let lastProgressKey = '';
function setProgress(current, total) {
  if (!Number.isFinite(current) || !Number.isFinite(total) || total <= 0) return;
  const pct = Math.max(0, Math.min(100, (current / total) * 100));
  const key = pct.toFixed(1);
  if (key === lastProgressKey) return;
  lastProgressKey = key;
  progressBarFill.style.width = key + '%';
}

// ── Refresh list (applies to the next FBX run only) ─────────
btnRefreshList.addEventListener('click', () => {
  if (isDownloading) return;
  forceRefreshNext = true;
  addLog('Next animation download will fetch a fresh animation list.', 'info');
  btnRefreshList.textContent = REFRESH_LABEL_ARMED;
});

// ── Jobs ────────────────────────────────────────────────────
async function runJob(kind) {
  if (isDownloading) return; // a job that is still resolving owns the UI
  if (!currentToken) {
    addLog('No token — please log in to Mixamo!', 'err');
    return;
  }
  const characterId = readCharacterId();
  if (characterId === null) return;

  const rig = validateRigBones();
  if (!rig.ok) {
    addLog(rig.error, 'err');
    if (rigBonesInput.value === 'custom') rigBonesCustomInput.focus();
    return;
  }

  const isGifs = kind === 'gifs';
  const outputDir = selectedFolder || outputDirInput.value;

  clearLog();
  resetStats();
  setRunningUI(true);
  statusDot.className = 'dot working';
  statusText.textContent = isGifs ? 'GIFs...' : 'Downloading...';

  if (isGifs) {
    addLog('Downloading / fixing GIFs...', 'info');
    addLog('Packs: fetching individual thumbnails per animation', 'info');
  } else {
    addLog('Starting download...', 'info');
    addLog(`Character: ${characterId || '(auto — primary character)'}`, 'info');
    addLog(`Folder: ${outputDir}`, 'info');
    const rigLabel = rigBonesInput.value === 'custom'
      ? `Rig: Custom (${rig.value} bones)`
      : `Rig: ${rigBonesInput.options[rigBonesInput.selectedIndex]?.text || rig.value + ' bones'}`;
    addLog(rigLabel, 'info');
  }

  const opts = { token: currentToken, characterId, outputDir, rigBones: rig.value };
  let outcomeText = '';
  let failed = false;

  try {
    const result = isGifs
      ? await window.api.downloadGifs(opts)
      : await window.api.startDownload({ ...opts, forceRefresh: forceRefreshNext });

    if (result && result.ok) {
      const s = result.stats || {};
      stats.downloaded = toCount(s.downloaded);
      stats.failed = toCount(s.failed);
      stats.exists = toCount(isGifs ? s.skipped : s.exists);
      stats.packs = toCount(s.packs);
      stats.total = toCount(s.total);
      updateStats();
      if (isGifs) {
        addLog(
          `=== GIFs ${result.aborted ? 'stopped' : 'done'} === Downloaded: ${toCount(s.downloaded)}, ` +
          `Skipped (already existed): ${toCount(s.skipped)}, Errors: ${toCount(s.failed)}`,
          'ok'
        );
        outcomeText = result.aborted ? 'Stopped' : 'GIFs done!';
      } else {
        addLog(
          `=== ${result.aborted ? 'STOPPED' : 'DONE'} === Downloaded: ${toCount(s.downloaded)}, ` +
          `Already existed: ${toCount(s.exists)}, Errors: ${toCount(s.failed)}`,
          'ok'
        );
        if (s.gifFailed) addLog('Unavailable GIF previews: ' + s.gifFailed, 'skip');
        outcomeText = result.aborted ? 'Stopped' : 'Done!';
      }
      if (!result.aborted && s.failed) outcomeText = 'Completed with errors';
    } else {
      failed = true;
      addLog('Error: ' + (result && result.error ? result.error : 'Unknown error'), 'err');
    }
  } catch (err) {
    failed = true;
    addLog('Error: ' + errorMessage(err), 'err');
  } finally {
    // The list refresh flag belongs to the next FBX export only; a GIF run or a
    // failed run must not leave the button stuck in its "armed" state.
    if (!isGifs) {
      forceRefreshNext = false;
      btnRefreshList.textContent = REFRESH_LABEL;
    }
    setRunningUI(false);
    if (failed) {
      statusDot.className = 'dot';
      statusText.textContent = currentToken ? 'Error!' : 'Not logged in';
    } else {
      setIdleStatus(outcomeText);
    }
  }
}

btnDownloadGifs.addEventListener('click', () => { runJob('gifs'); });
btnDownload.addEventListener('click', () => { runJob('download'); });

btnStop.addEventListener('click', async () => {
  if (!isDownloading) return;
  btnStop.disabled = true;
  btnStop.textContent = 'Stopping…';
  statusText.textContent = 'Stopping...';
  addLog('Stopping and saving progress…', 'skip');
  try {
    await window.api.stopDownload();
  } catch (err) {
    btnStop.disabled = false;
    btnStop.textContent = 'Stop';
    addLog('Stop request failed: ' + errorMessage(err), 'err');
  }
});

// ── Progress from main process ──────────────────────────────
window.api.onProgress((data) => {
  if (!data || typeof data !== 'object') return;

  switch (data.type) {
    case 'gif-progress': {
      setProgress(data.done, data.total);
      stats.downloaded = toCount(data.downloaded);
      stats.failed = toCount(data.failed);
      // GIFs that already existed are "skipped" in the job stats; they are not
      // packs and not errors, so they fill the "Already exists" tile.
      stats.exists = toCount(data.skipped);
      stats.packs = 0;
      stats.total = toCount(data.total);
      updateStats();
      break;
    }

    case 'character':
      applyDetectedCharacter(data.characterId);
      break;

    case 'log':
      addLog(data.message, 'info');
      break;

    case 'list':
      stats.total = toCount(data.count);
      updateStats();
      addLog(`Page ${data.page}/${data.totalPages} — found ${data.count} animations`, 'info');
      break;

    case 'exporting':
      setProgress(data.index, data.total);
      addLog(`[${data.index}/${data.total}] Exporting: ${data.name}...`);
      break;

    case 'downloading':
      addLog(`[${data.index}/${data.total}] Downloading: ${data.name}...`);
      break;

    case 'done': {
      const mb = (Number(data.bytes || 0) / 1024 / 1024).toFixed(2);
      stats.downloaded++;
      updateStats();
      setProgress(data.index, data.total);
      addLog(`[${data.index}/${data.total}] OK: ${data.name} (${mb} MB)`, 'ok');
      break;
    }

    case 'exists':
      stats.exists++;
      updateStats();
      setProgress(data.index, data.total);
      addLog(`[${data.index}/${data.total}] Already exists: ${data.name}`, 'skip');
      break;

    case 'skip':
      // Legacy pack event: only counted locally while main does not report packs.
      if (!serverPackCount) stats.packs++;
      updateStats();
      setProgress(data.index, data.total);
      addLog(`[${data.index}/${data.total}] Pack (skipping): ${data.name}`, 'skip');
      break;

    case 'error':
      stats.failed++;
      updateStats();
      setProgress(data.index, data.total);
      addLog(`[${data.index}/${data.total}] ERROR: ${data.name} — ${data.error}`, 'err');
      break;

    case 'statsUpdate': {
      const s = data.stats || {};
      stats.downloaded = toCount(s.downloaded);
      stats.exists = toCount(s.exists);
      stats.failed = toCount(s.failed);
      if (s.packs !== undefined) {
        serverPackCount = true;
        stats.packs = toCount(s.packs);
      } else if (s.skipped !== undefined) {
        serverPackCount = true;
        stats.packs = toCount(s.skipped);
      }
      if (s.total !== undefined) stats.total = toCount(s.total);
      updateStats();
      break;
    }

    case 'aborted':
      addLog('Download aborted.', 'skip');
      break;
  }
});

// ── Cleanup ─────────────────────────────────────────────────
function cleanup() {
  stopTokenPolling();
  if (logFlushHandle !== null) {
    cancelAnimationFrame(logFlushHandle);
    logFlushHandle = null;
  }
  logFlushScheduled = false;
  logQueue.length = 0;
}

window.addEventListener('beforeunload', cleanup);
window.addEventListener('pagehide', cleanup);
refreshControls();
