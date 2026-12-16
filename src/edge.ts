import { readFileSync } from 'node:fs';
import { rendezvous } from './rendezvous.ts';

const token = readFileSync(process.env.CONNECT_TOKEN_FILE ?? 'link.key', 'utf8').trim();
const edge = await rendezvous(process.env.CONNECT_UI ?? 'ui.json', token, Number(process.env.PORT ?? 8790));
console.log(edge.url + '/connect');
process.once('SIGTERM', edge.close);
process.once('SIGINT', edge.close);
