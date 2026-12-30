const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const timers = require('node:timers/promises');
const { createClient, UUID_RE, HttpError, FatalError, CHARACTER_MSG, sleep } = require('../src/network');

const API = 'https://www.mixamo.com/api/v1';
const CHARACTER = '12345678-1234-1234-1234-123456789abc';
const FBX = 'https://assets.example/motion.fbx';
const GIF = 'https://assets.example/preview.gif';
const SCRATCH = path.join(__dirname, '..', '.claude-gui-temp', 'scratch', 'network');

async function fixture(t) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, 'case-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, fbx: path.join(dir, 'motion.fbx'), gif: path.join(dir, 'preview.gif') };
}

function mockClient(responses, abortSignal) {
  const calls = [];
  const client = createClient({
    bearer: 'test-token',
    abortSignal,
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init });
      const result = responses[calls.length - 1];
      if (result instanceof Error) throw result;
      return result;
    }
  });
  return { client, calls };
}

function recordSleeps(t) {
  const waits = [];
  t.mock.method(timers, 'setTimeout', async ms => { waits.push(ms); });
  return waits;
}

function exportResponses(url = FBX) {
  return [Response.json({}), Response.json({ status: 'completed', job_result: url })];
}

test('bound methods keep the Mixamo URLs, headers and character resolution events', async () => {
  const { client, calls } = mockClient([
    Response.json({ results: [] }), Response.json({ id: 1 }), Response.json({ primary_character_id: CHARACTER })
  ]);
  const { getAnimationList, getProduct, resolveCharacterId } = client;
  assert.deepEqual(await getAnimationList(3), { results: [] });
  assert.deepEqual(await getProduct('a/b', 'b&c'), { id: 1 });
  assert.match(CHARACTER, UUID_RE);
  assert.match(CHARACTER_MSG(CHARACTER), /Export returned 404/);
  assert.equal(await resolveCharacterId(` ${CHARACTER} `), CHARACTER);
  await assert.rejects(resolveCharacterId('invalid'), FatalError);
  assert.equal(calls.length, 2);
  const events = [];
  assert.equal(await resolveCharacterId('', event => events.push(event)), CHARACTER);
  assert.deepEqual(events, [
    { type: 'character', characterId: CHARACTER },
    { type: 'log', message: `Using your Mixamo primary character: ${CHARACTER}` }
  ]);
  assert.deepEqual(calls.map(call => call.url), [
    `${API}/products?page=3&limit=96&order=&type=Motion%2CMotionPack&query=`,
    `${API}/products/a%2Fb?similar=0&character_id=b%26c`,
    `${API}/characters/primary`
  ]);
  for (const { headers } of calls) {
    assert.deepEqual(headers, {
      Accept: 'application/json', 'Content-Type': 'application/json',
      Authorization: 'Bearer test-token', 'X-Api-Key': 'mixamo2'
    });
  }
});

test('API auth errors are fatal even for primary lookup, while GIF denial returns false', async t => {
  const waits = recordSleeps(t);
  const cancelled = [];
  const responses = [401, 403, 403].map(status => new Response(new ReadableStream({
    cancel() { cancelled.push(status); }
  }), { status }));
  const { client, calls } = mockClient(responses);
  await assert.rejects(client.getAnimationList(1), FatalError);
  await assert.rejects(client.getPrimaryCharacterId(), FatalError);
  assert.equal(await client.downloadGif(GIF, (await fixture(t)).gif), false);
  assert.equal(calls[2].headers, undefined);
  assert.deepEqual(cancelled, [401, 403, 403]);
  assert.deepEqual(waits, []);
});

test('export 404 retains the status and label used by the run health tracker', async t => {
  const { client, calls } = mockClient([new Response('missing', { status: 404 })]);
  const { fbx } = await fixture(t);
  await assert.rejects(client.exportAndDownload(CHARACTER, {}, 'Walk', fbx), err =>
    err instanceof HttpError && err.status === 404 && err.message === 'Export failed: 404');
  assert.equal(calls.length, 1);
});

test('retries 429 and 5xx, bounds Retry-After seconds and dates, cancels even the final body', async t => {
  const waits = recordSleeps(t);
  const now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, 'now', () => now);
  const cancelled = [];
  const responses = ['2', new Date(now + 5000).toUTCString(), '99999999', '1'].map((value, i) =>
    new Response(new ReadableStream({ cancel() { cancelled.push(i); } }), {
      status: i === 0 ? 429 : 503, headers: { 'Retry-After': value }
    }));
  const { client, calls } = mockClient(responses);
  await assert.rejects(client.getProduct('motion', CHARACTER), err => err instanceof HttpError && err.status === 503);
  assert.equal(calls.length, 4);
  assert.deepEqual(cancelled, [0, 1, 2, 3]);
  assert.deepEqual(waits, [2000, 5000, 30000]);
});

