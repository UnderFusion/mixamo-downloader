const path = require('node:path');
const { Worker } = require('node:worker_threads');

function createJobs(progress) {
  let worker;
  function start(gifs, options) {
    if (worker) return Promise.resolve({ ok: false, error: 'A download is already running.' });
    return new Promise(resolve => {
      const current = new Worker(path.join(__dirname, 'job-worker.js'), { workerData: { gifs, options } });
      worker = current;
      let result;
      current.on('message', message => {
        if (message.progress) progress(message.progress);
        if (message.result) result = message.result;
      });
      current.on('error', error => { result = { ok: false, error: error.message }; });
      current.once('exit', code => {
        worker = null;
        resolve(result || { ok: false, error: 'Download worker exited unexpectedly (' + code + ').' });
      });
    });
  }
  return { busy: () => !!worker, start, stop: () => worker?.postMessage('stop') };
}

module.exports = { createJobs };
