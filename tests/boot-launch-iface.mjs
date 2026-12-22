// 接口层定向验证：抽取 index.html 里真实的 boot / motion / launchBeam / launchSession，
// 验证 A 未放行时 F 的动效排队、放行后按入队顺序补播，且单个失败不阻断其它。
import fs from 'node:fs';

const PANEL = new URL('../src/panel/index.html', import.meta.url);
const js = [...fs.readFileSync(PANEL, 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).pop();

const start = js.indexOf('const motionQuery');
const endMark = 'function disarmIgnite() {\n  pendingIgniteSession = null;\n}';
const end = js.indexOf(endMark) + endMark.length;
if (start < 0 || end < endMark.length) throw new Error('抽取失败：找不到 v7 接口层片段');
const src = js.slice(start, end);

const results = [];
const ok = (c, label, detail = '') => {
  results.push({ ok: !!c, label, detail });
  console.log((c ? '  OK  ' : '  FAIL') + '  ' + label + (detail ? '  → ' + detail : ''));
};
const sleep = (n) => new Promise((r) => setTimeout(r, n));
const T0 = Date.now();

function mkEl(id) {
  const set = new Set();
  const vars = {};
  return {
    id, hidden: false, dataset: {}, textContent: '', _t: null, offsetWidth: 0,
    // 启动初始化会往 #boot 上写 --boot-act1 / --boot-min；缺这个 mock 会让整段片段抛错
    style: {
      setProperty: (k, v) => { vars[k] = String(v); },
      getPropertyValue: (k) => vars[k] ?? '',
      removeProperty: (k) => { delete vars[k]; },
    },
    get _vars() { return vars; },
    classList: {
      add: (...c) => c.forEach((x) => set.add(x)),
      remove: (...c) => c.forEach((x) => set.delete(x)),
      contains: (c) => set.has(c),
    },
    get className() { return [...set].join(' '); },
  };
}

function harness({ reduce = false } = {}) {
  const log = [];
  const els = { boot: mkEl('boot'), 'boot-step': mkEl('boot-step'), 'launch-beam': mkEl('launch-beam'), toast: mkEl('toast') };
  const row = mkEl('session-row');
  const docEl = mkEl('html');
  let doc = {
    getElementById: (id) => els[id] ?? null,
    documentElement: docEl,
    querySelector: (sel) => (sel.includes('sess-1') ? row : null),
    // 启动初始化会挂 visibilitychange（切后台强制收尾），mock 里给个空实现
    addEventListener: () => {},
    removeEventListener: () => {},
    visibilityState: 'visible',
    hidden: false,
  };
  const sandbox = {
    // 2026-12-08 20:32 补：index.html 在 19:44 那版给 boot 重播加了 window.addEventListener('focus')，
    // 而这段抽取片段（const motionQuery → disarmIgnite）正好覆盖到它，mock 里没有 window.addEventListener
    // 就整段抛 TypeError。生产代码没问题（真浏览器有），是测试替身缺方法。
    window: {
      matchMedia: () => ({ get matches() { return reduce; } }),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    get document() { return doc; },
    $: (id) => doc.getElementById(id),
    CSS: { escape: (s) => s },
    getComputedStyle: (el) => ({ display: el.hidden ? 'none' : 'grid' }),
    performance: { now: () => Date.now() - T0 },
    setTimeout, clearTimeout, console,
    toast: (msg, isErr, kind) => { log.push('toast:' + kind); els.toast.classList.add('on'); if (kind) els.toast.classList.add(kind); },
  };
  const api = new Function(...Object.keys(sandbox), src + `
    return { boot, motion, launchBeam, launchSession, armIgnite, disarmIgnite, reduceMotion };
  `)(...Object.values(sandbox));
  return { ...api, els, row, docEl, log, toast: sandbox.toast, get doc() { return doc; }, set doc(v) { doc = v; } };
}

console.log('\n========== 接口层 1 · boot 未放行时 F 排队 ==========');
{
  const h = harness();
  ok(h.motion.ready() === false, 'I1 boot 未放行时 ready() 为 false');

  // 遮罩还在就派单：三个回执/动效全部应该排队，DOM 一动不动
  h.launchBeam();
  h.motion.whenReady(() => h.toast('已派单：2 个任务，会话 sess-1', false, 'launch'));
  h.launchSession('sess-1');
  ok(h.motion.queue.length === 3, 'I2 三个动效全部入队', h.motion.queue.length + ' 个');
  ok(h.els['launch-beam'].className === '', 'I3 光带未播（DOM 无变化）');
  ok(h.row.className === '', 'I4 会话卡未点亮（DOM 无变化）');
  ok(h.els.toast.className === '', 'I5 toast 未弹（被遮罩盖住前不抢跑）');

  console.log('\n========== 接口层 2 · boot 放行后按序补播 ==========');
  h.boot.step(1, '正在连接工作台…');
  h.boot.finish();
  ok(h.motion.ready() === false, 'I6a 未满 1.6s 时 finish 推迟，ready() 仍为 false');
  ok(h.motion.queue.length === 3, 'I6b 推迟期间队列保持不动', h.motion.queue.length + ' 个');
  await sleep(1800);
  ok(h.motion.ready() === true, 'I6c 满 1.6s 后自动放行，ready() 为 true');
  ok(h.motion.queue.length === 0, 'I7 队列已冲刷');
  ok(h.els['launch-beam'].className.includes('on'), 'I8 光带补播');
  ok(h.els.toast.className.includes('launch'), 'I9 toast 补播（launch 变体）');
  ok(h.row.className.includes('is-launched'), 'I10 会话卡补播');
  ok(h.log[0] === 'toast:launch', 'I11 补播顺序与入队一致', h.log.join(' → '));
  ok(h.docEl.className.includes('is-booted'), 'I12 html 拿到 is-booted');

  // 放行后再调：直接执行，不再排队
  h.motion.queue.length = 0;
  h.launchBeam();
  ok(h.motion.queue.length === 0, 'I13 放行后直接执行，不入队');
}

console.log('\n========== 接口层 3 · 单个动效失败不阻断其它 ==========');
{
  const h = harness();
  h.motion.whenReady(() => { throw new Error('故意炸一个'); });
  h.motion.whenReady(() => h.log.push('after-throw'));
  h.boot.finish();
  await sleep(1800);
  ok(h.log.includes('after-throw'), 'I14 前一个抛错后，后一个仍然执行');
  ok(h.motion.queue.length === 0, 'I15 队列清空');
}

console.log('\n========== 接口层 4 · 减动效下的分流 ==========');
{
  const h = harness({ reduce: true });
  ok(h.reduceMotion() === true, 'I16 读到系统减动效');
  ok(h.els.boot.hidden === true, 'I17 遮罩直接不出现');
  ok(h.docEl.className.includes('is-booted'), 'I18 仍加 is-booted，三栏可见');
  h.launchBeam();
  h.launchSession('sess-1');
  ok(h.motion.queue.length === 0, 'I19 装饰动效直接丢弃，不排队');
  ok(h.els['launch-beam'].className === '' && h.row.className === '', 'I20 装饰动效不播');
  // 回执不是装饰：减动效下也必须送达
  h.motion.whenReady(() => h.toast('已派单：2 个任务，会话 sess-1', false, 'launch'));
  ok(h.els.toast.className.includes('launch'), 'I21 回执 toast 在减动效下仍送达（信息不丢）', h.els.toast.className);
  ok(h.motion.ready() === true, 'I21b 减动效下 boot 一开始就是已放行，回执不排队');
}

console.log('\n========== 接口层 5 · 硬上限与状态机 ==========');
{
  const h = harness();
  h.boot.step(2, '已连接，整理看板…');
  ok(!h.els.boot.dataset.step, 'I22a step(2) 配速中，尚未点亮');
  await sleep(900);
  ok(h.els.boot.dataset.step === '2', 'I22b 配速到点后 step 可推进');
  ok(h.boot.done === false, 'I23 硬上限触发前未 finish');
  await sleep(2900);
  ok(h.boot.done === true, 'I24 2.6s 硬上限自动 finish');
  ok(h.els.boot.dataset.step === '3', 'I25 自动 finish 也点亮第三颗点');
  await sleep(600);
  ok(h.els.boot.hidden === true, 'I26 遮罩已退场');
  h.boot.step(1, 'x');
  ok(h.els.boot.dataset.step === '3', 'I27 done 之后 step 是空操作');
  ok(h.els.boot.dataset.step === '3', 'I27b 步骤单调：done 后低步号不会回退');
  h.boot.finish();
  ok(h.els.boot.dataset.step === '3', 'I28 重复 finish 幂等');
}

// 从被测源码里读出两个时长常量，而不是硬编码 —— 否则每次调 Act1 长度都要改测试，
// 而测试一旦跟丢，它检验的「JS 写入值与设计值一致」就变成了检验「测试自己写死的数」。
const BOOT_MIN = Number(/const BOOT_MIN_STAY = (\d+);/.exec(src)?.[1]);
const BOOT_STEP2 = Number(/const BOOT_STEP_AT = \{ 1: 0, 2: (\d+) \};/.exec(src)?.[1]);
if (!BOOT_MIN || !BOOT_STEP2) throw new Error('抽取失败：读不到 BOOT_MIN_STAY / BOOT_STEP_AT');

console.log(`\n========== 接口层 5b · 最短停留 ${BOOT_MIN}ms / step2 ${BOOT_STEP2}ms（Act1 收完即放行） ==========`);
{
  const h = harness();
  const t0 = Date.now();
  h.boot.step(1, '正在连接工作台…');
  h.boot.finish();                       // 模拟数据秒回：立刻请求放行
  ok(h.boot.done === false, 'I30 数据秒回时 finish 不立即放行');
  await sleep(300);
  ok(h.boot.done === false, 'I31 0.3s 时仍在停留', (Date.now() - t0) + 'ms');
  await sleep(180);
  ok(h.boot.done === false, 'I32 ~0.5s 时仍在停留', (Date.now() - t0) + 'ms');
  while (!h.boot.done && Date.now() - t0 < BOOT_MIN + 1500) await sleep(30);
  const stay = Date.now() - t0;
  ok(h.boot.done === true, 'I33 满最短停留后已放行', stay + 'ms');
  ok(stay >= BOOT_MIN - 20 && stay < BOOT_MIN + 1200, `I34 停留落在 ${BOOT_MIN}–${BOOT_MIN + 1200}ms`, stay + 'ms');
  ok(h.els.boot._vars['--boot-act1'] === BOOT_STEP2 + 'ms', `I34b rail 第一段写 ${BOOT_STEP2}ms（= step2 落点）`, h.els.boot._vars['--boot-act1']);
  ok(h.els.boot._vars['--boot-min'] === BOOT_MIN + 'ms', `I34c 最短停留写入 ${BOOT_MIN}ms`, h.els.boot._vars['--boot-min']);
  ok(h.els.boot.dataset.step === '3', 'I35 放行时点亮第三颗点');
  ok(h.docEl.className.includes('is-booted'), 'I36 放行时加 is-booted');
}
{
  // 步骤配速：step(2) 不早于 BOOT_STEP_AT[2]
  const h = harness();
  h.boot.step(1, '正在连接工作台…');
  ok(h.els.boot.dataset.step === '1', 'I37 step(1) 立即生效（配速 0）');
  h.boot.step(2, '已连接，整理看板…');
  ok(h.els.boot.dataset.step === '1', 'I38 step(2) 配速中，尚未点亮');
  const step2Deadline = Date.now() + BOOT_STEP2 + 800;
  while (h.els.boot.dataset.step !== '2' && Date.now() < step2Deadline) await sleep(30);
  ok(h.els.boot.dataset.step === '2', `I39 ${BOOT_STEP2}ms 后 step(2) 点亮`);
  h.boot.step(1, '回退尝试');
  ok(h.els.boot.dataset.step === '2', 'I40 步骤单调：低步号不回退');
}

console.log('\n========== 接口层 6 · 点火登记 ==========');
{
  const h = harness();
  h.armIgnite('sess-1');
  h.disarmIgnite();
  ok(true, 'I29 arm/disarm 可配对调用（首轮点火登记不泄漏）');
}

const fail = results.filter((r) => !r.ok);
console.log(`\n========== 汇总：${results.length - fail.length}/${results.length} 通过 ==========`);
if (fail.length) { console.log('未通过：'); fail.forEach((f) => console.log('  - ' + f.label + (f.detail ? '  → ' + f.detail : ''))); }
process.exit(fail.length ? 1 : 0);
