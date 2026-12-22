import { listTargets, pickTarget, CdpSession } from '../src/drivers/cdp.mjs';
const t = pickTarget(await listTargets('http://127.0.0.1:9223'), { type: 'page', urlIncludes: ['renderer/index'] });
const s = await CdpSession.connect(t.webSocketDebuggerUrl);
console.log(await s.evaluate(`(() => {
  const info = (id) => { const el = document.querySelector('[data-testid="'+id+'"]');
    if (!el) return null; const r = el.getBoundingClientRect();
    return { top: Math.round(r.top), h: Math.round(r.height), text: (el.innerText||'').slice(0,80).replace(/\\n/g,' | '), html: el.outerHTML.slice(0,160) }; };
  return { finished: info('conversation-finished-footer'), streaming: info('conversation-streaming-footer') };
})()`));
s.close();
