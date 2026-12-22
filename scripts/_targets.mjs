import { listTargets } from '../src/drivers/cdp.mjs';
const ts = await listTargets('http://127.0.0.1:9223');
for (const t of ts) console.log(t.type, '|', (t.title||'').slice(0,40), '|', (t.url||'').slice(0,110));
