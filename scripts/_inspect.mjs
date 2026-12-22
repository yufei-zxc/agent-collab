import { listTargets, pickTarget, CdpSession } from '../src/drivers/cdp.mjs';

const ENDPOINT = 'http://127.0.0.1:9223';
const targets = await listTargets(ENDPOINT);
const target = pickTarget(targets, { type: 'page', urlIncludes: ['renderer/index'] });
if (!target) { console.log('no target'); process.exit(1); }
const s = await CdpSession.connect(target.webSocketDebuggerUrl);
await s.send('Page.enable');

const out = await s.evaluate(`(() => {
  const d = (el) => { if (!el) return null; const r = el.getBoundingClientRect();
    return { tag: el.tagName, cls: (el.className || '').toString().slice(0, 70), w: Math.round(r.width), h: Math.round(r.height), vis: !!(el.offsetParent || r.height) }; };
  const cand = {};
  for (const q of ['[data-testid="conversation-input"]','[data-testid="conversation-input"] [contenteditable="true"]','[contenteditable="true"]','.ProseMirror','[data-testid="conversation-input-area"]']) {
    const els = document.querySelectorAll(q);
    cand[q] = { count: els.length, first: d(els[0]), editable: els[0] ? els[0].isContentEditable : null };
  }
  const area = document.querySelector('[data-testid="conversation-input-area"]');
  const btns = area ? [...area.querySelectorAll('button, [role="button"], [aria-label]')].map((b) => ({
    tag: b.tagName, testid: b.getAttribute('data-testid'), aria: b.getAttribute('aria-label'),
    text: (b.innerText || '').trim().slice(0, 20), dis: b.disabled || b.getAttribute('aria-disabled'),
    ...d(b),
  })) : [];
  const foot = {};
  for (const id of ['conversation-streaming-footer','conversation-finished-footer']) {
    const el = document.querySelector('[data-testid="' + id + '"]');
    foot[id] = el ? { text: (el.innerText || '').trim().slice(0, 60), ...d(el) } : null;
  }
  return { cand, btns, foot, tail: (document.body.innerText || '').slice(-260) };
})()`);
console.log('--- 输入区内按钮 ---');
for (const b of out.btns) {
  console.log([b.tag, b.testid ?? '-', b.aria ?? '-', b.text || '-', `${b.w}x${b.h}`, b.dis ? 'DISABLED' : ''].join(' | '));
}
console.log('--- 页脚标记 ---');
for (const [k, v] of Object.entries(out.foot)) console.log(k, '=>', v ? `${v.vis ? 'VISIBLE' : 'hidden'} "${v.text}"` : 'null');
console.log('--- 页面尾部 ---');
console.log(out.tail.replace(/\n/g, ' / '));
s.close();
