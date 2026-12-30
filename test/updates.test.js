const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createUpdates } = require('../src/updates');

function fixture(overrides = {}) {
  const updater = new EventEmitter();
  let installs = 0;
  const states = [];
  const info = { tag_name: 'v1.3.0', assets: [{ name: 'latest.yml' }] };
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.3.0' } });
  updater.downloadUpdate = async () => {
    updater.emit('download-progress', { percent: 45.9 });
    return ['setup.exe'];
  };
  updater.quitAndInstall = () => installs++;
  const updates = createUpdates({
    version: '1.2.0', updater, notify: state => states.push(state),
    latest: async () => info, busy: () => false, ...overrides,
  });
  return { updater, updates, states, info, installs: () => installs };
}

test('installer checks, downloads and restarts only after explicit request with no active job', async () => {
  let busy = true;
  const f = fixture({ busy: () => busy });
  assert.equal(f.updater.autoInstallOnAppQuit, false);
  assert.equal(f.updater.autoDownload, false);
  assert.equal((await f.updates.install()).phase, 'idle');
  assert.equal((await f.updates.check()).phase, 'available');
  assert.equal((await f.updates.download()).phase, 'ready');
  assert.ok(f.states.some(s => s.progress === 45));
  assert.equal((await f.updates.check()).phase, 'ready');
  assert.equal((await f.updates.install()).phase, 'ready');
  assert.equal(f.installs(), 0);
  busy = false;
  f.updates.install();
  f.updates.install();
  assert.equal(f.installs(), 1);
});

test('older tags with build metadata, source-only releases and development mode', async () => {
  const f = fixture();
  f.info.tag_name = 'v1.1.0+1';
  assert.equal((await f.updates.check()).phase, 'current');
  f.info.tag_name = 'v1.4.0';
  f.info.assets = [];
  assert.equal((await f.updates.check()).phase, 'manual');
  const dev = fixture({ updater: null });
  assert.equal((await dev.updates.check()).phase, 'manual');
  assert.equal((await dev.updates.install()).phase, 'manual');
});

test('failures are recoverable and a mismatched release never starts a download', async () => {
  const f = fixture();
  f.info.tag_name = 'v1.5.0';
  assert.equal((await f.updates.check()).phase, 'error');
  f.info.tag_name = 'v1.3.0';
  assert.equal((await f.updates.check()).phase, 'available');
  f.updater.downloadUpdate = async () => { throw new Error('offline'); };
  assert.equal((await f.updates.download()).phase, 'error');
  assert.equal((await f.updates.install()).phase, 'error');
  assert.equal(f.installs(), 0);
  const broken = fixture({ latest: async () => { throw new Error('offline'); } });
  assert.equal((await broken.updates.check()).phase, 'error');
});

test('overlapping update checks issue one request', async () => {
  let count = 0;
  const f = fixture({ latest: async () => { count++; return { tag_name: '1.2.0' }; } });
  await Promise.all([f.updates.check(), f.updates.check()]);
  assert.equal(count, 1);
});
