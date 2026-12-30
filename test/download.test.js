const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { downloadAll, downloadAllGifs } = require('../src/downloader');
const { createJobs } = require('../src/jobs');
const { buildCatalog } = require('../src/catalog');
const { saveLibrary, loadLibrary, openLibrary } = require('../src/storage');

const characterId = '02233445-6677-8899-aabb-ccddeeff0011';
const walk = { id: 'walk', name: 'Walk', type: 'Motion', description: 'Walking', thumbnail_animated: 'https://cdn.example/walk.gif' };
const pack = { id: 'set', name: 'Set', type: 'MotionPack',
  motions: [{ name: 'Walk', product_id: 'walk' }] };
const ok = value => Response.json(value);

function fixture(rows = [walk]) {
  const root = path.resolve('.claude-gui-temp/scratch/download-tests');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'batch-'));
  const opts = { outputDir: dir, dataDir: dir, characterId, bearer: 'test-only', rigBones: 65 };
  const write = (name, value) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  write('animations-cache.json', JSON.stringify({ timestamp: Date.now(), anims: rows }));
  const library = path.join(dir, 'animation-library-65.json');
  return { dir, opts, library, write };
}

test('standalone and pack identities are independent, repeated names and rows never share a file', () => {
  const { items } = buildCatalog([walk, walk, { ...walk, id: 'other' },
    { ...pack, motions: [...pack.motions, { name: 'Walk', product_id: 'other' }] }], 65);
  assert.equal(items.length, 4);
  for (const key of ['id', 'fbx_file', 'gif_file']) assert.equal(new Set(items.map(i => i.row[key])).size, 4);
  assert.equal(items[2].row.standalone_duplicate.id, 'walk');
  assert.equal(items[0].row.fbx_file, 'rig_65/Animations/Walking.fbx');
  assert.deepEqual(items[0].row.also_in_packs, ['Set']);
});

test('full export, resume, shared preview, clean checkpoint and no requests for completed packs', async () => {
  const { dir, opts, library, write } = fixture([walk, walk, pack]);
  const requests = [];
  opts.fetchImpl = async (url, init) => {
    requests.push(url);
    if (url.includes('/products/walk?')) return ok({ details: { gms_hash: { params: [] } } });
    if (url.endsWith('export')) {
      assert.equal(JSON.parse(init.body).character_id, characterId);
      return ok({});
    }
    if (url.endsWith('monitor')) return ok({ status: 'completed', job_result: 'https://cdn.example/file.fbx' });
    if (url.endsWith('.fbx')) return new Response('Kaydara FBX Binary  \0');
    if (url.endsWith('.gif')) return new Response('GIF89a');
    throw new Error('Unexpected request');
  };
  write('rig_65/_Packs/Set/Walk.fbx', 'original');
  write('rig_65/Animations/Walking.fbx', '');
  const first = await downloadAll(opts);
  assert.equal(first.downloaded, 1);
  assert.equal(first.exists, 1);
  assert.equal(first.packs, 1);
  assert.equal(requests.filter(url => url.includes('/products/')).length, 1);
  assert.equal(loadLibrary(library).set_Walk.gif_downloaded, true);
  assert.ok(fs.existsSync(path.join(dir, 'LIBRARY_README.md')));
  const before = fs.statSync(library).mtimeMs;
  requests.length = 0;
  const second = await downloadAll(opts);
  assert.equal(second.exists, 2);
  assert.deepEqual(requests, []);
  assert.equal(fs.statSync(library).mtimeMs, before);
});

test('GIF counts are exclusive and existing previews repair all rig indexes', async () => {
  const { opts, library, write, dir } = fixture([walk, { ...walk, id: 'jump', description: 'Jump', thumbnail_animated: null }]);
  const lib25 = path.join(dir, 'animation-library-25.json');
  for (const file of [library, lib25]) saveLibrary({ walk: { id: 'walk', gif_downloaded: false } }, file);
  write('_GIF/Walking.gif', 'GIF89a');
  const stats = await downloadAllGifs(opts);
  assert.deepEqual(stats, { total: 2, skipped: 1, failed: 1, downloaded: 0 });
  for (const file of [library, lib25]) assert.equal(loadLibrary(file).walk.gif_downloaded, true);
});

test('invalid library contents are preserved', async () => {
  const { opts, write, library } = fixture();
  for (const broken of ['{', '{}', '{"animations":[{}]}', '{"animations":[{"id":"a"},{"id":"a"}]}']) {
    write('animation-library-65.json', broken);
    await assert.rejects(downloadAll(opts), /library|animation/i);
    assert.equal(fs.readFileSync(library, 'utf8'), broken);
  }
});

