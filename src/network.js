const { randomUUID } = require('node:crypto');
const { open, rename, rm } = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const timers = require('node:timers/promises');

const API = 'https://www.mixamo.com/api/v1';
const PAGE_LIMIT = 96;
const POLL_INTERVAL_MS = 500;
const MAX_POLL_ATTEMPTS = 180;
const REQUEST_TIMEOUT_MS = 30000;
const DOWNLOAD_TIMEOUT_MS = 120000;
const MAX_ATTEMPTS = 4;
const MAX_RETRY_AFTER_MS = 30000;
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeHeaders(bearer) {
  return {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${bearer}`,
    'X-Api-Key': 'mixamo2'
  };
}

function sleep(ms, abortSignal) {
  return timers.setTimeout(ms, undefined, { signal: abortSignal });
}

class HttpError extends Error {
  constructor(label, status) {
    super(`${label}: ${status}`);
    this.status = status;
  }
}

class FatalError extends Error {}

const AUTH_MSG = 'Mixamo rejected the login token (401/403). Your session probably expired — reload Mixamo in the left panel, log in again and restart the download.';
const CHARACTER_MSG = (id) =>
  `Export returned 404 for character ${id}. This character ID does not belong to your Mixamo account. ` +
  'Open any animation in the Mixamo panel (so the app can detect your character) or paste your own character ID, then retry.';

function retryDelay(response, attempt) {
  const value = response.headers?.get('retry-after')?.trim();
  if (value && /^\d+(?:\.\d+)?$/.test(value)) {
    return Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS);
  }
  // Date.parse also accepts some invalid delta-seconds (such as "-1") as dates.
  if (value && /[a-z]/i.test(value)) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return Math.max(0, Math.min(time - Date.now(), MAX_RETRY_AFTER_MS));
  }
  return attempt * 3000;
}

function httpsUrl(value, base) {
  const url = new URL(value, base);
  if (url.protocol !== 'https:') throw new Error('Downloads require HTTPS');
  return url.href;
}

// An unused error/redirect body can keep a connection busy. Cancellation is
// best effort and must never mask the original status or delay a retry.
async function discard(response) {
  if (!response?.body || response.bodyUsed) return;
  try {
    if (response.body.cancel) await response.body.cancel();
    else response.body.destroy?.();
  } catch {}
}

// An injected fetch or JSON reader may not react to the request signal.
// Stream pipelines handle cancellation themselves and must finish cleanup.
async function abortable(promise, signal, onLateResult) {
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, cancelled]);
  } catch (err) {
    if (signal.aborted && onLateResult) Promise.resolve(promise).then(onLateResult, () => {});
    throw err;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function saveFile(response, filepath, label, signal) {
  if (!response.body) throw new Error(`${label}: empty file`);
  if (/^(text\/html|application\/(?:json|xml))\b/i.test(response.headers?.get('content-type') || '')) {
    throw new Error(label + ': expected a media file but received an error page');
  }
  const tmp = path.join(path.dirname(filepath), `.${randomUUID()}.part`);
  const file = await open(tmp, 'wx');
  try {
    const source = response.body.getReader ? Readable.fromWeb(response.body) : response.body;
    const output = file.createWriteStream();
    await pipeline(source, output, { signal });
    const bytes = output.bytesWritten;
    if (!bytes) throw new Error(`${label}: empty file`);
    // Fetch decompresses encoded bodies, so their wire lengths can differ.
    const length = response.headers?.get('content-length');
    const encoding = response.headers?.get('content-encoding');
    const checkLength = /^\d+$/.test(length) && (!encoding || encoding === 'identity');
    if (response.status === 206 || (checkLength && bytes !== Number(length))) {
      throw new Error(`${label}: incomplete file`);
    }
    signal.throwIfAborted();
    await rename(tmp, filepath);
    return bytes;
  } catch (err) {
    try {
      await file.close();
    } finally {
      await rm(tmp, { force: true });
    }
    throw err;
  }
}

function createClient({ bearer, abortSignal, fetchImpl = globalThis.fetch }) {
  // Keep the attempt's deadline active until JSON parsing or the file pipeline
  // finishes. In particular, receiving headers does not end the timeout.
  async function request(url, init, { label, attempts = MAX_ATTEMPTS, timeout = REQUEST_TIMEOUT_MS, auth = true }, read) {
    for (let attempt = 1; ; attempt++) {
      abortSignal?.throwIfAborted();
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), timeout);
      const signal = abortSignal ? AbortSignal.any([abortSignal, deadline.signal]) : deadline.signal;
      let response, delay;
      try {
        // Only unauthenticated GETs may follow redirects. Validate each hop
        // before contacting it, including relative CDN redirects.
        let target = url;
        for (let hops = 0; ; hops++) {
          signal.throwIfAborted();
          const pending = fetchImpl(target, { ...init, signal, redirect: 'manual' });
          response = await abortable(pending, signal, discard);
          signal.throwIfAborted();
          if (auth || !REDIRECTS.has(response.status) || hops === MAX_REDIRECTS) break;
          const location = response.headers.get('location');
          if (!location) break;
          target = httpsUrl(location, target);
          discard(response);
          response = undefined;
        }

        if (auth && (response.status === 401 || response.status === 403)) throw new FatalError(AUTH_MSG);
        if (response.ok) return await read(response, signal);
        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt === attempts) throw new HttpError(label, response.status);
        delay = retryDelay(response, attempt);
      } catch (err) {
        abortSignal?.throwIfAborted();
        const timedOut = deadline.signal.aborted || err.name === 'TimeoutError';
        if (response && !timedOut) throw err;
        if (attempt === attempts) {
          throw new Error(`${label}: ${timedOut ? 'timeout' : err.message}`, { cause: err });
        }
        delay = attempt * 1500;
      } finally {
        clearTimeout(timer);
        discard(response);
      }
      await sleep(delay, abortSignal);
    }
  }

  function apiJson(endpoint, label, init = {}, attempts = MAX_ATTEMPTS) {
    const headers = { ...makeHeaders(bearer), ...init.headers };
    return request(API + endpoint, { ...init, headers }, { label, attempts },
      (response, signal) => abortable(response.json(), signal));
  }

  function downloadFile(url, filepath, options) {
    return request(httpsUrl(url), {}, { ...options, auth: false },
      (response, signal) => saveFile(response, filepath, options.label, signal));
  }

  function getAnimationList(page) {
    return apiJson(`/products?page=${page}&limit=${PAGE_LIMIT}&order=&type=Motion%2CMotionPack&query=`, 'List failed');
  }

  function getProduct(animId, characterId) {
    return apiJson(`/products/${encodeURIComponent(animId)}?similar=0&character_id=${encodeURIComponent(characterId)}`, 'Product failed');
  }

  async function getPrimaryCharacterId() {
    try {
      const data = await apiJson('/characters/primary', 'Primary character', {}, 2);
      const id = data?.primary_character_id || data?.character_id || data?.id || null;
      return id && UUID_RE.test(id) ? id : null;
    } catch (err) {
      abortSignal?.throwIfAborted();
      if (err instanceof FatalError) throw err;
      return null;
    }
  }

  async function resolveCharacterId(characterId, onProgress) {
    abortSignal?.throwIfAborted();
    const given = (characterId || '').trim();
    if (given) {
      if (!UUID_RE.test(given)) throw new FatalError(`Invalid character ID "${given}" — expected a UUID like xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.`);
      return given;
    }
    const primary = await getPrimaryCharacterId();
    if (!primary) {
      throw new FatalError('No character ID. Open any animation in the Mixamo panel so the app can detect your character, or paste your character ID into Settings.');
    }
    onProgress?.({ type: 'character', characterId: primary });
    onProgress?.({ type: 'log', message: `Using your Mixamo primary character: ${primary}` });
    return primary;
  }

  async function monitor(characterId) {
    const endpoint = `/characters/${encodeURIComponent(characterId)}/monitor`;
    for (let attempt = 1; attempt <= MAX_POLL_ATTEMPTS; attempt++) {
      const data = await apiJson(endpoint, 'Monitor');
      if (data.status === 'completed') return data.job_result;
      if (data.status === 'failed') throw new Error(`Export job failed: ${data.message || 'unknown reason'}`);
      if (attempt < MAX_POLL_ATTEMPTS) await sleep(POLL_INTERVAL_MS, abortSignal);
    }
    throw new Error('Export job timeout');
  }

  async function exportAndDownload(characterId, gms, productName, fbxPath) {
    if (!gms) throw new Error('No gms_hash in product details');
    const params = Array.isArray(gms.params) ? gms.params.map(p => p[1]).join(',') : gms.params;
    await apiJson('/animations/export', 'Export failed', {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({
        character_id: characterId,
        gms_hash: [{ ...gms, params }],
        preferences: { format: 'fbx7', skin: 'false', fps: '30', reducekf: '0' },
        product_name: productName,
        type: 'Motion'
      })
    });
    const url = await monitor(characterId);
    return downloadFile(url, fbxPath, { label: 'Download', timeout: DOWNLOAD_TIMEOUT_MS });
  }

  async function downloadGif(gifUrl, gifPath) {
    if (!gifUrl) return false;
    try {
      await downloadFile(gifUrl, gifPath, { label: 'GIF', attempts: 2 });
      return true;
    } catch {
      abortSignal?.throwIfAborted();
      return false;
    }
  }

  return { getAnimationList, getProduct, getPrimaryCharacterId, resolveCharacterId, exportAndDownload, downloadGif };
}

module.exports = { createClient, UUID_RE, HttpError, FatalError, CHARACTER_MSG, sleep };
