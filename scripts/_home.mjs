import { listTargets, pickTarget, CdpSession } from '../src/drivers/cdp.mjs';
const t = pickTarget(await listTargets('http://127.0.0.1:9223'), { type: 'page', urlIncludes: ['renderer/index'] });
const s = await CdpSession.connect(t.webSocketDebuggerUrl);
console.log(await s.evaluate(`(() => {
  const info = (el) => { const r = el.getBoundingClientRect();
    return { tag: el.tagName, ce: el.isContentEditable, cls: String(el.className).slice(0,40),
      w: Math.round(r.width), h: Math.round(r.height),
      self: el.getAttribute('data-testid'), parent: el.parentElement?.getAttribute('data-testid'),
      closest: el.closest('[data-testid]')?.getAttribute('data-testid') }; };
  const ces = [...document.querySelectorAll('[contenteditable="true"], textarea')].map(info);
  const tids = [...document.querySelectorAll('[data-testid]')].map(e => e.getAttribute('data-testid'));
  return { editables: ces, testids: tids };
})()`));
s.close();
