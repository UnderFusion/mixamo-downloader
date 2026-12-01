const fs   = require('fs');
const path = require('path');

const PAGE_LIMIT        = 96;
const POLL_INTERVAL_MS  = 500;
const MAX_POLL_ATTEMPTS = 180; // 90s max wait per export
const DELAY_BETWEEN_MS  = 200;
const REQUEST_TIMEOUT_MS = 30000;
const DOWNLOAD_TIMEOUT_MS = 120000;
const MAX_RETRIES       = 4;
const MAX_CONSECUTIVE_FAILS = 25; // abort run if this many items fail in a row
const UUID_RE           = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CACHE_FILE        = path.join(__dirname, '..', 'animations-cache.json');
const CACHE_MAX_AGE_MS  = 24 * 60 * 60 * 1000; // 24h
const LOG_FILE          = path.join(__dirname, '..', 'download.log');
const LIBRARY_SAVE_EVERY = 20; // save library every N updates

function writeLog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch { /* non-critical */ }
}

function makeHeaders(bearer) {
  return {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${bearer}`,
    'X-Api-Key': 'mixamo2'
  };
}

function sanitize(name) {
  return String(name ?? 'unnamed')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    || 'unnamed'; // keep output identical to v1.0 so resume still matches existing files
}

// Forward-slash relative path (portable across systems)
function rel(...parts) {
  return path.join(...parts).replace(/\\/g, '/');
}

// ── Rig helpers ───────────────────────────────────────────────────────

const LEGACY_BONES = 25; // bone count assumed for pre-migration (no-finger) animations

function getRigDir(outputDir, rigBones) {
  return path.join(outputDir, `rig_${rigBones}`);
}

function getLibraryFile(outputDir, rigBones) {
  return path.join(outputDir, `animation-library-${rigBones}.json`);
}

// Returns all animation-library-{N}.json files in outputDir
function getAllLibraryFiles(outputDir) {
  if (!fs.existsSync(outputDir)) return [];
  return fs.readdirSync(outputDir)
    .filter(f => /^animation-library-\d+\.json$/.test(f))
    .map(f => path.join(outputDir, f));
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ── Errors ───────────────────────────────────────────────────────────

class HttpError extends Error {
  constructor(label, status) {
    super(`${label}: ${status}`);
    this.status = status;
  }
}

// Fatal errors stop the whole run instead of failing every item one by one.
class FatalError extends Error {}

const AUTH_MSG = 'Mixamo rejected the login token (401/403). Your session probably expired — reload Mixamo in the left panel, log in again and restart the download.';
const CHARACTER_MSG = (id) =>
  `Export returned 404 for character ${id}. This character ID does not belong to your Mixamo account. ` +
  'Open any animation in the Mixamo panel (so the app can detect your character) or paste your own character ID, then retry.';

// ── HTTP helper: timeout + retry on 429 / 5xx / network errors ───────

async function apiFetch(url, init = {}, { label = 'Request', timeout = REQUEST_TIMEOUT_MS, retries = MAX_RETRIES, auth = true } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    let res;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
    } catch (err) {
      lastErr = new Error(`${label}: ${err.name === 'TimeoutError' ? 'timeout' : err.message}`);
      await sleep(attempt * 1500);
      continue;
    }
    if (auth && (res.status === 401 || res.status === 403)) throw new FatalError(AUTH_MSG);
    if (res.status === 429 || res.status >= 500) {
      lastErr = new HttpError(label, res.status);
      const retryAfter = parseInt(res.headers.get('retry-after') || '', 10);
      await sleep(Number.isFinite(retryAfter) ? retryAfter * 1000 : attempt * 3000);
      continue;
    }
    return res;
  }
  throw lastErr;
}

async function apiJson(url, init, opts) {
  const res = await apiFetch(url, init, opts);
  if (!res.ok) throw new HttpError(opts.label, res.status);
  return res.json();
}

// ── API calls ────────────────────────────────────────────────────────

async function getAnimationList(bearer, page) {
  const url = `https://www.mixamo.com/api/v1/products?page=${page}&limit=${PAGE_LIMIT}&order=&type=Motion%2CMotionPack&query=`;
  return apiJson(url, { headers: makeHeaders(bearer) }, { label: 'List failed' });
}

async function getProduct(bearer, animId, characterId) {
  const url = `https://www.mixamo.com/api/v1/products/${encodeURIComponent(animId)}?similar=0&character_id=${encodeURIComponent(characterId)}`;
  return apiJson(url, { headers: makeHeaders(bearer) }, { label: 'Product failed' });
}

// Best-effort lookup of the account's currently selected character.
async function getPrimaryCharacterId(bearer) {
  try {
    const data = await apiJson('https://www.mixamo.com/api/v1/characters/primary',
      { headers: makeHeaders(bearer) }, { label: 'Primary character', retries: 2 });
    const id = data?.primary_character_id || data?.character_id || data?.id || null;
    return id && UUID_RE.test(id) ? id : null;
  } catch (err) {
    if (err instanceof FatalError) throw err;
    return null;
  }
}

async function resolveCharacterId(bearer, characterId, onProgress) {
  const given = (characterId || '').trim();
  if (given) {
    if (!UUID_RE.test(given)) throw new FatalError(`Invalid character ID "${given}" — expected a UUID like xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx.`);
    return given;
  }
  const primary = await getPrimaryCharacterId(bearer);
  if (!primary) {
    throw new FatalError('No character ID. Open any animation in the Mixamo panel so the app can detect your character, or paste your character ID into Settings.');
  }
  onProgress?.({ type: 'character', characterId: primary });
  onProgress?.({ type: 'log', message: `Using your Mixamo primary character: ${primary}` });
  return primary;
}

async function exportAnim(bearer, characterId, gmsHashArray, productName) {
  const url = 'https://www.mixamo.com/api/v1/animations/export';
  const body = {
    character_id: characterId,
    gms_hash: gmsHashArray,
    preferences: { format: 'fbx7', skin: 'false', fps: '30', reducekf: '0' },
    product_name: productName,
    type: 'Motion'
  };
  return apiJson(url, {
    method: 'POST',
    headers: { ...makeHeaders(bearer), 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify(body)
  }, { label: 'Export failed' });
}

async function monitor(bearer, characterId, abortSignal) {
  const url = `https://www.mixamo.com/api/v1/characters/${encodeURIComponent(characterId)}/monitor`;
  for (let i = 0; i < MAX_POLL_ATTEMPTS; i++) {
    if (abortSignal?.aborted) throw new Error('Aborted');
    const res = await apiFetch(url, { headers: makeHeaders(bearer) }, { label: 'Monitor' });
    if (!res.ok && res.status !== 202) throw new HttpError('Monitor', res.status);
    const data = await res.json();
    if (data.status === 'completed') return data.job_result;
    if (data.status === 'failed') throw new Error(`Export job failed: ${data.message || 'unknown reason'}`);
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error('Export job timeout');
}

// Write to a temp file then rename — an interrupted download never leaves a
// truncated .fbx that the "already exists" check would treat as complete.
function writeFileAtomic(filepath, buf) {
  const tmp = filepath + '.part';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, filepath);
}

async function downloadFile(url, filepath) {
  const res = await apiFetch(url, {}, { label: 'Download', timeout: DOWNLOAD_TIMEOUT_MS, auth: false });
  if (!res.ok) throw new HttpError('Download', res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) throw new Error('Download: empty file');
  writeFileAtomic(filepath, buf);
  return buf.length;
}

// Full export pipeline for one gms_hash → .fbx on disk
async function exportAndDownload(bearer, characterId, gms, productName, fbxPath, abortSignal) {
  if (!gms) throw new Error('No gms_hash in product details');
  const pvals = Array.isArray(gms.params) ? gms.params.map(p => p[1]).join(',') : gms.params;
  await exportAnim(bearer, characterId, [{ ...gms, params: pvals }], productName);
  const dlUrl = await monitor(bearer, characterId, abortSignal);
  return downloadFile(dlUrl, fbxPath);
}

// ── GIF download (non-blocking — failure doesn't stop FBX) ───────────

async function downloadGif(gifUrl, gifPath) {
  if (!gifUrl) return false;
  try {
    const res = await apiFetch(gifUrl, {}, { label: 'GIF', retries: 2, auth: false });
    if (!res.ok) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) return false;
    writeFileAtomic(gifPath, buf);
    return true;
  } catch {
    return false;
  }
}

// ── Run health tracker ───────────────────────────────────────────────
// Detects systemic failures (wrong character, dead API) early instead of
// logging 2000+ identical errors.

function createHealth(characterId) {
  let successes = 0, consecutive = 0, export404 = 0;
  return {
    ok() { successes++; consecutive = 0; },
    fail(err) {
      if (err instanceof FatalError) throw err;
      consecutive++;
      if (err instanceof HttpError && err.status === 404 && err.message.startsWith('Export')) {
        export404++;
        if (successes === 0 && export404 >= 3) throw new FatalError(CHARACTER_MSG(characterId));
      }
      if (consecutive >= MAX_CONSECUTIVE_FAILS) {
        throw new FatalError(`${consecutive} downloads failed in a row (last: ${err.message}). Stopping — check download.log and try again later.`);
      }
    },
  };
}

// ── Cache ────────────────────────────────────────────────────────────

function loadCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;
    const { timestamp, anims } = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (Date.now() - timestamp > CACHE_MAX_AGE_MS) return null;
    return anims;
  } catch { return null; }
}

