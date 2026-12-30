const fs = require('node:fs');
const path = require('node:path');
const { createClient, UUID_RE, FatalError, HttpError, CHARACTER_MSG, sleep } = require('./network');
const { buildCatalog, loadCatalog, parseRig } = require('./catalog');
const {
  sanitize, getRigDir, getLibraryFile, getAllLibraryFiles,
  buildPackMap, autoReorganize, migrateToRigFolders,
} = require('./layout');
const { hasFile, DEFAULT_DATA_DIR, openLibrary, readCache } = require('./storage');
const { saveReadme } = require('./library-readme');

function createHealth(characterId) {
  let successes = 0, consecutive = 0, export404 = 0;
  return {
    ok() { successes++; consecutive = 0; },
    fail(error) {
      if (error instanceof FatalError) throw error;
      if (!successes && error instanceof HttpError && error.status === 404 &&
          error.message.startsWith('Export') && ++export404 >= 3) {
        throw new FatalError(CHARACTER_MSG(characterId));
      }
      if (++consecutive >= 25) throw new FatalError('25 consecutive failures. Last error: ' + error.message);
    },
  };
}

function prepare(options) {
  if (!options.outputDir) throw new Error('No output folder selected.');
  const outputDir = path.resolve(options.outputDir);
  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const rigBones = parseRig(options.rigBones);
  const client = createClient(options);
  const dirs = new Set();
  function ensure(dir) {
    if (dirs.has(dir)) return;
    fs.mkdirSync(dir, { recursive: true });
    dirs.add(dir);
  }
  ensure(dataDir);
  const log = message => {
    try {
      fs.appendFileSync(path.join(dataDir, 'download.log'), '[' + new Date().toISOString() + '] ' + message + '\n');
    } catch { /* diagnostic log is optional */ }
  };
  return { ...options, client, outputDir, dataDir, rigBones, ensure, log };
}

function finish(libraries, rows, { outputDir, onProgress }) {
  for (const lib of libraries) lib.flush();
  if (!libraries.some(lib => lib.changed) && hasFile(path.join(outputDir, 'LIBRARY_README.md'))) return;
  try {
    saveReadme(rows, outputDir);
  } catch (error) {
    onProgress?.({ type: 'log', message: 'Cannot update library README. ' + error.message });
  }
}

// A pack export still needs the GMS settings from the product details. Keep
// only the current pack in memory. A complete pack requires no product call.
function exportSettings(client, characterId) {
  let lastPack, motions;
  return async ({ anim, motion, index }) => {
    if (!motion) {
      const product = await client.getProduct(anim.id, characterId);
      return product?.details?.gms_hash;
    }
    if (lastPack !== anim.id) {
      const product = await client.getProduct(anim.id, characterId);
      motions = product?.details?.motions || [];
      lastPack = anim.id;
    }
    const match = motions.find(m =>
      (m.product_id && m.product_id === motion.product_id) ||
      (m.motion_id && m.motion_id === motion.motion_id));
    if (match) return match.gms_hash;
    if (motions[index]?.name === motion.name) return motions[index].gms_hash;
    const named = motions.filter(m => m.name === motion.name);
    if (named.length === 1) return named[0].gms_hash;
    throw new Error('Could not match this pack motion to its export settings.');
  };
}

function previews(job, characterId) {
  const { client, bearer, abortSignal, ensure, outputDir } = job;
  const thumbnails = new Map();
  return async (item, refresh = false) => {
    const { row, productId } = item;
    const file = path.join(outputDir, row.gif_file);
    if (!refresh && hasFile(file)) return 'exists';
    if (row.pack && !row.standalone_duplicate && productId && bearer && characterId) {
      if (!thumbnails.has(productId)) {
        try {
          const product = await client.getProduct(productId, characterId);
          thumbnails.set(productId, product.thumbnail_animated || null);
        } catch (error) {
          abortSignal?.throwIfAborted();
          if (error instanceof FatalError) throw error;
          // Individual thumbnails are optional. Keep the pack fallback.
        }
      }
      row.thumbnail_animated = thumbnails.get(productId) || row.thumbnail_animated;
    }
    if (!row.thumbnail_animated) return 'failed';
    ensure(path.dirname(file));
    const saved = await client.downloadGif(row.thumbnail_animated, file);
    abortSignal?.throwIfAborted();
    return saved ? 'downloaded' : 'failed';
  };
}

