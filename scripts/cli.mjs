import path from 'node:path';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { downloadAll, downloadAllGifs } from '../src/downloader.js';
import { parseRig } from '../src/catalog.js';
import { readCache, DEFAULT_DATA_DIR } from '../src/storage.js';

export function options(command) {
  const { values, positionals } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      output: { type: 'string', short: 'o' },
      rig: { type: 'string' },
      ...(command === 'download' && { refresh: { type: 'boolean' } }),
      ...(command === 'reorganize' && { move: { type: 'boolean' } }),
    },
    allowPositionals: true,
  });
  const download = command === 'download';
  if (values.help) {
    const extra = download ? ' [--refresh]' : command === 'reorganize' ? ' [--move]' : '';
    console.log('node scripts/' + command + '.mjs [--output folder] [--rig 65]' + extra);
    if (command === 'reorganize') console.log('Preview by default. Use --move to apply.');
    else console.log('Use MIXAMO_TOKEN and MIXAMO_CHARACTER for authenticated requests.');
    process.exit(0);
  }
  if (positionals.length > 1 || (!download && values.output && positionals.length)) throw new Error('Unexpected arguments. Use --help.');
  const dir = values.output || (!download && positionals[0]) || path.join(DEFAULT_DATA_DIR, 'Animations');
  const characterId = process.env.MIXAMO_CHARACTER?.trim();
  const token = (download && positionals[0]) || process.env.MIXAMO_TOKEN || '';
  if (download && positionals[0]) console.warn('Prefer MIXAMO_TOKEN to avoid saving credentials in shell history.');
  if (!download && token && !characterId) console.warn('Set MIXAMO_CHARACTER to enable product lookups.');
  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  return {
    outputDir: path.resolve(dir), rigBones: parseRig(values.rig), characterId,
    bearer: download || characterId ? token.trim().replace(/^["']|["']$/g, '') : '',
    forceRefresh: values.refresh, move: values.move, abortSignal: abort.signal,
    onProgress(event) {
      if (event.type === 'error') console.error(event.name, event.error);
      else if (event.message) console.log(event.message);
      else if (event.type === 'done') console.log('Saved', event.name);
    },
  };
}

export function cachedRows() {
  const rows = readCache(DEFAULT_DATA_DIR, Infinity);
  if (!rows) throw new Error('Missing or invalid catalog. Run the full downloader first.');
  return rows;
}

export async function download(gifs) {
  const opts = options(gifs ? 'download-gifs' : 'download');
  if (!gifs && !opts.bearer && stdin.isTTY) {
    const rl = createInterface({ input: stdin, output: stdout });
    try { opts.bearer = (await rl.question('Mixamo access token (visible): ')).trim().replace(/^["']|["']$/g, ''); }
    finally { rl.close(); }
  }
  if (!gifs && !opts.bearer) throw new Error('Set MIXAMO_TOKEN.');
  const stats = await (gifs ? downloadAllGifs : downloadAll)(opts);
  console.log(stats);
  if (opts.abortSignal.aborted) process.exitCode = 130;
  else if (stats.failed) process.exitCode = 1;
}

export function fatal(error) {
  console.error(error.message);
  process.exitCode = 1;
}