function saveCache(anims) {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ timestamp: Date.now(), anims }));
  } catch { /* non-critical */ }
}

// ── Live Library ─────────────────────────────────────────────────────

function loadLibrary(libraryFile) {
  try {
    if (!fs.existsSync(libraryFile)) return {};
    const data = JSON.parse(fs.readFileSync(libraryFile, 'utf8'));
    // Support both old array format and new object format
    if (Array.isArray(data.animations)) {
      const obj = {};
      data.animations.forEach(e => { if (e.id) obj[e.id] = e; });
      return obj;
    }
    return data.animations || {};
  } catch { return {}; }
}

function saveLibrary(entries, libraryFile) {
  try {
    const animations = Object.values(entries).sort((a, b) => {
      // Sort: regular first (no pack), then by pack name, then by description
      if (!a.pack && b.pack) return -1;
      if (a.pack && !b.pack) return 1;
      if (a.pack !== b.pack) return (a.pack || '').localeCompare(b.pack || '');
      return (a.description || '').localeCompare(b.description || '');
    });

    const fbxCount  = animations.filter(e => e.fbx_downloaded).length;
    const gifCount  = animations.filter(e => e.gif_downloaded).length;
    const packCount = animations.filter(e => e.pack).length;

    const output = {
      summary: {
        generated_at:     new Date().toISOString(),
        total_animations: animations.length,
        from_packs:       packCount,
        fbx_downloaded:   fbxCount,
        gif_downloaded:   gifCount,
      },
      animations
    };
    fs.writeFileSync(libraryFile, JSON.stringify(output, null, 2), 'utf8');
  } catch { /* non-critical */ }
}

function upsertLibraryEntry(entries, entry) {
  entries[entry.id] = { ...(entries[entry.id] || {}), ...entry, updated_at: new Date().toISOString() };
}

// ── README generator ─────────────────────────────────────────────────

