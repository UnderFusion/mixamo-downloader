const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { getAllLibraryFiles } = require('./layout');

const DEFAULT_DATA_DIR = path.resolve(__dirname, '..');
const CACHE_TTL = 24 * 60 * 60 * 1000;

function writeAtomic(file, text) {
  const part = path.join(path.dirname(file), randomUUID() + '.part');
  try {
    fs.writeFileSync(part, text, { flag: 'wx', flush: true });
    fs.renameSync(part, file);
  } finally {
    fs.rmSync(part, { force: true });
  }
}

function hasFile(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return !!stat?.isFile() && stat.size > 0;
}

function readCache(dataDir = DEFAULT_DATA_DIR, maxAge = CACHE_TTL) {
  try {
    const { timestamp, anims } = JSON.parse(fs.readFileSync(path.join(dataDir, 'animations-cache.json'), 'utf8'));
    if (!Number.isFinite(timestamp) || Date.now() - timestamp > maxAge || timestamp > Date.now()) return null;
    return validPage(anims) ? anims : null;
  } catch {
    return null; // A cache can always be rebuilt. A library cannot.
  }
}

function validPage(rows) {
  return Array.isArray(rows) && rows.length > 0 && rows.every(item =>
    typeof item?.id === 'string' && item.id && (!item.motions ||
      (Array.isArray(item.motions) && item.motions.every(m => typeof m?.name === 'string'))));
}

function loadLibrary(file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return Object.create(null);
    throw new Error('Cannot read ' + file + '. The library was left untouched. ' + error.message);
  }
  const rows = data?.animations;
  const entries = Object.create(null);
  if (!rows || typeof rows !== 'object') throw new Error('Invalid library format in ' + file);
  for (const [key, row] of Object.entries(rows)) {
    const id = row?.id ?? (Array.isArray(rows) ? null : key);
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof id !== 'string' || !id || entries[id]) {
      throw new Error('Invalid or duplicate animation in ' + file);
    }
    entries[id] = { ...row, id };
  }
  return entries;
}

function saveLibrary(entries, file) {
  const animations = Object.values(entries).sort((a, b) =>
    (a.pack || '').localeCompare(b.pack || '') || (a.description || '').localeCompare(b.description || ''));
  const summary = {
    generated_at: new Date().toISOString(),
    total_animations: animations.length,
    from_packs: animations.filter(e => e.pack).length,
    fbx_downloaded: animations.filter(e => e.fbx_downloaded).length,
    gif_downloaded: animations.filter(e => e.gif_downloaded).length,
  };
  writeAtomic(file, JSON.stringify({ summary, animations }, null, 2));
  return animations;
}

// Checkpoint on changed rows, never on a read-only resume. The final flush is
// the caller's responsibility even when a run ends in cancellation or failure.
function openLibrary(file) {
  const entries = loadLibrary(file);
  let pending = 0;
  let changed = false;
  function flush() {
    if (!pending) return;
    saveLibrary(entries, file);
    pending = 0;
  }
  return {
    entries, flush,
    get changed() { return changed; },
    update(row) {
      const prev = entries[row.id];
      if (prev && Object.keys(row).every(key => isDeepStrictEqual(prev[key], row[key]))) return;
      entries[row.id] = { ...prev, ...row, updated_at: new Date().toISOString() };
      pending++;
      changed = true;
      if (pending >= 100) flush();
    },
  };
}

module.exports = {
  DEFAULT_DATA_DIR, writeAtomic, readCache, validPage, hasFile,
  loadLibrary, saveLibrary, openLibrary, getAllLibraryFiles,
};