test('future dates are capped, past dates retry immediately and malformed headers use backoff', async t => {
  const waits = recordSleeps(t);
  const now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, 'now', () => now);
  const responses = [new Date(now + 3600000).toUTCString(), new Date(now - 1000).toUTCString(), 'invalid']
    .map(value => new Response(null, { status: 429, headers: { 'Retry-After': value } }));
  const { client } = mockClient([...responses, Response.json({ results: [] })]);
  assert.deepEqual(await client.getAnimationList(1), { results: [] });
  assert.deepEqual(waits, [30000, 0, 9000]);
});

test('network failures sleep only between attempts and primary lookup remains best effort', async t => {
  const waits = recordSleeps(t);
  const { client, calls } = mockClient(Array(6).fill(new TypeError('offline')));
  await assert.rejects(client.getAnimationList(1), /List failed: offline/);
  assert.deepEqual(waits, [1500, 3000, 4500]);
  assert.equal(await client.getPrimaryCharacterId(), null);
  assert.equal(calls.length, 6);
  assert.deepEqual(waits, [1500, 3000, 4500, 1500]);
});

test('sleep and primary lookup respect cancellation before work begins and while waiting', async () => {
  const controller = new AbortController();
  const { signal } = controller;
  const waiting = sleep(60000, signal);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await assert.rejects(sleep(1000, signal), { name: 'AbortError' });
  const { client, calls } = mockClient([], signal);
  await assert.rejects(client.getPrimaryCharacterId(), { name: 'AbortError' });
  assert.equal(calls.length, 0);
});

test('abort interrupts an in-flight request and discards a late response without retrying', async t => {
  const waits = recordSleeps(t);
  const controller = new AbortController();
  let deliver;
  const late = new Promise(resolve => { deliver = resolve; });
  const { client, calls } = mockClient([late], controller.signal);
  const pending = client.getPrimaryCharacterId();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const cancel = t.mock.fn();
  deliver(new Response(new ReadableStream({ cancel })));
  await timers.setImmediate();
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
});

test('abort interrupts Retry-After and monitor polling without another fetch', async t => {
  const { fbx } = await fixture(t);
  for (const responses of [
    [new Response(null, { status: 429, headers: { 'Retry-After': '20' } })],
    [Response.json({}), Response.json({ status: 'pending' }, { status: 202 })]
  ]) {
    const controller = new AbortController();
    const { client, calls } = mockClient(responses, controller.signal);
    const pending = responses.length === 1
      ? client.getAnimationList(1)
      : client.exportAndDownload(CHARACTER, {}, 'Walk', fbx);
    await timers.setImmediate();
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(calls.length, responses.length);
  }
});

test('the request deadline covers stalled JSON after the headers arrive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, calls } = mockClient([
    { ok: true, json: () => new Promise(() => {}) },
    Response.json({ results: [] })
  ]);
  const pending = client.getAnimationList(1);
  await timers.setImmediate();
  t.mock.timers.tick(30000);
  await timers.setImmediate();
  assert.equal(calls[0].signal.aborted, true);
  t.mock.timers.tick(1500);
  assert.deepEqual(await pending, { results: [] });
  assert.equal(calls.length, 2);
});

