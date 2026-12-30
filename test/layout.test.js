'use strict';

// Isolated tests for src/layout.js. Every test works in its own temp folder
// under the project scratch folder.
// storage.js is stubbed through Module._load, so these tests do not depend on
// (and never write to) src/storage.js or any real library.

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');
const Module = require('node:module');

const layout      = require('../src/layout');
const LAYOUT_FILE = path.resolve(__dirname, '..', 'src', 'layout.js');

function fixture(t) {
  const root = path.resolve(__dirname, '../.claude-gui-temp/scratch/layout');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  return dir;
}

function put(file, content = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

// Replace require('./storage') from layout.js for the duration of one test.
function stubStorage(t, storageOrThunk) {
  const orig = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === './storage' && parent && parent.filename === LAYOUT_FILE) {
      const value = typeof storageOrThunk === 'function' ? storageOrThunk() : storageOrThunk;
      if (value instanceof Error) throw value;
      return value;
    }
    return orig.call(this, request, parent, isMain);
  };
  t.after(() => { delete require.cache[LAYOUT_FILE]; Module._load = orig; });
  delete require.cache[LAYOUT_FILE];
}

function stubLibraryStorage({ failLoad = false, failSave = '', dropOnSave = false, writeJunk = false, silent = false } = {}) {
  return {
    loadLibrary(file) {
      if (failLoad) throw new Error('corrupt library');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const map = {};
      for (const e of data.animations || []) if (e && e.id) map[e.id] = e;
      return map;
    },
    saveLibrary(entries, file) {
      if (failSave) throw new Error(failSave);
      if (silent) return;
      if (writeJunk) { fs.writeFileSync(file, '{not json', 'utf8'); return; }
      const animations = Object.values(entries);
      if (dropOnSave) animations.pop();
      fs.writeFileSync(file, JSON.stringify({ summary: { total_animations: animations.length }, animations }, null, 2), 'utf8');
    }
  };
}

function collectLogs() {
  const lines = [];
  return { lines, onProgress: ev => { if (ev && ev.type === 'log') lines.push(ev.message); } };
}

// ── sanitize ──────────────────────────────────────────────────────────

test('sanitize preserves ordinary names exactly (v1.1 resume stays valid)', () => {
  assert.equal(layout.sanitize('Idle'), 'Idle');
  assert.equal(layout.sanitize('Idle (2)'), 'Idle (2)');
  assert.equal(layout.sanitize('Armature|mixamo.com|Layer0'), 'Armature_mixamo.com_Layer0');
  assert.equal(layout.sanitize('  Big   Step  '), 'Big Step');
  assert.equal(layout.sanitize('run_forward-v2'), 'run_forward-v2');
  assert.equal(layout.sanitize(42), '42');
});

