const { parentPort, workerData } = require('node:worker_threads');
const { downloadAll, downloadAllGifs } = require('./downloader');

const abort = new AbortController();
parentPort.once('message', () => abort.abort());
const run = workerData.gifs ? downloadAllGifs : downloadAll;
// Avoid flooding the main process on a fast local resume. A skipped
// progress event is followed by a cumulative stats update.
let lastPreview = 0;
function onProgress(progress) {
  if (progress.type === 'exists' && progress.index % 25 !== 0 && progress.index !== progress.total) return;
  if (progress.type === 'gif-progress') {
    if (progress.done !== progress.total && Date.now() - lastPreview < 80) return;
    lastPreview = Date.now();
  }
  parentPort.postMessage({ progress });
}
run({
  ...workerData.options,
  abortSignal: abort.signal,
  onProgress,
}).then(
  stats => parentPort.postMessage({ result: { ok: true, stats, aborted: abort.signal.aborted } }),
  error => parentPort.postMessage({ result: { ok: false, error: error.message } }),
).finally(() => parentPort.close());
