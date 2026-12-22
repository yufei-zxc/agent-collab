import { listTargets, pickTarget, CdpSession } from '../src/drivers/cdp.mjs';
const t = pickTarget(await listTargets('http://127.0.0.1:9223'), { type: 'page', urlIncludes: ['renderer/index'] });
const s = await CdpSession.connect(t.webSocketDebuggerUrl);
console.log(await s.evaluate(`(() => {
  const vis = (id) => { const el = document.querySelector('[data-testid="'+id+'"]');
    if (!el) return 'absent';
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return { w: Math.round(r.width), h: Math.round(r.height), display: cs.display, visibility: cs.visibility, opacity: cs.opacity }; };
  return { finished: vis('conversation-finished-footer'), streaming: vis('conversation-streaming-footer'), url: location.href.slice(0,100) };
})()`));
s.close();
