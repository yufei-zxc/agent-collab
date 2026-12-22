// 端到端验证：真实 index.html + 真实 CSS + 真实 JS + 真实 DOM，只把网络换成带延迟的 mock。
// 目标：证明 A（工作台启动）与 F（任务启动）整合后，端到端依次执行、无中断。
import fs from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';

const PANEL = new URL('../src/panel/index.html', import.meta.url);
const html = fs.readFileSync(PANEL, 'utf8');

const t0 = Date.now();
const ms = () => String(Date.now() - t0).padStart(5, ' ') + 'ms';
const events = [];      // 精确事件（MutationObserver，同批次内按 DOM 变化顺序）
const apiCalls = [];
const state = { dispatched: false };
const SESS = 'sess-e2e-1';
const DELAY = { GET: 25, POST: 60 };

const sleep = (n) => new Promise((r) => setTimeout(r, n));

function mockApi(url, method) {
  const u = String(url).replace(/^https?:\/\/[^/]+/, '');
  apiCalls.push({ t: ms(), call: `${method} ${u}` });
  const json = (o) => ({ ok: true, status: 200, json: async () => o });

  if (u.includes('/api/dispatch') && method === 'POST') {
    state.dispatched = true;
    return json({ sessionId: SESS, taskCount: 2 });
  }
  if (u.includes('/api/sessions')) {
    const list = [{ id: 'sess-old-0', objective: '之前的一单', counts: { total: 1, accepted: 1 }, startedAt: Date.now() - 3600e3 }];
    if (state.dispatched) list.unshift({ id: SESS, objective: '把登录页改成手机号验证码登录', counts: { total: 2 }, running: true, startedAt: Date.now() });
    return json({ sessions: list });
  }
  if (u.includes('/api/session?id=')) {
    return json({
      id: SESS, objective: '把登录页改成手机号验证码登录',
      counts: { total: 2 }, pending: [], autoReview: null,
      tasks: [
        { taskId: 't1', title: '改登录表单', brief: '加手机号输入', dependsOn: [] },
        { taskId: 't2', title: '接验证码接口', brief: '调发送接口', dependsOn: [] },
      ],
      results: [],
      ledger: [
        { taskId: 't1', step: 'task.assigned', driver: 'x1' },
        { taskId: 't2', step: 'task.assigned', driver: 'x2' },
      ],
      activity: [], approvals: [], plan: null,
    });
  }
  if (u.includes('/api/drivers')) return json({ drivers: [{ id: 'mock-planner', kind: 'mock', ok: true, cost: 1, detail: '演练', circuit: { tripped: false } }] });
  if (u.includes('/api/approvals')) return json({ pending: [] });
  if (u.includes('/api/lock')) return json({ busy: false, sessionId: null });
  if (u.includes('/api/agent-tasks')) return json({ runs: [], current: null });
  if (u.includes('/api/presets')) return json({ plans: [], teams: [], products: [], roles: [] });
  if (u.includes('/api/plan-preview')) return json({ gates: [] });
  if (u.includes('/api/workbench-conversations')) return json({ conversations: [] });
  if (u.includes('/api/conversations')) return json({ ok: true, driverId: 'workbuddy-ui', accountKey: 'wb', accountName: 'WorkBuddy', epoch: 1, conversations: [] });
  return json({});
}

const vc = new VirtualConsole();
const pageErrors = [];
vc.on('jsdomError', (e) => pageErrors.push('jsdomError: ' + (e.message || e)));

