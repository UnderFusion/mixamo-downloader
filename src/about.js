(() => {
  const el = id => document.getElementById(id);
  const api = window.api;
  const dialog = el('about');
  const button = el('aboutButton');
  const action = el('updateAction');
  const progress = el('updateProgress');
  const actions = { available: api.downloadUpdate, ready: api.installUpdate, manual: api.openReleases };
  let phase = 'idle';

  function render(state) {
    phase = state.phase;
    const mode = state.installed ? 'Windows installer' : 'Source build';
    const note = state.installed
      ? 'Checks automatically at startup. You choose when to download and restart.'
      : 'Check GitHub manually. In-app installation requires the Windows installer.';
    const messages = {
      idle: ['Software updates', note],
      checking: ['Checking GitHub…', 'Looking for a stable release.'],
      current: ['You’re up to date', note],
      manual: ['Version ' + state.latest + ' is available', 'Open the release page for installation options.', 'View release'],
      available: ['Version ' + state.latest + ' is available', 'You can keep working while it downloads.', 'Download update'],
      downloading: ['Downloading update', state.progress + '% downloaded'],
      ready: ['Ready to install', state.message || 'Restart the app to install version ' + state.latest + '.', 'Restart and install'],
      installing: ['Restarting…', 'The installer will open shortly.'],
      error: ['Couldn’t update', state.message, 'Try again'],
    };
    const [title, detail, label] = messages[phase];
    el('buildVersion').textContent = 'Version ' + state.version + '  ·  ' + mode;
    el('updateTitle').textContent = title;
    el('updateDetail').textContent = detail;
    progress.hidden = phase !== 'downloading';
    progress.value = state.progress || 0;
    action.disabled = ['checking', 'downloading', 'installing'].includes(phase);
    action.textContent = action.disabled ? title : label || 'Check for updates';
    button.classList.toggle('highlight', !!actions[phase]);
    button.textContent = actions[phase] ? title : 'About & updates';
  }

  function showError() {
    el('updateDetail').textContent = 'Could not reach the app. Try again.';
    action.disabled = false;
  }
  button.addEventListener('click', () => dialog.showModal());
  el('releases').addEventListener('click', () => api.openReleases().catch(showError));
  action.addEventListener('click', async () => {
    try {
      const result = await (actions[phase] || api.checkUpdates)();
      if (result) render(result);
    } catch { showError(); }
  });
  const unsubscribe = api.onUpdate(render);
  window.addEventListener('pagehide', unsubscribe, { once: true });
  api.getUpdateState().then(render, showError);
})();
