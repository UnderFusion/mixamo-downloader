'use strict';

// Filename / folder layout helpers extracted from downloader.js.
// Everything in here is synchronous, has no side effects at require time and
// never deletes user files: conflicts are reported and left in place.

const fs   = require('fs');
const path = require('path');

// Bone count assumed for pre-migration (no-finger) animations.
const LEGACY_BONES = 25;

// Characters Windows forbids in a file or folder name (plus ASCII control chars).
const INVALID_CHARS_RE = /[<>:"/\\|?*\x00-\x1f]+/g;
// Windows device names cannot be used as a file or folder name, with or without
// an extension ("CON", "con.fbx", "NUL.txt", "COM1", ...). COM0/LPT0 are legal.
const RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const FALLBACK_NAME = 'unnamed';

// Turn an arbitrary Mixamo string into one safe path component.
// Ordinary names keep the exact v1.1 output so resume still matches existing
// files; only names Windows cannot store are changed.
function sanitize(name) {
  let s = String(name ?? '')
    .replace(INVALID_CHARS_RE, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, ''); // Windows silently drops trailing dots and spaces
  if (!s || s === '.' || s === '..') s = FALLBACK_NAME;
  if (RESERVED_NAME_RE.test(s)) s = '_' + s;
  return s;
}

// Forward-slash relative path (portable across systems)
function rel(...parts) {
  return path.join(...parts).replace(/\\/g, '/');
}

// ── Rig helpers ───────────────────────────────────────────────────────

function getRigDir(outputDir, rigBones) {
  return path.join(outputDir, `rig_${rigBones}`);
}

function getLibraryFile(outputDir, rigBones) {
  return path.join(outputDir, `animation-library-${rigBones}.json`);
}

// Returns all animation-library-{N}.json files in outputDir
function getAllLibraryFiles(outputDir) {
  try {
    if (!fs.existsSync(outputDir)) return [];
    return fs.readdirSync(outputDir)
      .filter(f => /^animation-library-\d+\.json$/.test(f))
      .sort()
      .map(f => path.join(outputDir, f));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// ── Pack map builder ─────────────────────────────────────────────────
// Returns:
//   regularSet — Set of filenames for standalone (non-pack) animations
//   packMap    — Map<filename, packName> for files in EXACTLY one pack only

function buildPackMap(allAnims) {
  const regularSet = new Set();
  const claims = {}; // filename -> [packName, ...]
  const seenPacks = new Set();

  for (const anim of Array.isArray(allAnims) ? allAnims : []) {
    if (!anim || typeof anim !== 'object') continue;
    const motions = Array.isArray(anim.motions) ? anim.motions : [];
    if (anim.type === 'MotionPack' && motions.length > 0) {
      const key = String(anim.name ?? '') + '|' + motions.length;
      if (seenPacks.has(key)) continue;
      seenPacks.add(key);
      const packLabel = sanitize(anim.name);
      for (const motion of motions) {
        const fn = sanitize(motion && typeof motion === 'object' ? motion.name : motion) + '.fbx';
        if (!claims[fn]) claims[fn] = [];
        if (!claims[fn].includes(packLabel)) claims[fn].push(packLabel);
      }
    } else {
      regularSet.add(sanitize(anim.description) + '.fbx');
    }
  }

  const packMap = {};
  for (const [fn, packs] of Object.entries(claims)) {
    if (packs.length === 1 && !regularSet.has(fn)) packMap[fn] = packs[0];
  }
  return { regularSet, packMap };
}

// ── Auto-reorganize flat folder ───────────────────────────────────────
// Moves only files the caller can vouch for:
//   packMap[file]  → {rigDir}/_Packs/{pack}/
//   regularSet     → {rigDir}/Animations/
// Anything else is an unknown flat file and is left exactly where it is.
// When both source and destination exist, both files are kept: the source is
// never unlinked and the destination is never overwritten. A move counts as
// moved only after renameSync succeeded and the destination is really there.

function hasRegular(regularSet, file) {
  if (!regularSet) return false;
  if (typeof regularSet.has === 'function') return regularSet.has(file);
  if (Array.isArray(regularSet)) return regularSet.includes(file);
  return false;
}

function isInside(parent, child) {
  const r = path.relative(parent, child);
  return r !== '' && !r.startsWith('..') && !path.isAbsolute(r);
}

function autoReorganize(outputDir, packMap, onProgress, rigDir, regularSet) {
  const summary = { movedPacks: 0, movedAnims: 0, conflicts: 0, skippedUnknown: 0, failed: 0 };
  const emit = (message) => {
    try { onProgress?.({ type: 'log', message }); } catch { /* UI gone */ }
  };
  if (!outputDir || !fs.existsSync(outputDir)) return summary;

  const targetDir = rigDir || outputDir;
  const animDir   = path.join(targetDir, 'Animations');
  const map = packMap && typeof packMap === 'object' ? packMap : {};

  let files;
  try {
    files = fs.readdirSync(outputDir).filter(f => f.endsWith('.fbx'));
  } catch (err) {
    summary.failed++;
    emit(`REORGANIZE ERR: cannot read ${outputDir}: ${err.message}`);
    return summary;
  }

  for (const file of files) {
    const fromPath = path.join(outputDir, file);
    const rawPack = Object.prototype.hasOwnProperty.call(map, file) ? map[file] : '';
    let destKind, destDir;

    if (typeof rawPack === 'string' && rawPack.length > 0) {
      destKind = 'pack';
      destDir  = path.join(targetDir, '_Packs', sanitize(rawPack));
    } else if (hasRegular(regularSet, file)) {
      destKind = 'anim';
      destDir  = animDir;
    } else {
      // Not described by the current Mixamo list: never guess, never move.
      summary.skippedUnknown++;
      continue;
    }

    const toPath = path.join(destDir, file);
    if (!isInside(targetDir, toPath)) {
      summary.failed++;
      emit(`REORGANIZE ERR: refusing unsafe destination for "${file}".`);
      continue;
    }

    let srcStat;
    try { srcStat = fs.lstatSync(fromPath); } catch (err) {
      summary.failed++;
      emit(`REORGANIZE ERR: cannot inspect "${file}": ${err.message}`);
      continue;
    }
    if (!srcStat.isFile()) { summary.skippedUnknown++; continue; }

    // renameSync can replace an existing target on Windows, so this check is
    // the overwrite guard and must stay before the move.
    if (fs.existsSync(toPath)) {
      summary.conflicts++;
      emit(`REORGANIZE CONFLICT: "${file}" already exists in ${path.relative(targetDir, destDir).replace(/\\/g, '/')}/ — source kept, nothing overwritten.`);
      continue;
    }

    try {
      if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
      fs.renameSync(fromPath, toPath);
    } catch (err) {
      summary.failed++;
      emit(`REORGANIZE ERR: could not move "${file}": ${err.message}`);
      continue;
    }

    if (!fs.existsSync(toPath)) {
      summary.failed++;
      emit(`REORGANIZE ERR: "${file}" is missing after moving it.`);
      continue;
    }

    if (destKind === 'pack') summary.movedPacks++;
    else summary.movedAnims++;
  }

  if (summary.movedPacks > 0 || summary.movedAnims > 0) {
    const rigLabel = rigDir ? path.basename(rigDir) + '/' : '';
    const msg = `Auto-reorganize: ${summary.movedAnims} files → ${rigLabel}Animations/, ${summary.movedPacks} pack files → ${rigLabel}_Packs/.`;
    emit(msg);
  }
  if (summary.conflicts > 0 || summary.failed > 0) {
    emit(`Auto-reorganize: kept ${summary.conflicts} conflicting file(s) and left ${summary.failed} failed move(s) untouched.`);
  }
  return summary;
}

// ── One-time migration: flat structure → rig_XX/ subfolders ──────────
// Moves existing Animations/ and _Packs/ into rig_25/ (legacy bone count) and
// rewrites animation-library.json into animation-library-25.json.
// Safety rules:
//  - only runs when the folder shows signs of a legacy Mixamo library
//    (animation-library.json or .fbx files under Animations/ or _Packs/);
//  - never overwrites an existing rig_25/Animations, _Packs or library file;
//  - the legacy animation-library.json is kept as a backup, never deleted;
//  - a step counts as migrated only after it is verified on disk.

function exists(p) {
  try { return fs.existsSync(p); } catch { return false; }
}

function isRealDir(p) {
  try { return fs.lstatSync(p).isDirectory(); } catch { return false; }
}

function isRealFile(p) {
  try { return fs.lstatSync(p).isFile(); } catch { return false; }
}

// A parent of a modern collection can also have a folder called Animations.
// Only recognize the legacy flat FBX shape. Never move a mixed directory.
function legacyFolder(dir, packs = false) {
  if (!isRealDir(dir)) return false;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  return entries.length > 0 && entries.every(entry => packs
    ? entry.isDirectory() && legacyFolder(path.join(dir, entry.name))
    : entry.isFile() && entry.name.toLowerCase().endsWith('.fbx'));
}

function migrateToRigFolders(outputDir, onProgress) {
  const LEGACY = LEGACY_BONES;
  const summary = { migrated: false, animations: false, packs: false, library: false, conflicts: [], failures: [] };
  const emit = (message) => {
    try { onProgress?.({ type: 'log', message }); } catch { /* UI gone */ }
  };
  if (!outputDir || typeof outputDir !== 'string') return summary;
  if (!isRealDir(outputDir)) return summary;

  const rigDir      = getRigDir(outputDir, LEGACY);
  const oldAnimDir  = path.join(outputDir, 'Animations');
  const newAnimDir  = path.join(rigDir, 'Animations');
  const oldPacksDir = path.join(outputDir, '_Packs');
  const newPacksDir = path.join(rigDir, '_Packs');
  const oldLibFile  = path.join(outputDir, 'animation-library.json');
  const newLibFile  = getLibraryFile(outputDir, LEGACY);

  const hasOldAnim  = exists(oldAnimDir);
  const hasOldPacks = exists(oldPacksDir);
  const hasOldLib   = exists(oldLibFile);
  if (!hasOldAnim && !hasOldPacks && !hasOldLib) return summary; // fresh layout

  // Guard: do not touch a folder that is not a legacy Mixamo library.
  const animations = legacyFolder(oldAnimDir);
  const packs = legacyFolder(oldPacksDir, true);
  const signOfMixamo = (hasOldLib && isRealFile(oldLibFile)) || animations || packs;
  if (!signOfMixamo) {
    emit(`MIGRATE SKIPPED: no Mixamo animation data found in ${outputDir}; nothing moved.`);
    return summary;
  }

  const moveLegacyDir = (label, oldDir, newDir) => {
    if (!exists(oldDir)) return false;
    if (!isRealDir(oldDir)) {
      summary.conflicts.push(`${label}: legacy path is not a folder`);
      emit(`MIGRATE SKIPPED ${label}: ${oldDir} is not a folder, left untouched.`);
      return false;
    }
    if (exists(newDir)) {
      summary.conflicts.push(`${label}: destination exists`);
      emit(`MIGRATE CONFLICT ${label}: ${newDir} already exists; ${oldDir} left in place.`);
      return false;
    }
    try {
      if (!exists(rigDir)) fs.mkdirSync(rigDir, { recursive: true });
      fs.renameSync(oldDir, newDir);
      if (!exists(newDir)) throw new Error('destination missing after move');
      emit(`MIGRATE: ${label}/ → rig_${LEGACY}/${label}/`);
      return true;
    } catch (err) {
      summary.failures.push(`${label}: ${err.message}`);
      emit(`MIGRATE ERR ${label}: ${err.message}`);
      return false;
    }
  };

  if (animations) summary.animations = moveLegacyDir('Animations', oldAnimDir, newAnimDir);
  if (packs) summary.packs = moveLegacyDir('_Packs', oldPacksDir, newPacksDir);
  if ((hasOldAnim && !animations) || (hasOldPacks && !packs)) {
    emit('MIGRATE SKIPPED: left mixed or nested folders in place.');
  }

  if (hasOldLib && exists(newLibFile)) {
    summary.conflicts.push('library: destination exists');
  } else if (hasOldLib && !summary.failures.length && (!hasOldAnim || animations) && (!hasOldPacks || packs)) {
    // Verify a private staging file. A failed save can only remove its own
    // staging file, never the old library or another process's destination.
    const staging = path.join(outputDir, require('node:crypto').randomUUID() + '.part');
    try {
      const storage = require('./storage');
      const entries = storage.loadLibrary(oldLibFile);
      for (const row of Object.values(entries)) {
        if (row.fbx_file && !row.fbx_file.startsWith('rig_')) {
          row.fbx_file = rel('rig_' + LEGACY, row.fbx_file);
        }
        row.rig_bones ||= LEGACY;
      }
      storage.saveLibrary(entries, staging);
      const verified = storage.loadLibrary(staging);
      if (!exists(staging) || !Object.keys(entries).every(id => Object.hasOwn(verified, id))) {
        throw new Error('incomplete library');
      }
      try {
        fs.linkSync(staging, newLibFile);
      } catch (error) {
        if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error;
        fs.copyFileSync(staging, newLibFile, fs.constants.COPYFILE_EXCL);
      }
      summary.library = true;
      emit('MIGRATE: ' + path.basename(newLibFile) + ' (legacy file kept as backup)');
    } catch (error) {
      summary.failures.push('library: ' + error.message);
      emit('MIGRATE ERR library: ' + error.message);
    } finally {
      fs.rmSync(staging, { force: true });
    }
  }
  summary.migrated = summary.animations || summary.packs || summary.library;
  if (summary.migrated) {
    emit(`Migrated existing animations to rig_${LEGACY}/ folder (${LEGACY} bones).`);
  }
  return summary;
}

module.exports = {
  sanitize,
  rel,
  getRigDir,
  getLibraryFile,
  getAllLibraryFiles,
  buildPackMap,
  autoReorganize,
  migrateToRigFolders
};