const dom = new JSDOM(html, {
  url: 'http://127.0.0.1:5199/',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  virtualConsole: vc,
  beforeParse(window) {
    window.fetch = async (path, opts) => {
      const method = opts?.method || 'GET';
      await sleep(DELAY[method] ?? 25);
      return mockApi(path, method);
    };
    window.EventSource = class {
      constructor(u) { this.url = u; this.readyState = 0; }
      addEventListener() {} removeEventListener() {} close() { this.readyState = 2; }
    };
    if (!window.CSS) window.CSS = {};
    if (!window.CSS.escape) window.CSS.escape = (s) => String(s).replace(/["\\]/g, '\\$&');
    window.addEventListener('error', (e) => pageErrors.push('error: ' + e.message));
    window.addEventListener('unhandledrejection', (e) => pageErrors.push('unhandledrejection: ' + (e.reason?.message || e.reason)));

    const name = (el) => {
      if (!el || !el.tagName) return '?';
      if (el.id) return '#' + el.id;
      const cls = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean)[0] : '';
      const p = el.parentElement?.id ? '#' + el.parentElement.id + ' ' : '';
      return p + el.tagName.toLowerCase() + (cls ? '.' + cls : '');
    };
    const mo = new window.MutationObserver((records) => {
      for (const r of records) {
        if (r.type !== 'attributes') continue;
        const el = r.target;
        events.push({
          t: ms(), attr: r.attributeName, el: name(el),
          val: r.attributeName === 'hidden' ? String(el.hidden) : (el.getAttribute(r.attributeName) ?? ''),
        });
      }
    });
    mo.observe(window.document, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'data-step'] });
  },
});

const { window } = dom;
const doc = window.document;
const $ = (id) => doc.getElementById(id);

const results = [];
const ok = (cond, label, detail = '') => {
  results.push({ ok: !!cond, label, detail });
  console.log((cond ? '  OK  ' : '  FAIL') + '  ' + label + (detail ? '  → ' + detail : ''));
};

const ev = (pred) => events.filter(pred);
const idx = (pred) => events.findIndex(pred);
const isBootStep = (n) => (e) => e.el === '#boot' && e.attr === 'data-step' && e.val === String(n);
const bootHas = (cls) => (e) => e.el === '#boot' && e.attr === 'class' && e.val.includes(cls);
const beamOn = (e) => e.el === '#launch-beam' && e.attr === 'class' && e.val.includes('on');
const toastLaunch = (e) => e.el === '#toast' && e.attr === 'class' && e.val.includes('launch');
const btnLaunching = (e) => e.el.includes('button') && e.attr === 'class' && e.val.includes('is-launching');
const tcardIgnite = (e) => e.el.includes('tcard') && e.attr === 'class' && e.val.includes('is-ignite');
const sessionLaunched = (e) => e.el.includes('session') && e.attr === 'class' && e.val.includes('is-launched');
const bootHidden = (e) => e.el === '#boot' && e.attr === 'hidden' && e.val === 'true';
const htmlBooted = (e) => e.el.startsWith('html') && e.attr === 'class' && e.val.includes('is-booted');

console.log('\n========== 阶段 1 · A：工作台启动 ==========');
await sleep(2600);   // 最短停留 1.6s + 退场 460ms + 余量

ok(idx(isBootStep(1)) >= 0, 'A1 遮罩步骤 1（正在连接工作台…）');
ok(idx(isBootStep(2)) >= 0, 'A2 步骤 2（已连接，整理看板…）');
ok(idx(isBootStep(3)) >= 0, 'A3 步骤 3（就绪）');
ok(idx(bootHas('is-done')) >= 0, 'A4 遮罩进入 is-done 淡出');
ok(idx(htmlBooted) >= 0, 'A5 html 拿到 is-booted');
ok(idx(bootHidden) >= 0, 'A6 遮罩 hidden，首屏放行');
ok(idx(isBootStep(1)) < idx(isBootStep(2)) && idx(isBootStep(2)) < idx(isBootStep(3)), 'A7 顺序：1 → 2 → 3');
ok(idx(isBootStep(3)) < idx(htmlBooted), 'A8 顺序：就绪 → is-booted');
ok(idx(htmlBooted) < idx(bootHidden), 'A9 顺序：is-booted → 遮罩退场');
ok($('root-label').textContent === '已连接', 'A10 顶栏显示已连接', $('root-label').textContent);

