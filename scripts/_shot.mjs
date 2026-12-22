import { writeFileSync } from 'node:fs';
import { listTargets, pickTarget, CdpSession } from '../src/drivers/cdp.mjs';
const t = pickTarget(await listTargets('http://127.0.0.1:9223'), { type: 'page', urlIncludes: ['renderer/index'] });
const s = await CdpSession.connect(t.webSocketDebuggerUrl);
await s.send('Page.enable');
const { data } = await s.send('Page.captureScreenshot', { format: 'png' });
writeFileSync('probe-now.png', Buffer.from(data, 'base64'));
console.log('saved probe-now.png');
s.close();