test('preview repair overlaps at most three independent transfers and finishes before returning', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ ...walk, id: String(i), description: 'Walk ' + i }));
  const { opts } = fixture(rows);
  let active = 0, peak = 0;
  opts.fetchImpl = async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return new Response('GIF89a');
  };
  assert.equal((await downloadAllGifs(opts)).downloaded, 8);
  assert.equal(peak, 3);
  assert.equal(active, 0);
});

test('incomplete catalog and cancellation never replace the previous cache', async () => {
  const { opts, dir } = fixture();
  const file = path.join(dir, 'animations-cache.json');
  const before = fs.readFileSync(file, 'utf8');
  opts.forceRefresh = true;
  opts.fetchImpl = async () => ok({ results: [] });
  await assert.rejects(downloadAll(opts), /Incomplete/);
  const stop = new AbortController();
  opts.abortSignal = stop.signal;
  opts.fetchImpl = async () => ok({ results: [walk], pagination: { num_pages: 2 } });
  opts.onProgress = () => stop.abort();
  const stats = await downloadAll(opts);
  assert.equal(stats.failed, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('a reordered refresh keeps the previous owner of a shared filename', async () => {
  const { loadCatalog } = require('../src/catalog');
  const other = { ...walk, id: 'other' };
  const { opts } = fixture([walk, other]);
  const rows = await loadCatalog({ getAnimationList: async () => ({ results: [other, walk] }) },
    { ...opts, forceRefresh: true });
  const { items } = buildCatalog(rows, 25);
  assert.equal(items.find(i => i.row.id === 'walk').row.gif_file, '_GIF/Walking.gif');
});

test('fatal authentication errors flush completed rows', async () => {
  const { opts, write, library } = fixture([walk, { ...walk, id: 'run', description: 'Running' }]);
  write('rig_65/Animations/Walking.fbx', 'original');
  write('_GIF/Walking.gif', 'preview');
  opts.fetchImpl = async () => new Response('', { status: 401 });
  await assert.rejects(downloadAll(opts), /401|expired/i);
  assert.equal(loadLibrary(library).walk.fbx_downloaded, true);
});

test('failed atomic saves clean up sibling parts and surface the error', () => {
  const { dir, library } = fixture();
  const index = openLibrary(library);
  index.update({ id: 'new' });
  fs.mkdirSync(library);
  assert.throws(() => index.flush());
  assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.part')).length, 0);
});

test('the worker allows one job at a time and cleans up after completion', async () => {
  const { opts, write } = fixture();
  write('_GIF/Walking.gif', 'existing');
  const jobs = createJobs(() => {});
  const result = jobs.start(true, opts);
  assert.equal(jobs.busy(), true);
  assert.equal((await jobs.start(true, opts)).ok, false);
  assert.equal((await result).stats.skipped, 1);
  assert.equal(jobs.busy(), false);
});

test('one product request serves repeated motion names and API order does not select the wrong GMS', async () => {
  const { opts, library } = fixture([{ ...pack, motions: [
    { name: 'Walk', product_id: 'a' }, { name: 'Walk', product_id: 'b' },
  ] }]);
  const hashes = [];
  let packs = 0;
  opts.fetchImpl = async (url, init) => {
    if (url.includes('/products/set?')) {
      packs++;
      return ok({ details: { motions: ['b','a'].map(id => ({
        name: 'Walk', product_id: id, gms_hash: { hash: id, params: [] },
      })) } });
    }
    if (url.includes('/products/')) return ok({});
    if (url.endsWith('export')) {
      hashes.push(JSON.parse(init.body).gms_hash[0].hash);
      return ok({});
    }
    if (url.endsWith('monitor')) return ok({ status: 'completed', job_result: 'https://cdn.example/file.fbx' });
    return new Response('Kaydara FBX Binary  \0');
  };
  assert.equal((await downloadAll(opts)).downloaded, 2);
  assert.deepEqual(hashes, ['a','b']);
  assert.equal(packs, 1);
  assert.equal(Object.keys(loadLibrary(library)).length, 2);
});

test('an HTML error page cannot overwrite an existing pack preview', async () => {
  const { opts, write, dir } = fixture([pack]);
  write('_GIF/_Packs/Set/Walk.gif', 'GIF89a');
  opts.fetchImpl = async url => url.includes('/products/')
    ? ok({ thumbnail_animated: 'https://cdn.example/broken.gif' })
    : new Response('<html>error</html>', { headers: { 'content-type': 'text/html' } });
  assert.equal((await downloadAllGifs(opts)).failed, 1);
  assert.equal(fs.readFileSync(path.join(dir, '_GIF/_Packs/Set/Walk.gif'), 'utf8'), 'GIF89a');
});
