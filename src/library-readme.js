const path = require('node:path');
const { getAllLibraryFiles } = require('./layout');
const { loadLibrary, writeAtomic } = require('./storage');

function generateReadmeContent(products, libraries) {
  const standalones = new Set(products.filter(p => p.type !== 'MotionPack').map(p => p.id));
  const previews = new Set();
  const rigs = [];
  for (const { bones, entries } of libraries) {
    let count = 0;
    for (const entry of Object.values(entries)) {
      if (entry.fbx_downloaded) count++;
      if (entry.gif_downloaded && entry.gif_file) previews.add(entry.gif_file);
    }
    rigs.push(`| ${bones} | ${count} | animation-library-${bones}.json |`);
  }
  const packs = [];
  for (const product of products) {
    if (product.type !== 'MotionPack' || !product.motions?.length) continue;
    const shared = product.motions.filter(m => standalones.has(m.product_id)).length;
    const name = String(product.name).replaceAll('|', '\\|').replace(/[\r\n]/g, ' ');
    packs.push(`| ${name} | ${product.motions.length} | ${shared} |`);
  }
  const example = libraries[0]?.bones || 65;
  return `# Mixamo animation library

Generated ${new Date().toISOString()} from the saved rig indexes.
Counts reflect the most recent checkpoints. A run can be incomplete.

| Bones | Indexed FBX files | Library |
| --- | ---: | --- |
${rigs.join('\n')}

The indexes list ${previews.size} shared GIF preview paths. Each rig has its own FBX files.

## Layout

\`\`\`text
rig_${example}/Animations/               Standalone FBX files
rig_${example}/_Packs/<pack>/           Pack FBX files
_GIF/                            Standalone previews
_GIF/_Packs/<pack>/              Pack previews
\`\`\`

Always use the relative paths in the index. Names can include a suffix when more than one motion has the same description.

## Reading an index

Each JSON file has a \`summary\` and an \`animations\` array. Resolve paths from the folder containing the index.

| Field | Meaning |
| --- | --- |
| id | Library key. Standalone motions use product IDs. Pack keys include the pack ID and motion name. |
| motion_id | Mixamo motion identifier when available |
| name, description | Display name and description |
| rig_bones, character_id | Rig label and character when known |
| pack, pack_description | Pack metadata, empty for standalone items |
| fbx_file, gif_file | Relative paths to files |
| fbx_downloaded, gif_downloaded | Availability when last checked |
| also_in_packs | Names of packs containing a standalone motion |
| standalone_duplicate | Reference to the same product in the standalone catalog |
| thumbnail, thumbnail_animated | Preview URLs when available |
| fps, loop | Optional data from command line enrichment |
| updated_at | Most recent index update for this entry |

\`\`\`js
const fs = require('node:fs');
const { animations } = JSON.parse(fs.readFileSync('animation-library-${example}.json', 'utf8'));
const standalone = animations.filter(a => a.fbx_downloaded && !a.pack);
const packOnly = animations.filter(a => a.pack && !a.standalone_duplicate);
\`\`\`

## Catalog packs

A shared product has a separate path in its pack. These counts describe the catalog, including items still in the queue.

| Pack | Motions | Also standalone |
| --- | ---: | ---: |
${packs.join('\n')}
`;
}

function saveReadme(products, outputDir) {
  const libraries = getAllLibraryFiles(outputDir).map(file => ({
    bones: Number(path.basename(file).match(/\d+/)[0]),
    entries: loadLibrary(file),
  })).sort((a, b) => a.bones - b.bones);
  writeAtomic(path.join(outputDir, 'LIBRARY_README.md'), generateReadmeContent(products, libraries));
}

module.exports = { generateReadmeContent, saveReadme };
