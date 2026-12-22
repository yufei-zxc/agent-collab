import { listTargets, pickTarget, CdpSession } from '../src/drivers/cdp.mjs';
const t = pickTarget(await listTargets('http://127.0.0.1:9223'), { type: 'page', urlIncludes: ['renderer/index'] });
const s = await CdpSession.connect(t.webSocketDebuggerUrl);
await s.send('Page.enable');
console.log(await s.evaluate(`(() => {
  const info = (el) => { if (!el) return null; const r = el.getBoundingClientRect();
    return { tag: el.tagName, testid: el.getAttribute('data-testid'), cls: String(el.className).slice(0,50), ce: el.isContentEditable, w: Math.round(r.width), h: Math.round(r.height), parentTestid: el.closest('[data-testid]')?.getAttribute('data-testid') }; };
  return {
    contenteditables: [...document.querySelectorAll('[contenteditable="true"]')].map(info),
    textareas: [...document.querySelectorAll('textarea')].map(info),
    testids: [...document.querySelectorAll('[data-testid]')].map(e => e.getAttribute('data-testid')),
    url: location.href.slice(0, 120),
  };
})()`));
s.close();