test('export preserves the payload, polls, follows HTTPS redirects and streams both file types', async t => {
  const { dir, fbx, gif } = await fixture(t);
  const waits = recordSleeps(t);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('first'));
      controller.enqueue(Buffer.from('second'));
      controller.close();
    }
  });
  const response = new Response(stream, { headers: { 'Content-Length': '11' } });
  const buffered = t.mock.method(response, 'arrayBuffer');
  const { client, calls } = mockClient([
    Response.json({}),
    Response.json({ status: 'pending' }, { status: 202 }),
    Response.json({ status: 'completed', job_result: FBX }),
    new Response(null, { status: 302, headers: { Location: '/final.fbx' } }),
    response,
    new Response('GIF89a')
  ]);
  const gms = { hash: 'walk', params: [['speed', 2], ['angle', 10]] };
  assert.equal(await client.exportAndDownload(CHARACTER, gms, 'Walk', fbx), 11);
  assert.equal(await client.downloadGif(GIF, gif), true);
  assert.equal(buffered.mock.callCount(), 0);
  assert.deepEqual(waits, [500]);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers['X-Requested-With'], 'XMLHttpRequest');
  assert.deepEqual(JSON.parse(calls[0].body), {
    character_id: CHARACTER, gms_hash: [{ hash: 'walk', params: '2,10' }],
    preferences: { format: 'fbx7', skin: 'false', fps: '30', reducekf: '0' },
    product_name: 'Walk', type: 'Motion'
  });
  assert.deepEqual(calls.map(call => call.url), [
    `${API}/animations/export`, `${API}/characters/${CHARACTER}/monitor`, `${API}/characters/${CHARACTER}/monitor`,
    FBX, 'https://assets.example/final.fbx', GIF
  ]);
  for (const call of calls.slice(3)) {
    assert.equal(call.headers, undefined);
    assert.equal(call.redirect, 'manual');
  }
  assert.equal(await readFile(fbx, 'utf8'), 'firstsecond');
  assert.equal(await readFile(gif, 'utf8'), 'GIF89a');
  assert.deepEqual((await readdir(dir)).sort(), ['motion.fbx', 'preview.gif']);
});

test('insecure asset URLs and redirect targets are rejected before contacting them', async t => {
  const { dir, fbx, gif } = await fixture(t);
  const insecure = 'http://assets.example/file';
  const { client, calls } = mockClient([
    ...exportResponses(insecure),
    new Response('redirect', { status: 302, headers: { Location: insecure } })
  ]);
  await assert.rejects(client.exportAndDownload(CHARACTER, {}, 'Walk', fbx), /HTTPS/);
  assert.equal(await client.downloadGif(insecure, gif), false);
  assert.equal(await client.downloadGif(GIF, gif), false);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.url.startsWith('https://')));
  assert.deepEqual(await readdir(dir), []);
});

function partialBody() {
  let source, started;
  const reading = new Promise(resolve => { started = resolve; });
  const stream = new ReadableStream({
    start(controller) {
      source = controller;
      controller.enqueue(Buffer.from('partial'));
    },
    // The first queued chunk has been taken by the file pipeline.
    pull() { started(); }
  });
  return { response: new Response(stream), reading, source };
}

for (const failure of ['abort', 'stream error']) {
  test(`FBX ${failure} removes the partial sibling and preserves the existing file`, async t => {
    const { dir, fbx } = await fixture(t);
    await writeFile(fbx, 'original');
    const { response, reading, source } = partialBody();
    const controller = new AbortController();
    const { client, calls } = mockClient([...exportResponses(), response], controller.signal);
    const pending = client.exportAndDownload(CHARACTER, {}, 'Walk', fbx);
    await reading;
    const during = await readdir(dir);
    assert.equal(during.length, 2);
    assert.ok(during.some(name => name.endsWith('.part')));
    assert.equal(await readFile(fbx, 'utf8'), 'original');
    if (failure === 'abort') {
      controller.abort();
      await assert.rejects(pending, { name: 'AbortError' });
    } else {
      source.error(new Error('connection lost'));
      await assert.rejects(pending, /connection lost/);
    }
    assert.equal(calls.length, 3);
    assert.equal(await readFile(fbx, 'utf8'), 'original');
    assert.deepEqual(await readdir(dir), ['motion.fbx']);
  });
}

test('a stalled GIF stream times out and cleans up on the last attempt', async t => {
  const { dir, gif } = await fixture(t);
  const { response, reading } = partialBody();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, calls } = mockClient([new Response(null, { status: 503 }), response]);
  const pending = client.downloadGif(GIF, gif);
  await timers.setImmediate();
  t.mock.timers.tick(3000);
  await reading;
  t.mock.timers.tick(30000);
  assert.equal(await pending, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].signal.aborted, true);
  assert.deepEqual(await readdir(dir), []);
});

test('empty or short bodies and rename failures leave no partial files', async t => {
  const { dir, fbx, gif } = await fixture(t);
  const { client } = mockClient([
    ...exportResponses(), new Response(''),
    new Response('short', { headers: { 'Content-Length': '100' } }),
    new Response('GIF89a')
  ]);
  await assert.rejects(client.exportAndDownload(CHARACTER, {}, 'Walk', fbx), /empty file/);
  assert.equal(await client.downloadGif(GIF, gif), false);
  await mkdir(gif);
  assert.equal(await client.downloadGif(GIF, gif), false);
  assert.deepEqual(await readdir(dir), ['preview.gif']);
  assert.deepEqual(await readdir(gif), []);
});
