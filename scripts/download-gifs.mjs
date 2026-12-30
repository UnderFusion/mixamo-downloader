import { download, fatal } from './cli.mjs';
await download(true).catch(fatal);
