import { download, fatal } from './cli.mjs';
await download(false).catch(fatal);
