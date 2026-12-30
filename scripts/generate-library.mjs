import fs from 'node:fs';
import path from 'node:path';
import { options, cachedRows, fatal } from './cli.mjs';
import { buildCatalog } from '../src/catalog.js';
import { createClient, FatalError, sleep } from '../src/network.js';
import { getLibraryFile } from '../src/layout.js';
import { hasFile, loadLibrary, saveLibrary, writeAtomic } from '../src/storage.js';
import { saveReadme } from '../src/library-readme.js';

function csvCell(value) {
  if (Array.isArray(value)) value = value.join('; ');
  if (value && typeof value === 'object') value = value.fbx_file || JSON.stringify(value);
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

async function generate() {
  const opts = options('generate-library');
  const { outputDir, rigBones, bearer, characterId, abortSignal } = opts;
  const file = getLibraryFile(outputDir, rigBones);
  const entries = loadLibrary(file);
  const { products, items } = buildCatalog(cachedRows(), rigBones);
  const client = createClient(opts);
  if (bearer) await client.resolveCharacterId(characterId);
  let missed = 0;
  for (const { row, productId } of items) {
    abortSignal.throwIfAborted();
    const previous = entries[row.id];
    row.fbx_downloaded = hasFile(path.join(outputDir, row.fbx_file));
    row.gif_downloaded = hasFile(path.join(outputDir, row.gif_file));
    if (row.pack && previous?.thumbnail_animated) row.thumbnail_animated = previous.thumbnail_animated;
    if (bearer && productId && previous?.fps == null) {
      try {
        const product = await client.getProduct(productId, characterId);
        row.fps = product.details?.fps ?? null;
        row.loop = product.details?.loop ?? null;
        row.thumbnail_animated = product.thumbnail_animated || row.thumbnail_animated;
      } catch (error) {
        if (error instanceof FatalError) throw error;
        missed++;
      }
      await sleep(80, abortSignal);
    }
    entries[row.id] = { ...previous, ...row, updated_at: new Date().toISOString() };
  }
  fs.mkdirSync(outputDir, { recursive: true });
  const animations = saveLibrary(entries, file);
  const headers = [
    'name', 'description', 'source', 'type', 'pack', 'pack_description',
    'also_in_packs', 'standalone_duplicate', 'fbx_file', 'gif_file', 'fbx_downloaded',
    'gif_downloaded', 'fps', 'loop', 'thumbnail_animated', 'id', 'motion_id', 'rig_bones',
  ];
  const csv = [headers.join(','), ...animations.map(row => headers.map(key => csvCell(row[key])).join(','))];
  writeAtomic(file.replace(/\.json$/, '.csv'), '\uFEFF' + csv.join('\r\n'));
  saveReadme(products, outputDir);
  console.log('Indexed', animations.length, 'animations in', file);
  if (missed) console.warn('Product lookups unavailable:', missed);
}

await generate().catch(fatal);
