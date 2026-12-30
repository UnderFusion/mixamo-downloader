import fs from 'node:fs';
import { options, cachedRows, fatal } from './cli.mjs';
import { getRigDir, buildPackMap, autoReorganize } from '../src/layout.js';

try {
  const { outputDir, rigBones, move, onProgress } = options('reorganize');
  const { packMap, regularSet } = buildPackMap(cachedRows());
  const rig = getRigDir(outputDir, rigBones);
  if (!move) {
    console.log('Preview only. Use --move to apply to ' + rig);
    for (const file of fs.readdirSync(outputDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.fbx')) continue;
      const pack = packMap[file.name];
      const target = pack ? '_Packs/' + pack : regularSet.has(file.name) ? 'Animations' : 'unchanged';
      console.log(file.name + ' -> ' + target);
    }
  } else {
    const result = autoReorganize(outputDir, packMap, onProgress, rig, regularSet);
    console.log(result);
    if (result.failed) process.exitCode = 1;
  }
} catch (error) { fatal(error); }