test('sanitize replaces unsafe characters and control characters', () => {
  assert.equal(layout.sanitize('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
  assert.equal(layout.sanitize('a\u0000b\nc'), 'a_b_c');
  for (const bad of ['a/b', 'a\\b', '..\\..\\evil', '../../evil', 'a/../b']) {
    const out = layout.sanitize(bad);
    assert.ok(!/[\\/]/.test(out), `no separators in ${JSON.stringify(out)}`);
    assert.notEqual(out, '.');
    assert.notEqual(out, '..');
    assert.equal(path.basename(out), out);
  }
});

test('sanitize rejects empty names, dot names and trailing dots', () => {
  for (const input of [null, undefined, '', '   ', '.', '..', '...', ' . ']) {
    const out = layout.sanitize(input);
    assert.notEqual(out, '');
    assert.notEqual(out, '.');
    assert.notEqual(out, '..');
    if (!input || !String(input).trim() || /^[. ]+$/.test(String(input))) assert.equal(out, 'unnamed');
  }
  assert.equal(layout.sanitize('Run.'), 'Run');
  assert.equal(layout.sanitize('Run . '), 'Run');
  assert.equal(layout.sanitize('Run..'), 'Run');
  assert.equal(layout.sanitize('.hidden'), '.hidden'); // leading dot is legal
});

test('sanitize prefixes reserved Windows device names', () => {
  for (const name of ['CON', 'con', 'Con', 'PRN', 'aux', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9']) {
    assert.equal(layout.sanitize(name), '_' + name, name);
  }
  assert.equal(layout.sanitize('CON.fbx'), '_CON.fbx');
  assert.equal(layout.sanitize('nul.txt'), '_nul.txt');
  assert.equal(layout.sanitize('COM1 '), '_COM1');
  // legal look-alikes stay untouched
  assert.equal(layout.sanitize('COM0'), 'COM0');
  assert.equal(layout.sanitize('LPT10'), 'LPT10');
  assert.equal(layout.sanitize('CONSOLE'), 'CONSOLE');
  assert.equal(layout.sanitize('A_CON'), 'A_CON');
});

// ── rel / rig helpers ─────────────────────────────────────────────────

test('rel and rig helpers keep normal paths', () => {
  assert.equal(layout.rel('rig_25', 'Animations', 'Idle.fbx'), 'rig_25/Animations/Idle.fbx');
  assert.equal(layout.rel('_GIF', 'a.gif'), '_GIF/a.gif');
  assert.equal(layout.rel('single'), 'single');
  assert.equal(layout.getRigDir('/out', 25), path.join('/out', 'rig_25'));
  assert.equal(layout.getLibraryFile('/out', 30), path.join('/out', 'animation-library-30.json'));
});

test('getAllLibraryFiles lists only animation-library-{N}.json and tolerates a missing folder', t => {
  const dir = fixture(t);
  assert.deepEqual(layout.getAllLibraryFiles(path.join(dir, 'nope')), []);
  assert.deepEqual(layout.getAllLibraryFiles(dir), []);
  put(path.join(dir, 'animation-library-25.json'), '{}');
  put(path.join(dir, 'animation-library-7.json'), '{}');
  put(path.join(dir, 'animation-library.json'), '{}'); // legacy backup, not listed
  put(path.join(dir, 'notes.json'), '{}');
  put(path.join(dir, 'animation-library-x.json'), '{}');
  assert.deepEqual(layout.getAllLibraryFiles(dir), [
    path.join(dir, 'animation-library-25.json'),
    path.join(dir, 'animation-library-7.json')
  ]);
});

// ── buildPackMap ──────────────────────────────────────────────────────

test('buildPackMap maps unique pack motions and keeps regular animations', () => {
  const { packMap, regularSet } = layout.buildPackMap([
    { type: 'MotionPack', name: 'Dance Pack', motions: [{ name: 'Step A' }, { name: 'Step B' }] },
    { type: 'Motion', description: 'Idle' }
  ]);
  assert.deepEqual(packMap, { 'Step A.fbx': 'Dance Pack', 'Step B.fbx': 'Dance Pack' });
  assert.deepEqual([...regularSet], ['Idle.fbx']);
});

test('buildPackMap excludes shared, duplicated and sanitized-unsafe names', () => {
  const { packMap, regularSet } = layout.buildPackMap([
    { type: 'MotionPack', name: 'Pack One', motions: [{ name: 'Shared' }, { name: 'Only One' }] },
    { type: 'MotionPack', name: 'Pack Two', motions: [{ name: 'Shared' }] },
    { type: 'MotionPack', name: 'Pack One', motions: [{ name: 'Shared' }, { name: 'Only One' }] }, // duplicate pack
    { type: 'MotionPack', name: '..', motions: [{ name: 'CON' }, { name: '../../evil' }] },
    { type: 'Motion', description: 'Only One' } // same file name also standalone
  ]);
  assert.equal(packMap['Shared.fbx'], undefined);
  assert.equal(packMap['Only One.fbx'], undefined);
  assert.equal(packMap['CON.fbx'], undefined);
  assert.equal(packMap['_CON.fbx'], 'unnamed');
  assert.equal(packMap['.._.._evil.fbx'], 'unnamed');
  assert.ok(regularSet.has('Only One.fbx'));
  for (const name of Object.values(packMap)) {
    assert.equal(path.basename(name), name);
    assert.ok(!/[\\/]/.test(name));
  }
});

test('buildPackMap survives junk input', () => {
  assert.deepEqual(layout.buildPackMap(null), { regularSet: new Set(), packMap: {} });
  const { packMap } = layout.buildPackMap([null, 7, { type: 'MotionPack', name: 'P', motions: [null] }]);
  assert.deepEqual(packMap, { 'unnamed.fbx': 'P' });
});

// ── autoReorganize ────────────────────────────────────────────────────

test('autoReorganize moves known files, skips unknown flat files', t => {
  const out = fixture(t);
  const rig = path.join(out, 'rig_25');
  put(path.join(out, 'Step A.fbx'), 'pack');
  put(path.join(out, 'Idle.fbx'), 'anim');
  put(path.join(out, 'mystery.fbx'), 'unknown');
  const { lines, onProgress } = collectLogs();

  const res = layout.autoReorganize(out, { 'Step A.fbx': 'Dance Pack' }, onProgress, rig, new Set(['Idle.fbx']));

  assert.deepEqual(res, { movedPacks: 1, movedAnims: 1, conflicts: 0, skippedUnknown: 1, failed: 0 });
  assert.equal(read(path.join(rig, '_Packs', 'Dance Pack', 'Step A.fbx')), 'pack');
  assert.equal(read(path.join(rig, 'Animations', 'Idle.fbx')), 'anim');
  assert.equal(read(path.join(out, 'mystery.fbx')), 'unknown');
  assert.ok(!fs.existsSync(path.join(out, 'Step A.fbx')));
  assert.ok(!fs.existsSync(path.join(out, 'Idle.fbx')));
  assert.ok(lines.some(l => l.includes('Auto-reorganize: 1 files')));
});

test('autoReorganize never overwrites or deletes a conflicting file', t => {
  const out = fixture(t);
  const rig = path.join(out, 'rig_25');
  put(path.join(out, 'Idle.fbx'), 'source anim');
  put(path.join(rig, 'Animations', 'Idle.fbx'), 'existing anim');
  put(path.join(out, 'Step A.fbx'), 'source pack');
  put(path.join(rig, '_Packs', 'Dance', 'Step A.fbx'), 'existing pack');
  const { lines, onProgress } = collectLogs();

  const res = layout.autoReorganize(out, { 'Step A.fbx': 'Dance' }, onProgress, rig, new Set(['Idle.fbx']));

  assert.equal(res.conflicts, 2);
  assert.equal(res.movedPacks, 0);
  assert.equal(res.movedAnims, 0);
  assert.equal(res.failed, 0);
  assert.equal(read(path.join(out, 'Idle.fbx')), 'source anim');
  assert.equal(read(path.join(out, 'Step A.fbx')), 'source pack');
  assert.equal(read(path.join(rig, 'Animations', 'Idle.fbx')), 'existing anim');
  assert.equal(read(path.join(rig, '_Packs', 'Dance', 'Step A.fbx')), 'existing pack');
  assert.ok(lines.some(l => l.includes('CONFLICT') && l.includes('Idle.fbx')));
  assert.ok(lines.some(l => l.includes('kept 2 conflicting')));
  assert.ok(!lines.some(l => l.startsWith('Auto-reorganize: 0 files')));
});

test('autoReorganize without regularSet moves only pack files (unknown flat files stay)', t => {
  const out = fixture(t);
  const rig = path.join(out, 'rig_25');
  put(path.join(out, 'Idle.fbx'), 'anim');
  const res = layout.autoReorganize(out, {}, null, rig);
  assert.equal(res.skippedUnknown, 1);
  assert.equal(res.movedAnims, 0);
  assert.equal(read(path.join(out, 'Idle.fbx')), 'anim');
  assert.ok(!fs.existsSync(path.join(rig, 'Animations')));
});

test('autoReorganize reports a failed move as failed, never as moved', t => {
  const out = fixture(t);
  const rig = path.join(out, 'rig_25');
  put(path.join(rig, '_Packs'), 'blocking file');   // _Packs is a file, not a folder
  put(path.join(rig, 'Animations'), 'blocking file'); // Animations is a file too
  put(path.join(out, 'Step A.fbx'), 'pack');
  put(path.join(out, 'Idle.fbx'), 'anim');
  const { lines, onProgress } = collectLogs();

  const res = layout.autoReorganize(out, { 'Step A.fbx': 'Dance' }, onProgress, rig, new Set(['Idle.fbx']));

  assert.equal(res.movedPacks, 0);
  assert.equal(res.movedAnims, 0);
  assert.equal(res.failed, 2);
  assert.equal(res.conflicts, 0);
  assert.equal(read(path.join(out, 'Step A.fbx')), 'pack');
  assert.equal(read(path.join(out, 'Idle.fbx')), 'anim');
  assert.ok(!lines.some(l => l.includes('Auto-reorganize: 1')));
  assert.equal(lines.filter(l => l.includes('REORGANIZE ERR')).length, 2);
});

test('autoReorganize sanitizes pack folder names so destinations stay inside the rig dir', t => {
  const out = fixture(t);
  const rig = path.join(out, 'rig_25');
  put(path.join(out, 'Step A.fbx'), 'pack');
  const res = layout.autoReorganize(out, { 'Step A.fbx': '../../escape' }, null, rig, new Set());
  assert.equal(res.movedPacks, 1);
  const dest = path.join(rig, '_Packs', '.._.._escape', 'Step A.fbx');
  assert.equal(read(dest), 'pack');
  assert.ok(path.resolve(dest).startsWith(path.resolve(rig) + path.sep));
});

test('autoReorganize on a missing folder is a no-op', t => {
  const missing = path.join(fixture(t), 'nope');
  assert.deepEqual(layout.autoReorganize(missing, {}, null, missing),
    { movedPacks: 0, movedAnims: 0, conflicts: 0, skippedUnknown: 0, failed: 0 });
});

// ── migrateToRigFolders ───────────────────────────────────────────────

test('migrateToRigFolders leaves a fresh folder alone', t => {
  const out = fixture(t);
  put(path.join(out, 'rig_30', 'Animations', 'Idle.fbx'), 'anim');
  const res = layout.migrateToRigFolders(out, null);
  assert.equal(res.migrated, false);
  assert.ok(!fs.existsSync(path.join(out, 'rig_25')));
  assert.ok(fs.existsSync(path.join(out, 'rig_30', 'Animations', 'Idle.fbx')));
});

test('migrateToRigFolders refuses folders without signs of Mixamo data', t => {
  const out = fixture(t);
  put(path.join(out, 'Animations', 'notes.txt'), 'not a mixamo file');
  put(path.join(out, '_Packs', 'Other', 'image.png'), 'png');
  const { lines, onProgress } = collectLogs();
  const res = layout.migrateToRigFolders(out, onProgress);
  assert.equal(res.migrated, false);
  assert.ok(!fs.existsSync(path.join(out, 'rig_25')));
  assert.ok(fs.existsSync(path.join(out, 'Animations', 'notes.txt')));
  assert.ok(fs.existsSync(path.join(out, '_Packs', 'Other', 'image.png')));
  assert.ok(lines.some(l => l.startsWith('MIGRATE SKIPPED')));
});

test('migrateToRigFolders moves legacy Animations and nested _Packs fbx files', t => {
  const out = fixture(t);
  put(path.join(out, 'Animations', 'Idle.fbx'), 'anim');
  put(path.join(out, '_Packs', 'My Pack', 'Step.fbx'), 'pack');
  const res = layout.migrateToRigFolders(out, null);
  assert.equal(res.migrated, true);
  assert.equal(res.animations, true);
  assert.equal(res.packs, true);
  assert.equal(res.library, false);
  assert.equal(read(path.join(out, 'rig_25', 'Animations', 'Idle.fbx')), 'anim');
  assert.equal(read(path.join(out, 'rig_25', '_Packs', 'My Pack', 'Step.fbx')), 'pack');
  assert.ok(!fs.existsSync(path.join(out, 'Animations')));
  assert.ok(!fs.existsSync(path.join(out, '_Packs')));
});

test('selecting the parent of a collection leaves nested rigs and unrelated files in place', t => {
  const out = fixture(t);
  const existing = path.join(out, 'Animations', 'rig_65', 'Animations', 'Idle.fbx');
  const related = path.join(out, 'Animations', 'Notes.txt');
  put(existing, 'current');
  put(related, 'notes');
  put(path.join(out, '_Packs', 'Legacy', 'Jump.fbx'), 'pack');
  const result = layout.migrateToRigFolders(out);
  assert.equal(result.animations, false);
  assert.equal(result.packs, true);
  assert.equal(read(existing), 'current');
  assert.equal(read(related), 'notes');
});

test('migrateToRigFolders keeps conflicting folders in place and moves the safe one', t => {
  const out = fixture(t);
  put(path.join(out, 'Animations', 'New.fbx'), 'legacy anim');
  put(path.join(out, '_Packs', 'Pack', 'Legacy.fbx'), 'legacy pack');
  put(path.join(out, 'rig_25', '_Packs', 'Pack', 'Current.fbx'), 'current pack');
  const { lines, onProgress } = collectLogs();

  const res = layout.migrateToRigFolders(out, onProgress);

  assert.equal(res.animations, true);
  assert.equal(res.packs, false);
  assert.equal(res.migrated, true);
  assert.equal(res.conflicts.length, 1);
  assert.equal(read(path.join(out, 'rig_25', 'Animations', 'New.fbx')), 'legacy anim');
  assert.equal(read(path.join(out, '_Packs', 'Pack', 'Legacy.fbx')), 'legacy pack');
  assert.equal(read(path.join(out, 'rig_25', '_Packs', 'Pack', 'Current.fbx')), 'current pack');
  assert.ok(lines.some(l => l.startsWith('MIGRATE CONFLICT _Packs')));
});

test('migrateToRigFolders rewrites the library and keeps the legacy file as backup', t => {
  const out = fixture(t);
  put(path.join(out, 'Animations', 'Idle.fbx'), 'anim');
  const legacy = {
    summary: { total_animations: 3 },
    animations: [
      { id: 'a1', description: 'Idle', fbx_file: 'Animations/Idle.fbx' },
      { id: 'a2', description: 'Old', fbx_file: 'rig_25/Animations/Old.fbx', rig_bones: 30 },
      { id: 'a3', description: 'Empty' }
    ]
  };
  put(path.join(out, 'animation-library.json'), JSON.stringify(legacy, null, 2));
  const storage = stubLibraryStorage();
  stubStorage(t, storage);
  const { lines, onProgress } = collectLogs();

  const res = layout.migrateToRigFolders(out, onProgress);

  assert.equal(res.library, true);
  assert.equal(res.migrated, true);
  assert.equal(res.failures.length, 0);
  const newFile = path.join(out, 'animation-library-25.json');
  const entries = storage.loadLibrary(newFile);
  assert.equal(entries.a1.fbx_file, 'rig_25/Animations/Idle.fbx');
  assert.equal(entries.a1.rig_bones, 25);
  assert.equal(entries.a2.fbx_file, 'rig_25/Animations/Old.fbx'); // not prefixed twice
  assert.equal(entries.a2.rig_bones, 30);
  assert.equal(entries.a3.rig_bones, 25);
  // legacy library is retained untouched as backup
  assert.ok(fs.existsSync(path.join(out, 'animation-library.json')));
  assert.deepEqual(JSON.parse(read(path.join(out, 'animation-library.json'))), legacy);
  assert.ok(lines.some(l => l.includes('legacy file kept as backup')));
});

test('migrateToRigFolders does not overwrite an existing migrated library', t => {
  const out = fixture(t);
  put(path.join(out, 'animation-library.json'), JSON.stringify({ animations: [{ id: 'old', fbx_file: 'Animations/Old.fbx' }] }));
  const current = JSON.stringify({ animations: [{ id: 'cur', fbx_file: 'rig_25/Animations/Cur.fbx' }] });
  put(path.join(out, 'animation-library-25.json'), current);
  const storage = stubLibraryStorage();
  stubStorage(t, storage);

  const res = layout.migrateToRigFolders(out, null);

  assert.equal(res.library, false);
  assert.equal(res.migrated, false);
  assert.equal(res.conflicts.length, 1);
  assert.equal(read(path.join(out, 'animation-library-25.json')), current);
  assert.ok(fs.existsSync(path.join(out, 'animation-library.json')));
});

test('migrateToRigFolders skips the library when storage.js is missing', t => {
  const out = fixture(t);
  put(path.join(out, 'Animations', 'Idle.fbx'), 'anim');
  put(path.join(out, 'animation-library.json'), JSON.stringify({ animations: [{ id: 'a1', fbx_file: 'Animations/Idle.fbx' }] }));
  stubStorage(t, Object.assign(new Error("Cannot find module './storage'"), { code: 'MODULE_NOT_FOUND' }));

  const res = layout.migrateToRigFolders(out, null);

  assert.equal(res.animations, true);
  assert.equal(res.library, false);
  assert.equal(res.failures.length, 1);
  assert.ok(fs.existsSync(path.join(out, 'animation-library.json')));
  assert.ok(!fs.existsSync(path.join(out, 'animation-library-25.json')));
});

test('migrateToRigFolders keeps an unreadable library untouched', t => {
  const out = fixture(t);
  const raw = '{ this is not json';
  put(path.join(out, 'animation-library.json'), raw);
  stubStorage(t, stubLibraryStorage({ failLoad: true }));
  const { lines, onProgress } = collectLogs();

  const res = layout.migrateToRigFolders(out, onProgress);

  assert.equal(res.library, false);
  assert.equal(res.migrated, false);
  assert.equal(res.failures.length, 1);
  assert.equal(read(path.join(out, 'animation-library.json')), raw);
  assert.ok(!fs.existsSync(path.join(out, 'animation-library-25.json')));
  assert.ok(lines.some(l => l.startsWith('MIGRATE ERR library')));
});

test('migrateToRigFolders never reports a failed library write as success', async t => {
  const cases = [
    ['save throws', { failSave: 'disk full' }],
    ['save drops an entry', { dropOnSave: true }],
    ['save writes junk', { writeJunk: true }],
    ['save silently writes nothing', { silent: true }]
  ];
  for (const [label, opts] of cases) {
    await t.test(label, st => {
      const out = fixture(st);
      const legacy = JSON.stringify({
        animations: [
          { id: 'a1', fbx_file: 'Animations/One.fbx' },
          { id: 'a2', fbx_file: 'Animations/Two.fbx' }
        ]
      });
      put(path.join(out, 'animation-library.json'), legacy);
      stubStorage(st, stubLibraryStorage(opts));

      const res = layout.migrateToRigFolders(out, null);

      assert.equal(res.library, false, label);
      assert.equal(res.migrated, false, label);
      assert.equal(res.failures.length, 1, label);
      assert.equal(read(path.join(out, 'animation-library.json')), legacy, label);
      // the unverified new file is removed so a later run can retry cleanly
      assert.ok(!fs.existsSync(path.join(out, 'animation-library-25.json')), label);
    });
  }
});