async function runFbx(job, stats) {
  const { outputDir, rigBones, client, onProgress, abortSignal, ensure, log } = job;
  const characterId = await client.resolveCharacterId(job.characterId, onProgress);
  const rows = await loadCatalog(client, job);
  abortSignal?.throwIfAborted();
  const file = getLibraryFile(outputDir, rigBones);
  const rigDir = getRigDir(outputDir, rigBones);
  ensure(outputDir);
  const report = event => {
    log(event.message);
    onProgress?.(event);
  };
  const migration = migrateToRigFolders(outputDir, report);
  if (migration.failures.length) throw new Error('Migration failed. ' + migration.failures.join(', '));
  const library = openLibrary(file);
  const { items, products } = buildCatalog(rows, rigBones);
  const { packMap, regularSet } = buildPackMap(products);
  autoReorganize(outputDir, packMap, report, rigDir, regularSet);
  autoReorganize(rigDir, packMap, report, rigDir, regularSet);
  const settings = exportSettings(client, characterId);
  const preview = previews(job, characterId);
  const health = createHealth(characterId);
  const packs = new Set();
  const total = items.length;
  stats.total = total;
  onProgress?.({ type: 'statsUpdate', stats: { ...stats } });
  log('Start rig=' + rigBones + ' items=' + total);
  try {
    for (const [i, item] of items.entries()) {
      // Let the worker receive Stop even if all files are local cache hits.
      if (i % 50 === 0) await new Promise(resolve => setImmediate(resolve));
      abortSignal?.throwIfAborted();
      const { row } = item;
      if (row.pack) packs.add(row.pack);
      stats.packs = packs.size;
      const event = { index: i + 1, total, name: row.fbx_file };
      const target = path.join(outputDir, row.fbx_file);
      const exists = hasFile(target);
      let bytes;
      if (!exists) {
        ensure(path.dirname(target));
        onProgress?.({ type: 'exporting', ...event });
        try {
          const gms = await settings(item);
          bytes = await client.exportAndDownload(characterId, gms, row.description, target);
          health.ok();
        } catch (error) {
          abortSignal?.throwIfAborted();
          if (error instanceof FatalError) throw error;
          stats.failed++;
          log('Error ' + row.fbx_file + ' ' + error.message);
          onProgress?.({ type: 'error', ...event, error: error.message });
          health.fail(error);
          await sleep(1000, abortSignal);
          continue;
        }
        stats.downloaded++;
        log('Saved ' + row.fbx_file);
      } else {
        stats.exists++;
      }
      const prev = library.entries[row.id];
      row.character_id = exists && prev?.character_id ? prev.character_id : characterId;
      row.fbx_downloaded = true;
      // Preserve the best known individual thumbnail on an offline resume.
      if (row.pack && prev?.thumbnail_animated) row.thumbnail_animated = prev.thumbnail_animated;
      try {
        row.gif_downloaded = (await preview(item)) !== 'failed';
        if (!row.gif_downloaded) stats.gifFailed++;
      } finally {
        row.gif_downloaded ??= hasFile(path.join(outputDir, row.gif_file));
        library.update(row);
      }
      onProgress?.({ type: exists ? 'exists' : 'done', ...event, bytes });
      if (i === total - 1 || i % 25 === 0) onProgress?.({ type: 'statsUpdate', stats: { ...stats } });
      if (!exists && i < total - 1) await sleep(200, abortSignal);
    }
  } finally {
    finish([library], products, job);
    log('End ' + JSON.stringify(stats));
  }
}

async function runGifs(job, stats) {
  const { outputDir, dataDir, rigBones, client, onProgress, abortSignal } = job;
  const rows = readCache(dataDir, Infinity);
  if (!rows) throw new Error('No valid animation cache. Run a full download first.');
  const characterId = job.characterId?.trim() || (job.bearer && await client.getPrimaryCharacterId());
  if (characterId && !UUID_RE.test(characterId)) throw new Error('Invalid character ID.');
  const libraries = getAllLibraryFiles(outputDir).map(openLibrary);
  const { items, products } = buildCatalog(rows, rigBones);
  const preview = previews(job, characterId);
  stats.total = items.length;
  try {
    // Independent preview requests can overlap. Finish each small group
    // before checkpointing so a failed lookup never outlives its job.
    const parallel = 3;
    for (let start = 0; start < items.length; start += parallel) {
      if (start % 60 === 0) await new Promise(resolve => setImmediate(resolve));
      abortSignal?.throwIfAborted();
      const group = items.slice(start, start + parallel);
      const results = await Promise.allSettled(group.map(item => preview(item, !!item.row.pack)));
      for (const [i, outcome] of results.entries()) {
        if (outcome.status === 'rejected') continue;
        const { row } = group[i];
        const result = outcome.value;
        stats[result === 'exists' ? 'skipped' : result]++;
        const gif_downloaded = result !== 'failed' || hasFile(path.join(outputDir, row.gif_file));
        for (const lib of libraries) {
          if (!lib.entries[row.id]) continue;
          lib.update({ id: row.id, gif_file: row.gif_file, gif_downloaded,
            ...(result === 'downloaded' && { thumbnail_animated: row.thumbnail_animated }) });
        }
        const done = stats.downloaded + stats.skipped + stats.failed;
        onProgress?.({ type: 'gif-progress', ...stats, done, name: row.gif_file });
      }
      const failure = results.find(outcome => outcome.status === 'rejected');
      if (failure) throw failure.reason;
    }
  } finally {
    if (libraries.length) finish(libraries, products, job);
  }
}

async function run(options, fn, stats) {
  try {
    options.abortSignal?.throwIfAborted();
    await fn(prepare(options), stats);
  } catch (error) {
    if (!options.abortSignal?.aborted || (error !== options.abortSignal.reason && error.name !== 'AbortError')) throw error;
    options.onProgress?.({ type: 'aborted' });
  }
  return stats;
}

const downloadAll = options => run(options, runFbx, {
  downloaded: 0, exists: 0, failed: 0, skipped: 0, packs: 0, gifFailed: 0,
});
const downloadAllGifs = options => run(options, runGifs, { downloaded: 0, skipped: 0, failed: 0, total: 0 });

module.exports = { downloadAll, downloadAllGifs, sanitize, UUID_RE };
