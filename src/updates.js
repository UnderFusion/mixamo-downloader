const semver = require('semver');

const REPO = 'UnderFusion/mixamo-downloader';
const RELEASES_URL = 'https://github.com/' + REPO + '/releases/latest';

async function latestRelease() {
  const response = await fetch('https://api.github.com/repos/' + REPO + '/releases/latest', {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Mixamo-Downloader' },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('Release check failed (HTTP ' + response.status + ').');
  return response.json();
}

// GitHub also has historical source-only releases. Only ask electron-updater
// for metadata when a newer stable installer release actually exists.
function createUpdates({ version, updater, busy, notify, latest = latestRelease }) {
  let state = { version, installed: !!updater, phase: 'idle' };
  function set(phase, detail = {}) {
    state = { version, installed: !!updater, phase, ...detail };
    notify(state);
    return state;
  }
  function failed() {
    return set('error', { message: 'Update failed. Check your connection or open the release page.' });
  }
  if (updater) {
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowPrerelease = false;
    updater.allowDowngrade = false;
    updater.disableWebInstaller = true;
    updater.on('error', failed);
    updater.on('download-progress', ({ percent }) => {
      const progress = Math.max(0, Math.min(100, Math.floor(percent)));
      if (state.phase === 'downloading' && state.progress !== progress) {
        set('downloading', { latest: state.latest, progress });
      }
    });
  }

  async function check() {
    if (!['idle', 'error', 'current', 'manual', 'available'].includes(state.phase)) return state;
    set('checking');
    try {
      const release = await latest();
      const tag = semver.valid(release.tag_name);
      if (!tag || release.draft || release.prerelease || semver.prerelease(tag)) return failed();
      if (!semver.gt(tag, version)) return set('current');
      if (!updater || !release.assets?.some(asset => asset.name === 'latest.yml')) {
        return set('manual', { latest: tag });
      }
      const result = await updater.checkForUpdates();
      if (!result?.isUpdateAvailable || !semver.eq(result.updateInfo.version, tag)) return failed();
      return set('available', { latest: tag });
    } catch { return failed(); }
  }

  async function download() {
    if (!updater || state.phase !== 'available') return state;
    const latest = state.latest;
    set('downloading', { latest, progress: 0 });
    try {
      const files = await updater.downloadUpdate();
      if (!files?.length) return failed();
      return set('ready', { latest });
    } catch { return failed(); }
  }

  function install() {
    if (!updater || state.phase !== 'ready') return state;
    if (busy()) return set('ready', { latest: state.latest, message: 'Finish or stop the active download before restarting.' });
    set('installing');
    try { updater.quitAndInstall(false, true); } catch { return failed(); }
    return state;
  }
  return { get: () => state, check, download, install };
}

module.exports = { createUpdates, RELEASES_URL };