function getUniquePacks(allAnims) {
  const seen = new Set();
  return allAnims.filter(a => {
    if (a.type !== 'MotionPack' || !Array.isArray(a.motions)) return false;
    const key = a.name + '|' + a.motions.length;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function generateReadmeContent(allAnims, allLibraryEntries, rigStats) {
  const uniquePacks  = getUniquePacks(allAnims);
  const regularAnims = allAnims.filter(a => a.type !== 'MotionPack');
  const animations   = Object.values(allLibraryEntries);

  const regularIdSet = new Set(regularAnims.map(a => a.id));
  let dupCount = 0, uniquePackCount = 0;
  for (const pack of uniquePacks) {
    for (const motion of pack.motions) {
      if (motion.product_id && regularIdSet.has(motion.product_id)) dupCount++;
      else uniquePackCount++;
    }
  }
  const packAnimCount   = uniquePacks.reduce((s, p) => s + p.motions.length, 0);
  const fbxCount        = animations.filter(e => e.fbx_downloaded).length;
  const gifCount        = animations.filter(e => e.gif_downloaded).length;
  const packCount       = animations.filter(e => e.pack).length;
  const standaloneCount = animations.length - packCount;
  const generatedAt     = new Date().toISOString();

  const packRows = uniquePacks.map(p => {
    const mc   = p.motions.length;
    const dups = p.motions.filter(m => m.product_id && regularIdSet.has(m.product_id)).length;
    return `| ${p.name.padEnd(38)} | ${String(mc).padStart(3)} | ${String(dups).padStart(3)} dup + ${String(mc - dups).padStart(3)} unique |`;
  }).sort();

  // Rig variant summary rows
  const rigRows = rigStats.map(r =>
    `| ${String(r.bones).padStart(6)} | ${r.label.padEnd(30)} | ${String(r.fbx).padStart(6)} | animation-library-${r.bones}.json |`
  );

  // Rig-based folder tree lines
  const rigTreeLines = rigStats.map(r =>
    `├── rig_${r.bones}/                   ← ${r.fbx} FBX files (${r.bones} bones${r.bones <= 26 ? ', no fingers' : ', full rig'})\n│   ├── Animations/\n│   └── _Packs/`
  ).join('\n│\n');

  return `# Mixamo Animation Library

Generated: ${generatedAt}
Source: Mixamo (mixamo.com)

---

## Rig Variants

This library contains animations downloaded for multiple character rigs.
Each rig gets its own subfolder and library file.

| Bones | Description                    | FBX files | Library file |
|-------|--------------------------------|-----------|--------------|
${rigRows.join('\n')}

---

## Folder Structure

All paths are relative to this file's location (the animations root folder).

\`\`\`
[this folder]/
│
├── LIBRARY_README.md
│
${rigTreeLines}
│
└── _GIF/                       ← shared animated preview GIFs (all rigs)
    ├── *.gif                   ← standalone animation previews
    └── _Packs/
        └── [Pack Name]/*.gif
\`\`\`

---

## Statistics (all rigs combined)

| Category                   | Count  |
|----------------------------|--------|
| Total animations           | ${String(animations.length).padStart(6)} |
| Standalone                 | ${String(standaloneCount).padStart(6)} |
| Pack animations            | ${String(packAnimCount).padStart(6)} |
| — duplicates of standalone | ${String(dupCount).padStart(6)} |
| — unique to packs only     | ${String(uniquePackCount).padStart(6)} |
| FBX files on disk          | ${String(fbxCount).padStart(6)} |
| GIF files on disk          | ${String(gifCount).padStart(6)} |

---

## Duplicate Animations Explained

**${dupCount} animations appear BOTH as standalone AND inside a pack.**

Mixamo packs are themed bundles — most of their content is a curated selection
of animations that also exist individually in the catalog.
They share the **same Mixamo product_id** — it is literally the same file.

---

## Library JSON Fields

| Field                  | Type        | Description |
|------------------------|-------------|-------------|
| \`id\`                   | string      | Mixamo product UUID (primary key) |
| \`motion_id\`            | string      | Mixamo motion UUID |
| \`source\`               | string      | Always \`"mixamo"\` |
| \`type\`                 | string      | Always \`"Motion"\` |
| \`name\`                 | string      | Short display name |
| \`description\`          | string      | Full name used as filename |
| \`character_type\`       | string      | Rig type, e.g. \`"human"\` |
| \`rig_bones\`            | number      | Number of bones in the downloaded rig |
| \`character_id\`         | string      | Mixamo character UUID used for download |
| \`pack\`                 | string/null | Pack name, or \`null\` for standalone |
| \`pack_description\`     | string/null | All motion names in the pack, comma-separated |
| \`fbx_file\`             | string      | Relative path to .fbx from this file |
| \`gif_file\`             | string      | Relative path to .gif preview from this file |
| \`fbx_downloaded\`       | boolean     | \`true\` if .fbx exists on disk |
| \`gif_downloaded\`       | boolean     | \`true\` if .gif exists on disk |
| \`also_in_packs\`        | string[]    | *(standalone only)* pack names that include this animation |
| \`standalone_duplicate\` | object/null | *(pack only)* reference to standalone version if exists |
| \`thumbnail\`            | string      | CDN URL to static PNG preview |
| \`thumbnail_animated\`   | string      | CDN URL to animated GIF preview |
| \`updated_at\`           | string      | ISO 8601 timestamp |

---

## Packs

| Pack Name                              | Motions | Content |
|----------------------------------------|---------|---------|
${packRows.join('\n')}

---

## Using This Library

### Load all standalone animations for a specific rig
\`\`\`js
const lib = JSON.parse(fs.readFileSync('animation-library-65.json'));
const standalone = lib.animations.filter(a => !a.pack && a.fbx_downloaded);
\`\`\`

### Find animations from a specific pack
\`\`\`js
const pack = lib.animations.filter(a => a.pack === 'Breakdance Pack');
\`\`\`

### Avoid loading duplicate files
\`\`\`js
const unique = lib.animations.filter(a => !a.pack || !a.standalone_duplicate);
\`\`\`
`;
}

function saveReadme(allAnims, outputDir) {
  try {
    // Load all rig libraries and compute per-rig stats
    const libFiles = getAllLibraryFiles(outputDir);
    const allEntries = {};
    const rigStats = [];

    for (const libFile of libFiles) {
      const entries = loadLibrary(libFile);
      const anims   = Object.values(entries);
      const bones   = parseInt(path.basename(libFile).match(/\d+/)?.[0] || '0', 10);
      const fbx     = anims.filter(e => e.fbx_downloaded).length;
      rigStats.push({
        bones,
        label: bones <= 26 ? 'No fingers (simplified)' : 'Full rig (with fingers)',
        fbx,
      });
      Object.assign(allEntries, entries);
    }

    rigStats.sort((a, b) => a.bones - b.bones);

    const content = generateReadmeContent(allAnims, allEntries, rigStats);
    fs.writeFileSync(path.join(outputDir, 'LIBRARY_README.md'), content, 'utf8');
  } catch { /* non-critical */ }
}

// ── Pack map builder ─────────────────────────────────────────────────
// Returns:
//   regularSet — Set of filenames for standalone (non-pack) animations
//   packMap    — Map<filename, packName> for files in EXACTLY one pack only

function buildPackMap(allAnims) {
  const regularSet = new Set();
  const claims = {}; // filename -> [packName, ...]
  const seenPacks = new Set();

  for (const anim of allAnims) {
    if (anim.type === 'MotionPack' && Array.isArray(anim.motions) && anim.motions.length > 0) {
      const key = anim.name + '|' + anim.motions.length;
      if (seenPacks.has(key)) continue;
      seenPacks.add(key);
      for (const motion of anim.motions) {
        const fn = sanitize(motion.name) + '.fbx';
        if (!claims[fn]) claims[fn] = [];
        claims[fn].push(sanitize(anim.name));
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

function autoReorganize(outputDir, packMap, onProgress, rigDir) {
  if (!fs.existsSync(outputDir)) return;
  const targetDir = rigDir || outputDir;
  const files     = fs.readdirSync(outputDir).filter(f => f.endsWith('.fbx'));
  const animDir   = path.join(targetDir, 'Animations');
  let movedPacks = 0, movedAnims = 0;

  for (const file of files) {
    const fromPath = path.join(outputDir, file);
    const packName = packMap[file];

    if (packName) {
      // Move to {rigDir}/_Packs/{pack}/
      const toDir  = path.join(targetDir, '_Packs', packName);
      const toPath = path.join(toDir, file);
      try {
        if (!fs.existsSync(toDir)) fs.mkdirSync(toDir, { recursive: true });
        if (fs.existsSync(toPath)) fs.unlinkSync(fromPath);
        else fs.renameSync(fromPath, toPath);
        movedPacks++;
      } catch (err) { writeLog(`REORGANIZE ERR (pack): "${file}" — ${err.message}`); }
    } else {
      // Move regular animation to {rigDir}/Animations/
      const toPath = path.join(animDir, file);
      try {
        if (!fs.existsSync(animDir)) fs.mkdirSync(animDir, { recursive: true });
        if (fs.existsSync(toPath)) fs.unlinkSync(fromPath);
        else fs.renameSync(fromPath, toPath);
        movedAnims++;
      } catch (err) { writeLog(`REORGANIZE ERR (anim): "${file}" — ${err.message}`); }
    }
  }

  if (movedPacks > 0 || movedAnims > 0) {
    const rigLabel = rigDir ? path.basename(rigDir) + '/' : '';
    const msg = `Auto-reorganize: ${movedAnims} files → ${rigLabel}Animations/, ${movedPacks} pack files → ${rigLabel}_Packs/.`;
    writeLog(msg);
    onProgress?.({ type: 'log', message: msg });
  }
}

// ── One-time migration: flat structure → rig_XX/ subfolders ──────────
// Runs automatically on first download after this update.
// Moves existing Animations/ and _Packs/ into rig_25/ (legacy bone count).

function migrateToRigFolders(outputDir, onProgress) {
  const rigDir      = path.join(outputDir, `rig_${LEGACY_BONES}`);
  const oldAnimDir  = path.join(outputDir, 'Animations');
  const newAnimDir  = path.join(rigDir, 'Animations');
  const oldPacksDir = path.join(outputDir, '_Packs');
  const newPacksDir = path.join(rigDir, '_Packs');
  const oldLibFile  = path.join(outputDir, 'animation-library.json');
  const newLibFile  = getLibraryFile(outputDir, LEGACY_BONES);
  let migrated = false;

  if (fs.existsSync(oldAnimDir) && !fs.existsSync(newAnimDir)) {
    try {
      if (!fs.existsSync(rigDir)) fs.mkdirSync(rigDir, { recursive: true });
      fs.renameSync(oldAnimDir, newAnimDir);
      migrated = true;
      writeLog(`MIGRATE: Animations/ → rig_${LEGACY_BONES}/Animations/`);
    } catch (err) { writeLog(`MIGRATE ERR Animations: ${err.message}`); }
  }

  if (fs.existsSync(oldPacksDir) && !fs.existsSync(newPacksDir)) {
    try {
      if (!fs.existsSync(rigDir)) fs.mkdirSync(rigDir, { recursive: true });
      fs.renameSync(oldPacksDir, newPacksDir);
      migrated = true;
      writeLog(`MIGRATE: _Packs/ → rig_${LEGACY_BONES}/_Packs/`);
    } catch (err) { writeLog(`MIGRATE ERR _Packs: ${err.message}`); }
  }

  if (fs.existsSync(oldLibFile) && !fs.existsSync(newLibFile)) {
    try {
      const entries = loadLibrary(oldLibFile);
      for (const e of Object.values(entries)) {
        if (e.fbx_file && !e.fbx_file.startsWith('rig_')) {
          e.fbx_file = `rig_${LEGACY_BONES}/${e.fbx_file}`;
        }
        if (!e.rig_bones) e.rig_bones = LEGACY_BONES;
      }
      saveLibrary(entries, newLibFile);
      fs.unlinkSync(oldLibFile);
      migrated = true;
      writeLog(`MIGRATE: animation-library.json → animation-library-${LEGACY_BONES}.json`);
    } catch (err) { writeLog(`MIGRATE ERR library: ${err.message}`); }
  }

  if (migrated) {
    const msg = `Migrated existing animations to rig_${LEGACY_BONES}/ folder (${LEGACY_BONES} bones).`;
    writeLog(msg);
    onProgress?.({ type: 'log', message: msg });
  }
}

// ── Pack handler ─────────────────────────────────────────────────────

async function downloadPack(bearer, characterId, anim, index, total, outputDir, gifDir, packMap, libraryEntries, onProgress, rigBones, rigDir, health, abortSignal) {
  const packDesc = anim.description || anim.name || anim.id;
  const result   = { downloaded: 0, exists: 0, failed: 0 };

  const product = await getProduct(bearer, anim.id, characterId);
  const details = product.details || {};

  if (details.motions && Array.isArray(details.motions) && details.motions.length > 0) {
    const packLabel   = sanitize(product.name || packDesc.substring(0, 40));
    const packFbxDir  = path.join(rigDir, '_Packs', packLabel);
    const packGifDir  = path.join(gifDir, '_Packs', packLabel);
    if (!fs.existsSync(packFbxDir)) fs.mkdirSync(packFbxDir, { recursive: true });
    if (!fs.existsSync(packGifDir)) fs.mkdirSync(packGifDir, { recursive: true });

    onProgress?.({ type: 'log', message: `[${index}/${total}] Pack "${packLabel}" — ${details.motions.length} animations` });
    writeLog(`PACK [${index}/${total}] "${packLabel}" — ${details.motions.length} animations`);

    // Pack-level thumbnail as fallback for individual motions
    const packThumb    = product.thumbnail            || anim.thumbnail            || null;
    const packThumbGif = product.thumbnail_animated   || anim.thumbnail_animated   || null;

    // Build map: motionName -> product_id (from cache, for individual thumbnails)
    const motionProductIds = {};
    if (Array.isArray(anim.motions)) {
      anim.motions.forEach(m => { if (m.product_id) motionProductIds[m.name] = m.product_id; });
    }

    for (const motion of details.motions) {
      if (abortSignal?.aborted) break;
      const motionName = motion.name;
      const filename   = sanitize(motionName) + '.fbx';
      const gifName    = sanitize(motionName) + '.gif';
      const fbxPath    = path.join(packFbxDir, filename);
      const gifPath    = path.join(packGifDir, gifName);

      // Check flat folder — move if unambiguously ours
      const flatPath = path.join(rigDir, filename);
      if (!fs.existsSync(fbxPath) && fs.existsSync(flatPath) && packMap[filename] === packLabel) {
        try { fs.renameSync(flatPath, fbxPath); writeLog(`MOVED "${filename}" → _Packs/${packLabel}/`); } catch { /* will re-download */ }
      }

      const fbxExists = fs.existsSync(fbxPath);
      const gifExists = fs.existsSync(gifPath);

      // Get individual GIF URL — fetch product thumbnail if we have product_id
      async function getMotionGifUrl() {
        const pid = motionProductIds[motionName];
        if (pid) {
          try {
            const mp = await getProduct(bearer, pid, characterId);
            return mp.thumbnail_animated || mp.thumbnail || packThumbGif;
          } catch { /* fall back to pack thumbnail */ }
        }
        return packThumbGif;
      }

      if (fbxExists) {
        result.exists++;
        onProgress?.({ type: 'exists', index, total, name: `${packLabel}/${filename}` });

        // Download individual GIF if missing
        if (!gifExists) {
          const gifUrl = await getMotionGifUrl();
          if (gifUrl) await downloadGif(gifUrl, gifPath);
        }

        // Update library entry
        const _existsId = motion.product_id || `${anim.id}_${sanitize(motionName)}`;
        upsertLibraryEntry(libraryEntries, {
          id:                 _existsId,
          motion_id:          motion.motion_id  || null,
          source:             'mixamo',
          type:               'Motion',
          name:               motionName,
          description:        motionName,
          character_type:     anim.character_type || 'human',
          pack:               product.name || anim.name,
          pack_description:   anim.description || null,
          fbx_file:           rel(`rig_${rigBones}`, '_Packs', packLabel, filename),
          gif_file:           rel('_GIF', '_Packs', packLabel, gifName),
          fbx_downloaded:     true,
          gif_downloaded:     fs.existsSync(gifPath),
          thumbnail:          packThumb,
          thumbnail_animated: packThumbGif,
          ...(!libraryEntries[_existsId]?.rig_bones ? { rig_bones: rigBones, character_id: characterId } : {}),
        });
        continue;
      }

      try {
        onProgress?.({ type: 'exporting', index, total, name: `${motionName} (${packLabel})` });
        const bytes = await exportAndDownload(bearer, characterId, motion.gms_hash, motionName, fbxPath, abortSignal);
        health.ok();

        // Fetch individual GIF URL, fall back to pack thumbnail
        const motionGifUrl = await getMotionGifUrl();
        const gifOk = motionGifUrl ? await downloadGif(motionGifUrl, gifPath) : false;

        result.downloaded++;
        writeLog(`OK [${index}/${total}] pack_motion ${(bytes/1024/1024).toFixed(2)}MB "_Packs/${packLabel}/${filename}"`);
        onProgress?.({ type: 'done', index, total, name: `${packLabel}/${filename}`, bytes });

        upsertLibraryEntry(libraryEntries, {
          id:                 motion.product_id || `${anim.id}_${sanitize(motionName)}`,
          motion_id:          motion.motion_id  || null,
          source:             'mixamo',
          type:               'Motion',
          name:               motionName,
          description:        motionName,
          character_type:     anim.character_type || 'human',
          pack:               product.name || anim.name,
          pack_description:   anim.description || null,
          fbx_file:           rel(`rig_${rigBones}`, '_Packs', packLabel, filename),
          gif_file:           rel('_GIF', '_Packs', packLabel, gifName),
          fbx_downloaded:     true,
          gif_downloaded:     gifOk,
          thumbnail:          packThumb,
          thumbnail_animated: packThumbGif,
          rig_bones:          rigBones,
          character_id:       characterId,
        });

        await sleep(DELAY_BETWEEN_MS);
      } catch (err) {
        if (err instanceof FatalError) throw err;
        result.failed++;
        writeLog(`ERR [${index}/${total}] pack_motion "${motionName}" — ${err.message}`);
        onProgress?.({ type: 'error', index, total, name: motionName, error: err.message });
        health.fail(err); // may throw FatalError → stops the run
      }
    }

  } else if (details.gms_hash) {
    // Single animation with comma in name — goes to Animations/
    const animDir   = path.join(rigDir, 'Animations');
    const filename  = sanitize(packDesc) + '.fbx';
    const gifName   = sanitize(packDesc) + '.gif';
    const fbxPath   = path.join(animDir, filename);
    const gifPath   = path.join(gifDir,  gifName);
    const thumbGif  = anim.thumbnail_animated || null;

    if (!fs.existsSync(animDir)) fs.mkdirSync(animDir, { recursive: true });

    if (fs.existsSync(fbxPath)) {
      result.exists++;
      onProgress?.({ type: 'exists', index, total, name: filename });
      if (!fs.existsSync(gifPath) && thumbGif) await downloadGif(thumbGif, gifPath);

      upsertLibraryEntry(libraryEntries, {
        id: anim.id, motion_id: anim.motion_id, source: 'mixamo', type: anim.type,
        name: anim.name, description: packDesc, character_type: anim.character_type,
        pack: null, pack_description: null,
        fbx_file: rel(`rig_${rigBones}`, 'Animations', filename), gif_file: rel('_GIF', gifName),
        fbx_downloaded: true, gif_downloaded: fs.existsSync(gifPath),
        thumbnail: anim.thumbnail, thumbnail_animated: thumbGif,
        ...(!libraryEntries[anim.id]?.rig_bones ? { rig_bones: rigBones, character_id: characterId } : {}),
      });
    } else {
      onProgress?.({ type: 'exporting', index, total, name: packDesc });
      const bytes = await exportAndDownload(bearer, characterId, details.gms_hash, packDesc, fbxPath, abortSignal);
      health.ok();
      const gifOk = thumbGif ? await downloadGif(thumbGif, gifPath) : false;

      result.downloaded++;
      writeLog(`OK [${index}/${total}] ${(bytes/1024/1024).toFixed(2)}MB "Animations/${filename}"`);
      onProgress?.({ type: 'done', index, total, name: filename, bytes });

      upsertLibraryEntry(libraryEntries, {
        id: anim.id, motion_id: anim.motion_id, source: 'mixamo', type: anim.type,
        name: anim.name, description: packDesc, character_type: anim.character_type,
        pack: null, pack_description: null,
        fbx_file: rel(`rig_${rigBones}`, 'Animations', filename), gif_file: rel('_GIF', gifName),
        fbx_downloaded: true, gif_downloaded: gifOk,
        thumbnail: anim.thumbnail, thumbnail_animated: thumbGif,
        rig_bones: rigBones, character_id: characterId,
      });
      await sleep(DELAY_BETWEEN_MS);
    }
  } else {
    throw new Error('No motions/gms_hash found in pack');
  }

  return result;
}

// ── Main download loop ────────────────────────────────────────────────

/**
 * Downloads all Mixamo animations for a character.
 * @param {Object} opts
 * @param {string} opts.bearer
 * @param {string} opts.characterId
 * @param {string} opts.outputDir       — folder for FBX files
 * @param {string} [opts.gifDir]        — folder for GIF files (default: Animations-GIF next to outputDir)
 * @param {AbortSignal} opts.abortSignal
 * @param {Function} opts.onProgress
 * @param {boolean} opts.forceRefresh
 * @param {number} [opts.rigBones]      — number of bones in the character rig (e.g. 65 = with fingers, 25 = no fingers)
 */
async function downloadAll({ bearer, characterId, outputDir, gifDir, abortSignal, onProgress, forceRefresh, rigBones }) {
  rigBones = parseInt(rigBones, 10) || 65;
  if (!outputDir) throw new Error('No output folder selected.');
  outputDir = path.resolve(outputDir);
  characterId = await resolveCharacterId(bearer, characterId, onProgress);
  writeLog(`RUN START character=${characterId} rig=${rigBones} out="${outputDir}"`);
  const rigDir         = getRigDir(outputDir, rigBones);
  const resolvedGifDir = gifDir || path.join(outputDir, '_GIF');
  const libraryFile    = getLibraryFile(outputDir, rigBones);

  // Load animation list
  let allAnims = forceRefresh ? null : loadCache();
  if (allAnims) {
    onProgress?.({ type: 'log', message: `Using cached animation list (${allAnims.length} animations).` });
    onProgress?.({ type: 'list', page: 1, totalPages: 1, count: allAnims.length });
  } else {
    allAnims = [];
    let page = 1, totalPages = 1;
    while (page <= totalPages) {
      if (abortSignal?.aborted) break;
      const data = await getAnimationList(bearer, page);
      totalPages = data?.pagination?.num_pages || 1;
      allAnims.push(...(data?.results || []));
      onProgress?.({ type: 'list', page, totalPages, count: allAnims.length });
      page++;
    }
    // Never cache a partial list (aborted mid-fetch) — it would hide animations for 24h
    if (abortSignal?.aborted) return { downloaded: 0, skipped: 0, exists: 0, failed: 0 };
    saveCache(allAnims);
  }

  // Migrate old flat structure (Animations/, _Packs/) → rig_25/ on first run
  migrateToRigFolders(outputDir, onProgress);

  // Ensure output dirs exist
  const animDir = path.join(rigDir, 'Animations');
  if (!fs.existsSync(outputDir))        fs.mkdirSync(outputDir,        { recursive: true });
  if (!fs.existsSync(rigDir))           fs.mkdirSync(rigDir,           { recursive: true });
  if (!fs.existsSync(animDir))          fs.mkdirSync(animDir,          { recursive: true });
  if (!fs.existsSync(resolvedGifDir))   fs.mkdirSync(resolvedGifDir,   { recursive: true });

  // Build pack map + auto-reorganize existing flat FBX files into rig dir
  const { packMap } = buildPackMap(allAnims);
  autoReorganize(outputDir, packMap, onProgress, rigDir);

  // Load existing library (incremental updates)
  const libraryEntries = loadLibrary(libraryFile);
  let libDirtyCount = 0;

  const stats = { downloaded: 0, skipped: 0, exists: 0, failed: 0 };
  const total  = allAnims.length;
  const health = createHealth(characterId);

  try {

    for (let i = 0; i < total; i++) {
      if (abortSignal?.aborted) {
        onProgress?.({ type: 'aborted', index: i + 1, total });
        break;
      }

      const anim   = allAnims[i];
      const name   = anim.description || anim.name || anim.id;
      const isPack = anim.type === 'MotionPack' || name.includes(',');

      try {
        if (isPack) {
          const packResult = await downloadPack(
            bearer, characterId, anim, i + 1, total,
            outputDir, resolvedGifDir, packMap, libraryEntries, onProgress, rigBones, rigDir, health, abortSignal
          );
          stats.downloaded += packResult.downloaded;
          stats.exists     += packResult.exists;
          stats.failed     += packResult.failed;
          onProgress?.({ type: 'statsUpdate', stats: { ...stats } });

          libDirtyCount++;
          if (libDirtyCount % LIBRARY_SAVE_EVERY === 0) saveLibrary(libraryEntries, libraryFile);
          continue;
        }

        // ── Regular animation ─────────────────────────────────────────
        const filename = sanitize(name) + '.fbx';
        const gifName  = sanitize(name) + '.gif';
        const fbxPath  = path.join(animDir,        filename);
        const gifPath  = path.join(resolvedGifDir, gifName);
        const thumbGif = anim.thumbnail_animated || null;

        if (fs.existsSync(fbxPath)) {
          stats.exists++;
          onProgress?.({ type: 'exists', index: i + 1, total, name: filename });

          // GIF might be missing
          if (!fs.existsSync(gifPath) && thumbGif) await downloadGif(thumbGif, gifPath);

          upsertLibraryEntry(libraryEntries, {
            id: anim.id, motion_id: anim.motion_id, source: 'mixamo', type: anim.type,
            name: anim.name, description: name, character_type: anim.character_type,
            pack: null, pack_description: null,
            fbx_file: rel(`rig_${rigBones}`, 'Animations', filename), gif_file: rel('_GIF', gifName),
            fbx_downloaded: true, gif_downloaded: fs.existsSync(gifPath),
            thumbnail: anim.thumbnail, thumbnail_animated: thumbGif,
            // Retroactively tag only if not already set (file existed before this feature)
            ...(!libraryEntries[anim.id]?.rig_bones ? { rig_bones: rigBones, character_id: characterId } : {}),
          });

          libDirtyCount++;
          if (libDirtyCount % LIBRARY_SAVE_EVERY === 0) saveLibrary(libraryEntries, libraryFile);
          continue;
        }

        onProgress?.({ type: 'exporting', index: i + 1, total, name });

        const product = await getProduct(bearer, anim.id, characterId);
        const bytes   = await exportAndDownload(bearer, characterId, product?.details?.gms_hash, name, fbxPath, abortSignal);
        health.ok();

        const gifOk = thumbGif ? await downloadGif(thumbGif, gifPath) : false;

        stats.downloaded++;
        writeLog(`OK [${i+1}/${total}] ${(bytes/1024/1024).toFixed(2)}MB "rig_${rigBones}/Animations/${filename}" gif:${gifOk}`);
        onProgress?.({ type: 'done', index: i + 1, total, name: filename, bytes });

        upsertLibraryEntry(libraryEntries, {
          id: anim.id, motion_id: anim.motion_id, source: 'mixamo', type: anim.type,
          name: anim.name, description: name, character_type: anim.character_type,
          pack: null, pack_description: null,
          fbx_file: rel(`rig_${rigBones}`, 'Animations', filename), gif_file: rel('_GIF', gifName),
          fbx_downloaded: true, gif_downloaded: gifOk,
          thumbnail: anim.thumbnail, thumbnail_animated: thumbGif,
          rig_bones: rigBones, character_id: characterId,
        });

        libDirtyCount++;
        if (libDirtyCount % LIBRARY_SAVE_EVERY === 0) saveLibrary(libraryEntries, libraryFile);

        await sleep(DELAY_BETWEEN_MS);
      } catch (err) {
        if (err instanceof FatalError) throw err;
        stats.failed++;
        writeLog(`ERR [${i+1}/${total}] "${name}" — ${err.message}`);
        onProgress?.({ type: 'error', index: i + 1, total, name, error: err.message });
        health.fail(err); // may throw FatalError → stops the run
        await sleep(1000);
      }
    }
  } catch (err) {
    writeLog(`FATAL — ${err.message}`);
    throw err;
  } finally {
    // Always persist progress, even when the run stops on a fatal error
    saveLibrary(libraryEntries, libraryFile);
    saveReadme(allAnims, outputDir);
    onProgress?.({ type: 'log', message: `Library saved: ${libraryFile}` });
  }

  writeLog(`RUN END downloaded=${stats.downloaded} exists=${stats.exists} failed=${stats.failed}`);
  return stats;
}

// ── Re-download all GIFs ─────────────────────────────────────────────
// Force-overwrites pack GIFs with individual thumbnails.
// Regular GIFs are skipped if they already exist.

async function downloadAllGifs({ bearer, characterId, outputDir, abortSignal, onProgress, rigBones }) {
  rigBones = parseInt(rigBones, 10) || 65;
  if (!outputDir) throw new Error('No output folder selected.');
  outputDir = path.resolve(outputDir);
  // Character ID is only needed for product lookups here — a missing one isn't fatal
  if (characterId && !UUID_RE.test(characterId.trim())) characterId = '';
  characterId = (characterId || '').trim() || (bearer ? await getPrimaryCharacterId(bearer) : null) || '';
  const gifDir = path.join(outputDir, '_GIF');

  const allAnims = loadCache();
  if (!allAnims) { throw new Error('No animation cache found. Run a full download first.'); }

  if (!fs.existsSync(gifDir)) fs.mkdirSync(gifDir, { recursive: true });

  // Load all rig libraries (GIFs are shared — update gif fields in every rig library)
  const libFiles = getAllLibraryFiles(outputDir);
  // Fallback: if no rig libraries yet, use current rig
  if (libFiles.length === 0) libFiles.push(getLibraryFile(outputDir, rigBones));
  const allLibraries = {};
  for (const lf of libFiles) allLibraries[lf] = loadLibrary(lf);

  // Combined lookup dict (entries are references into allLibraries)
  const libraryEntries = {};
  for (const entries of Object.values(allLibraries)) Object.assign(libraryEntries, entries);

  // Helper: apply gif update to all rig libraries that have this entry
  function updateGifInAllLibs(id, gifOk, gifFile, gifUrl) {
    for (const entries of Object.values(allLibraries)) {
      if (entries[id]) {
        entries[id].gif_downloaded = gifOk;
        entries[id].gif_file = gifFile;
        if (gifUrl) entries[id].thumbnail_animated = gifUrl;
      }
    }
  }

  // Build thumbnail map from regular animations (id → thumbnail_animated)
  // Many pack motions ARE also regular animations — their thumbnails are in the cache!
  const thumbCache = {};
  allAnims.filter(a => a.type !== 'MotionPack' && a.thumbnail_animated)
    .forEach(a => { thumbCache[a.id] = a.thumbnail_animated; });

  // Deduplicate packs
  const seenPacks  = new Set();
  const uniquePacks = [];
  const regularAnims = [];
  for (const anim of allAnims) {
    if (anim.type === 'MotionPack' && Array.isArray(anim.motions) && anim.motions.length > 0) {
      const key = anim.name + '|' + anim.motions.length;
      if (!seenPacks.has(key)) { seenPacks.add(key); uniquePacks.push(anim); }
    } else {
      regularAnims.push(anim);
    }
  }

  const total = regularAnims.length + uniquePacks.reduce((s, p) => s + p.motions.length, 0);
  let done = 0, downloaded = 0, skipped = 0, failed = 0;

  function progress(name, isNew) {
    done++;
    if (isNew) downloaded++; else skipped++;
    onProgress?.({ type: 'gif-progress', done, total, downloaded, skipped, failed, name });
  }

  // ── Regular animations ─────────────────────────────────────────
  for (const anim of regularAnims) {
    if (abortSignal?.aborted) break;
    const baseName = sanitize(anim.description || anim.name);
    const gifPath  = path.join(gifDir, baseName + '.gif');

    if (fs.existsSync(gifPath)) { progress(baseName, false); continue; }

    const ok = anim.thumbnail_animated ? await downloadGif(anim.thumbnail_animated, gifPath) : false;
    if (!ok) failed++;
    progress(baseName, ok);

    // Update library (all rig variants)
    updateGifInAllLibs(anim.id, ok, rel('_GIF', baseName + '.gif'), null);
  }

  // ── Pack motions — force individual thumbnails ──────────────────
  for (const pack of uniquePacks) {
    if (abortSignal?.aborted) break;
    const packLabel  = sanitize(pack.name);
    const packGifDir = path.join(gifDir, '_Packs', packLabel);
    if (!fs.existsSync(packGifDir)) fs.mkdirSync(packGifDir, { recursive: true });

    for (const motion of pack.motions) {
      if (abortSignal?.aborted) break;
      const baseName = sanitize(motion.name);
      const gifPath  = path.join(packGifDir, baseName + '.gif');
      const entryId  = motion.product_id || `${pack.id}_${baseName}`; // must match downloadPack ids

      // Get individual GIF URL:
      // 1. From cache (if this motion is also a standalone product) — no API call needed
      // 2. From product API (if bearer available and not in cache)
      // 3. Fallback to pack thumbnail
      let gifUrl = thumbCache[motion.product_id] || null;

      if (!gifUrl && motion.product_id && bearer && characterId) {
        try {
          const mp = await getProduct(bearer, motion.product_id, characterId);
          gifUrl = mp.thumbnail_animated || mp.thumbnail || null;
          if (gifUrl) thumbCache[motion.product_id] = gifUrl; // cache for next time
          await sleep(30);
        } catch { /* ignore */ }
      }

      if (!gifUrl) gifUrl = pack.thumbnail_animated || null;

      const ok = gifUrl ? await downloadGif(gifUrl, gifPath) : false;
      if (!ok) failed++;
      progress(`${packLabel}/${baseName}`, ok);

      // Update all rig libraries
      updateGifInAllLibs(entryId, ok, rel('_GIF', '_Packs', packLabel, baseName + '.gif'), gifUrl || null);
    }
  }

  // Save all rig libraries
  for (const [lf, entries] of Object.entries(allLibraries)) saveLibrary(entries, lf);
  saveReadme(allAnims, outputDir);
  return { downloaded, skipped, failed, total };
}

module.exports = { downloadAll, downloadAllGifs, sanitize, UUID_RE };
