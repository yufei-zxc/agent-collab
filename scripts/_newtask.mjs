import { listTargets, pickTarget, CdpSession } from '../src/drivers/cdp.mjs';
const t = pickTarget(await listTargets('http://127.0.0.1:9223'), { type: 'page', urlIncludes: ['renderer/index'] });
const s = await CdpSession.connect(t.webSocketDebuggerUrl);
console.log(await s.evaluate(`(() => {
  const hits = [...document.querySelectorAll('button,[role="button"],a,div')].filter(el => {
    const txt = (el.innerText || '').trim();
    return txt === '新建任务' && el.getBoundingClientRect().width > 0;
  }).map(el => { const r = el.getBoundingClientRect();
    return { tag: el.tagName, cls: String(el.className).slice(0,60), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2), depth: el.querySelectorAll('*').length }; });
  const conv = document.querySelector('[data-testid="conversation-input"] [contenteditable="true"]');
  return { newTaskHits: hits, composerText: (conv?.innerText||'').slice(0,60), composerFocused: document.activeElement === conv };
})()`));
s.close();
