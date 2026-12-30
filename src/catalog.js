const path = require('node:path');
const { sanitize, rel } = require('./layout');
const { readCache, validPage, writeAtomic } = require('./storage');

async function loadCatalog(client, { dataDir, forceRefresh, onProgress, abortSignal }) {
  const cached = !forceRefresh && readCache(dataDir);
  if (cached) {
    onProgress?.({ type: 'log', message: 'Using cached animation list.' });
    onProgress?.({ type: 'list', page: 1, totalPages: 1, count: cached.length });
    return cached;
  }
  const anims = [];
  let totalPages = 1;
  for (let page = 1; page <= totalPages; page++) {
    abortSignal?.throwIfAborted();
    const data = await client.getAnimationList(page);
    const pages = Number(data?.pagination?.num_pages ?? (page === 1 ? 1 : NaN));
    if (!validPage(data?.results) || !Number.isSafeInteger(pages) || pages < page ||
        pages > 10000 || (page > 1 && pages !== totalPages)) {
      throw new Error('Incomplete Mixamo catalog. Refresh the list and try again.');
    }
    totalPages = pages;
    anims.push(...data.results);
    onProgress?.({ type: 'list', page, totalPages, count: anims.length });
  }
  abortSignal?.throwIfAborted();
  // Keep the original owner of unsuffixed names across page reshuffles.
  // New products follow previously seen products, in their received order.
  const previous = readCache(dataDir, Infinity);
  if (previous) {
    const order = new Map(previous.map((anim, i) => [anim.id, i]));
    anims.sort((a, b) => (order.get(a.id) ?? previous.length) - (order.get(b.id) ?? previous.length));
  }
  try {
    writeAtomic(path.join(dataDir, 'animations-cache.json'), JSON.stringify({ timestamp: Date.now(), anims }));
  } catch (error) {
    onProgress?.({ type: 'log', message: 'Could not save the catalog cache. ' + error.message });
  }
  return anims;
}

function parseRig(value = 65) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 999) throw new Error('Rig must be between 1 and 999 bones.');
  return n;
}

// Repeated catalog pages share product IDs. Distinct motions can also have
// identical descriptions (even inside a single pack). Reserve legacy paths
// first, using a stable suffix for later collisions on Windows.
function buildCatalog(rows, bones) {
  const products = [...new Map(rows.map(a => [a.id, a])).values()];
  const used = new Map();
  const standalone = new Map();
  const items = [];
  const packs = new Set();
  // Use one ordering across all rigs. Old indexes can assign the same path
  // to multiple product IDs or omit motions, so they cannot decide ownership.
  const usedIds = new Set();

  function add(anim, motion, index) {
    const pack = motion ? anim.name || anim.id : null;
    const label = motion?.name || anim.description || anim.name || anim.id;
    const base = sanitize(label);
    const sub = motion ? ['_Packs', sanitize(pack)] : [];
    const dir = rel('rig_' + bones, ...(motion ? sub : ['Animations']));
    const productId = motion ? motion.product_id : anim.id;
    let id = motion ? anim.id + '_' + base : anim.id;
    let stem = base;
    let file = rel(dir, stem + '.fbx');
    const suffix = sanitize(productId || motion?.motion_id || String(index));
    if (motion && usedIds.has(id)) id += '_' + suffix;
    if (usedIds.has(id)) return;
    usedIds.add(id);
    for (let n = 1; used.has(file.toLowerCase()) && used.get(file.toLowerCase()) !== id; n++) {
      stem = base + ' [' + suffix + (n > 1 ? '-' + n : '') + ']';
      file = rel(dir, stem + '.fbx');
    }
    used.set(file.toLowerCase(), id);
    const duplicate = motion && standalone.get(productId);
    if (duplicate) {
      duplicate.also_in_packs ??= [];
      if (!duplicate.also_in_packs.includes(pack)) duplicate.also_in_packs.push(pack);
    }
    const row = {
      id, motion_id: motion?.motion_id || (motion ? null : anim.motion_id) || null,
      source: 'mixamo', type: 'Motion', name: motion?.name || anim.name || label,
      description: label, character_type: anim.character_type || 'human',
      pack, pack_description: pack ? anim.description || null : null,
      fbx_file: file, gif_file: rel('_GIF', ...sub, stem + '.gif'), rig_bones: bones,
      thumbnail: duplicate?.thumbnail || anim.thumbnail || null,
      thumbnail_animated: duplicate?.thumbnail_animated || anim.thumbnail_animated || null,
    };
    if (duplicate) {
      const { id, description, fbx_file, gif_file } = duplicate;
      row.standalone_duplicate = { id, description, fbx_file, gif_file };
    }
    if (!motion) standalone.set(anim.id, row);
    items.push({ row, anim, motion, index, productId });
  }

  const isPack = a => a.type === 'MotionPack' && a.motions?.length;
  for (const anim of products) if (!isPack(anim)) add(anim);
  for (const anim of products) {
    if (!isPack(anim)) continue;
    const key = anim.name + '|' + anim.motions.length;
    if (packs.has(key)) continue;
    packs.add(key);
    anim.motions.forEach((motion, i) => add(anim, motion, i));
  }
  return { products, items };
}

module.exports = { loadCatalog, buildCatalog, parseRig };
