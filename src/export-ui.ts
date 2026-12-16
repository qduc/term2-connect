import { writeFileSync } from 'node:fs';
import { prepareUI } from './ui.ts';
const ui = await prepareUI();
const bundle = Array.from(ui, ([path, item]) => [path, item.mime, item.data.toString('base64')]);
writeFileSync(process.argv[2] ?? 'ui.json', JSON.stringify(bundle), { flag: 'wx' });
