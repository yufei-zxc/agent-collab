import { listTargets, pickTarget, CdpSession } from '../src/drivers/cdp.mjs';
const t = pickTarget(await listTargets('http://127.0.0.1:9223'), { type: 'page', urlIncludes: ['renderer/index'] });
const s = await CdpSession.connect(t.webSocketDebuggerUrl);
await s.send('Page.enable');
const r = await s.evaluate(`(() => {
  const area = document.querySelector('[data-testid="conversation-input-area"]');
  return [...area.querySelectorAll('button')].map(b => {
    const r = b.getBoundingClientRect();
    if (r.width !== 56) return null;
    return { cls: b.className, dis: b.disabled, aria: b.getAttribute('aria-label'), html: b.outerHTML.slice(0, 260) };
  }).filter(Boolean);
})()`);
console.log(JSON.stringify(r, null, 1));
s.close();