console.log('\n========== 阶段 2 · F：任务启动 ==========');
doc.querySelector('header [data-act="new-dispatch"]').click();
await sleep(150);
ok($('panel-zone').hidden === false, 'F0 打开新建协作面板');

const setField = (sel, val) => {
  const el = doc.querySelector(sel);
  el.value = val;
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
};
setField('#f-objective', '把登录页改成手机号验证码登录');
setField('#form-rows .ftask [data-k="title"]', '改登录表单');
setField('#form-rows .ftask [data-k="brief"]', '加手机号输入和验证码输入');
await sleep(60);

doc.querySelector('#dispatch-card [data-act="submit"]').click();
await sleep(400);

ok(idx(btnLaunching) >= 0, 'F1 提交按钮进入派发态');
ok(apiCalls.some((c) => c.call.startsWith('POST /api/dispatch')), 'F2 发出 POST /api/dispatch');
ok(idx(toastLaunch) >= 0, 'F3 回执 toast 用 launch 变体');
ok(idx(beamOn) >= 0, 'F4 光带 .on 触发');
const ignNow = [...doc.querySelectorAll('#board .tcard.is-ignite')].length;
ok(ignNow === 2, 'F5 任务卡首轮点火（DOM 实测）', ignNow + ' 张');
ok(ev(sessionLaunched).length >= 1, 'F6 新会话卡点亮');
ok(idx(btnLaunching) < idx(toastLaunch), 'F7 顺序：按钮派发态 → 回执 toast');
ok(idx(toastLaunch) < idx(beamOn), 'F8 顺序：回执 → 光带');
ok(idx(beamOn) < idx(tcardIgnite), 'F9 顺序：光带 → 任务卡点火');
ok(idx(tcardIgnite) < idx(sessionLaunched), 'F10 顺序：点火 → 会话卡点亮');
ok($('board-session').textContent === SESS, 'F11 看板切到新会话', $('board-session').textContent);
ok([...doc.querySelectorAll('#board .tcard.run')].length === 2, 'F12 两个任务都落「执行中」列');

console.log('\n========== 阶段 3 · 收尾 ==========');
await sleep(2400);
const btn = doc.querySelector('#dispatch-card [data-act="submit"]');
const a = events.find(btnLaunching);
const b = a && events.find((e) => e.el.includes('button') && e.attr === 'class' && !e.val.includes('is-launching') && e.t > a.t);
const dwell = a && b ? parseInt(b.t) - parseInt(a.t) : 0;
ok(!btn.className.includes('is-launching'), 'F13 按钮恢复（finally 生效）', btn.textContent);
ok(dwell >= 200, 'F14 派发态驻留 ≥200ms（不会一闪而过）', dwell + 'ms');
ok(!$('launch-beam').className.includes('on'), 'F15 光带已摘除');
ok([...doc.querySelectorAll('#sessions .session.is-launched')].length === 0, 'F16 会话卡已熄灭');
ok([...doc.querySelectorAll('#board .tcard.is-ignite')].length === 0, 'F17 点火类已清理');
ok([...doc.querySelectorAll('#board .tcard .ignite')].length === 0, 'F18 点火扫光节点已移除');
ok(pageErrors.length === 0, 'F19 全程无 JS 报错', pageErrors.join(' | ') || '0 条');

console.log('\n========== 事件时间线（精确，按 DOM 变化顺序） ==========');
for (const e of events) console.log(`${e.t}  ${e.el.padEnd(24)} ${e.attr.padEnd(10)} ${JSON.stringify(e.val)}`);

console.log('\n========== 接口调用顺序 ==========');
apiCalls.forEach((c, i) => console.log(`${c.t}  ${String(i + 1).padStart(2, ' ')}. ${c.call}`));

const fail = results.filter((r) => !r.ok);
console.log(`\n========== 汇总：${results.length - fail.length}/${results.length} 通过 ==========`);
if (fail.length) { console.log('未通过：'); fail.forEach((f) => console.log('  - ' + f.label + (f.detail ? '  → ' + f.detail : ''))); }
process.exit(fail.length ? 1 : 0);
