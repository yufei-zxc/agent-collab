#!/usr/bin/env node
/**
 * 第 6 条：任务可以单独写「由哪个位置做」；执行通过后由面板另发一张审查单。
 *
 * 只测会真出错的地方：
 *  - role 字段：合法的保留，不合法的拒绝，不填是 null；
 *  - 方案展开：任务默认归「执行」，位置写错报错，审查约定只在「有审查成员、有执行类任务、没关掉」时带上；
 *  - 派单：执行任务到执行成员，审查任务到审查成员；写了位置却没选方案要报错；
 *  - 自动派审查：没全部通过不派、有待批准不派、只派一次、桌面被占用会重试、审查成员接不了单时不换人派；
 *  - 整条链路：执行会话跑完 → 审查会话自动建出来 → 审查成员的指令里有执行会话的结论和改动清单。
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeTask, TaskProtocolError } from '../src/protocol/task.mjs';
import { expandPlan, normalizePlan, PresetError } from '../src/panel/presets.mjs';
import { AutoReviewer, buildReviewBody, REVIEW_SECTIONS, RETRY_DELAYS_MS } from '../src/panel/autoReview.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-review-'));
const SESSIONS = join(TMP, 'sessions');
mkdirSync(SESSIONS, { recursive: true });
const REPORT = '# 报告\n\n## 回报\n结论：把开关加到了派单请求的 urgent 字段\n遗留：还需要补文档\n\ndiff：见附录\n测试命令与原始输出：npm test → 全部通过\n未验证：真机界面\n';
/** 审查成员写的报告：有三节，也带上方案要求的三个词（方案的交接锚点对每条任务都生效）。 */
const REVIEW_REPORT = '# 审查报告\n\n## 结论\n可合。改动只在 src/a.txt 末尾加了一行，和执行方的说明一致。\n\n## 问题\n无。已对照执行方给出的 diff，逐行看过新增内容，没有发现越界改动。\n\n## 复核方式\n在改动目录执行 git diff，对照执行会话的动态记录里列出的文件清单；再复跑一次测试，保存原始输出。未验证的部分：真机界面。\n';
const BASE = { title: '写要点', brief: '把结论写成要点清单。', requiredCapabilities: [], acceptance: { minBytes: 5 } };

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(60);
  }
  return false;
}
/** 抛错才算通过，并核对是哪个字段。 */
function throwsField(fn, field) {
  try { fn(); return '没有抛错'; } catch (error) {
    if (typeof error.field !== 'string') return `抛错但没带字段：${error.message}`;
    return error.field === field ? null : `字段不对：${error.field}`;
  }
}

/** 会真写报告的假成员。onWork 在写报告之前改文件。 */
class Worker extends MemberBase {
  constructor({ id, latencyMs = 40, onWork = null, report = REPORT }) {
    super({ id, kind: 'cli', cost: 2, capabilities: { 'file-write': 1 } });
    this.latencyMs = latencyMs;
    this.onWork = onWork;
    this.report = report;
    this.briefs = [];
  }
  async health() { return { ok: true, detail: '就绪' }; }
  async assign(task) {
    this.briefs.push(task.brief);
    return { taskId: task.taskId, startedAt: Date.now(), outputPath: task.outputPath, worked: false };
  }
  async readResult(h) {
    if (Date.now() - h.startedAt < this.latencyMs) return { status: 'running' };
    if (!h.worked) {
      this.onWork?.(h);
      writeFileSync(h.outputPath, this.report, 'utf8');
      h.worked = true;
    }
    return { status: 'done' };
  }
  async abort() { return { ok: true }; }
}

function makePlan(overrides = {}) {
  return normalizePlan({
    id: 'plan-x',
    name: '三位置',
    roles: {
      decide: { driverId: null, model: '' },
      execute: { driverId: 'doer', model: '', duty: '按契约写代码、跑测试', forbid: '不自己宣布可以合' },
      review: { driverId: 'checker', model: '', duty: '读 diff、挑毛病', forbid: '不动一行代码' },
    },
    rules: ['执行者不能自己宣布可以合'],
    handoff: { execute: ['diff', '测试原始输出'], review: ['结论：可合 / 需修改 / 打回', '每条问题：位置 + 证据 + 最小改法'] },
    tasks: [],
    ...overrides,
  });
}

// ---------------------------------------------------------------- [1] role 字段
console.log('\n[1] 任务契约：role（由哪个位置做）');
{
  const plain = normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md') });
  ok('不填时 role 为 null，且这个键在返回对象里', plain.role === null && Object.hasOwn(plain, 'role'), JSON.stringify(plain.role));
  ok('合法的位置保留', normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), role: 'review' }).role === 'review');
  ok('大写和空格被拒绝', throwsField(() => normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), role: 'Execute' }), 'role') === null);
  ok('带斜杠的路径式写法被拒绝', throwsField(() => normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), role: 'a/b' }), 'role') === null);
  ok('超过 20 个字符被拒绝', throwsField(() => normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), role: 'a'.repeat(21) }), 'role') === null);
  ok('非字符串被拒绝', throwsField(() => normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), role: 1 }), 'role') === null);
  ok('空白字符串当作没填', normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), role: '  ' }).role === null);
}

// ---------------------------------------------------------------- [2] 方案展开
console.log('\n[2] 方案展开：任务归到位置上，审查约定按条件带上');
{
  const plan = makePlan();
  const out = expandPlan(plan, null, { tasks: [{ ...BASE }, { ...BASE, title: '审查', role: 'review' }] });
  const roles = out.tasks.map((t) => t.role);
  ok('没写位置的任务默认归「执行」', roles[0] === 'execute', JSON.stringify(roles));
  ok('写了位置的任务保留', roles[1] === 'review', JSON.stringify(roles));
  ok('每条任务带着位置对应的成员表', out.tasks[0].meta.roles.execute === 'doer' && out.tasks[0].meta.roles.review === 'checker', JSON.stringify(out.tasks[0].meta.roles));
  ok('有审查成员时带上审查约定', out.autoReview?.driverId === 'checker' && Array.isArray(out.autoReview.handoff), JSON.stringify(out.autoReview));

  const off = expandPlan(plan, null, { tasks: [{ ...BASE }], autoReview: false });
  ok('调用方关掉后不带审查约定', off.autoReview === undefined, JSON.stringify(off.autoReview));
  const noReviewer = expandPlan(makePlan({ roles: { execute: { driverId: 'doer', model: '' }, review: { driverId: null, model: '' } } }), null, { tasks: [{ ...BASE }] });
  ok('方案没有审查成员时不带', noReviewer.autoReview === undefined, JSON.stringify(noReviewer.autoReview));
  const onlyReview = expandPlan(plan, null, { tasks: [{ ...BASE, role: 'review' }] });
  ok('这一单只有审查类任务时不带（审查不再触发审查）', onlyReview.autoReview === undefined, JSON.stringify(onlyReview.autoReview));

  let bad = null;
  try { expandPlan(plan, null, { tasks: [{ ...BASE, role: 'boss' }] }); } catch (error) { bad = error; }
  ok('位置写错时报错并指明字段', bad instanceof PresetError && /位置/.test(bad.message) && bad.field === 'tasks[0].role', `${bad?.message} / ${bad?.field}`);

  const tpl = makePlan({ tasks: [{ title: '审查实现', brief: '看 diff', role: 'review' }] });
  const fromTpl = expandPlan(tpl, null, {});
  ok('模板任务的位置带进展开结果', fromTpl.tasks[0]?.role === 'review', JSON.stringify(fromTpl.tasks[0]?.role));
  let badTpl = null;
  try { makePlan({ tasks: [{ title: 'x', brief: 'y', role: 'king' }] }); } catch (error) { badTpl = error; }
  ok('模板任务位置写错，保存方案时就报错', badTpl instanceof PresetError && badTpl.field === 'tasks[0].role', `${badTpl?.message} / ${badTpl?.field}`);
}

// ---------------------------------------------------------------- [3] 自动派审查的判断
console.log('\n[3] 自动派审查：什么时候派、什么时候不派、桌面被占用时重试');
{
  const dir = join(TMP, 'sess3');
  mkdirSync(dir, { recursive: true });
  const config = { state: 'pending', driverId: 'checker', duty: '挑毛病', forbid: '不动代码', handoff: ['结论：可合 / 需修改 / 打回'] };
  const setup = ({ dispatchResult, picked = 'checker', config: configOverride = config }) => {
    const calls = [];
    const waits = [];
    const notes = [];
    const reviewer = new AutoReviewer({
      dispatch: async (body) => { calls.push(body); return typeof dispatchResult === 'function' ? dispatchResult(calls.length) : dispatchResult; },
      pickPreview: () => picked,
      readSession: () => ({ dir, objective: '加紧急开关', tasks: [], results: [], activity: [], autoReview: { ...configOverride } }),
      note: (d, rec) => { notes.push(rec); },
      delay: async (ms) => { waits.push(ms); },
    });
    return { reviewer, calls, waits, notes };
  };

  const notOk = setup({ dispatchResult: { status: 200, payload: { sessionId: 'r1' } } });
  await notOk.reviewer.onSettled('s1', { ok: false, error: 'task-2 没通过' });
  ok('执行没有全部通过：不派审查单', notOk.calls.length === 0, String(notOk.calls.length));
  ok('不派的原因写进动态', notOk.notes.length === 1 && /没有自动派审查单：执行没有全部通过：task-2 没通过/.test(notOk.notes[0].summary), notOk.notes[0]?.summary);

  const none = setup({ dispatchResult: { status: 200, payload: {} }, config: null });
  await none.reviewer.onSettled('s1', { ok: true });
  ok('这一单没有要求自动审查：不派，也不留记录', none.calls.length === 0 && none.notes.length === 0, JSON.stringify(none.notes));

  const pending = setup({ dispatchResult: { status: 200, payload: {} } });
  await pending.reviewer.onSettled('s1', { ok: false, pendingApprovals: 2 });
  ok('还有待批准的任务：不派', pending.calls.length === 0 && /还有 2 条任务待批准/.test(pending.notes[0]?.summary), pending.notes[0]?.summary);

  const good = setup({ dispatchResult: { status: 200, payload: { sessionId: 'r9' } } });
  await good.reviewer.onSettled('s1', { ok: true, pendingApprovals: 0 });
  ok('全部通过：派出一张审查单', good.calls.length === 1, String(good.calls.length));
  const body = good.calls[0];
  ok('审查单指定审查成员，且不派给模拟成员', body.driverId === 'checker' && body.excludeMocks === true, JSON.stringify([body.driverId, body.excludeMocks]));
  ok('审查任务带着验收必须包含的三节', JSON.stringify(body.tasks[0].acceptance.mustContain) === JSON.stringify(REVIEW_SECTIONS), JSON.stringify(body.tasks[0].acceptance));
  ok('审查单自己不再触发自动审查', body.autoReview === undefined, JSON.stringify(body.autoReview));
  ok('派成功后记一条动态', /已自动派审查单：会话 r9/.test(good.notes[0]?.summary), good.notes[0]?.summary);
  ok('第一次就派成时没有等待', good.waits.length === 0, JSON.stringify(good.waits));

  const already = setup({ dispatchResult: { status: 200, payload: {} }, config: { ...config, state: 'dispatched', reviewSessionId: 'r9' } });
  await already.reviewer.onSettled('s1', { ok: true });
  ok('这个执行会话已经派过审查单：再次收尾也不派第二张', already.calls.length === 0 && already.notes.length === 0, JSON.stringify(already.notes));

  const busy = setup({ dispatchResult: (n) => (n < 3 ? { status: 409, payload: { error: '桌面正被 x 占用' } } : { status: 200, payload: { sessionId: 'r10' } }) });
  await busy.reviewer.onSettled('s1', { ok: true });
  ok('桌面被占用时按间隔重试，第三次派成', busy.calls.length === 3 && busy.waits.join(',') === '5000,20000', JSON.stringify(busy.waits));

  const stuck = setup({ dispatchResult: { status: 409, payload: { error: 'busy' } } });
  await stuck.reviewer.onSettled('s1', { ok: true });
  ok('一直被占用：试完所有次数后放弃', stuck.calls.length === RETRY_DELAYS_MS.length && /桌面一直被占用/.test(stuck.notes.at(-1)?.summary), `${stuck.calls.length} / ${stuck.notes.at(-1)?.summary}`);

  const other = setup({ dispatchResult: { status: 200, payload: {} }, picked: 'doer' });
  await other.reviewer.onSettled('s1', { ok: true });
  ok('审查成员接不了单时不换人派', other.calls.length === 0 && /接不了单/.test(other.notes[0]?.summary), other.notes[0]?.summary);

  const badReq = setup({ dispatchResult: { status: 400, payload: { error: '参数不对' } } });
  await badReq.reviewer.onSettled('s1', { ok: true });
  ok('不是桌面占用的错误：不重试，直接记下原因', badReq.calls.length === 1 && badReq.waits.length === 0 && /没有成功：参数不对/.test(badReq.notes[0]?.summary), badReq.notes[0]?.summary);

  const logs = [];
  const crashed = new AutoReviewer({
    dispatch: async () => { throw new Error('派单炸了'); },
    pickPreview: () => 'checker', readSession: () => ({ dir, tasks: [], results: [], activity: [], autoReview: config }),
    note: () => {}, log: (e) => logs.push(e),
  });
  const out = await crashed.onSettled('s1', { ok: true });
  ok('内部出错不向外抛，只记日志', out === null && logs.some((e) => e.action === 'auto-review-failed' && /派单炸了/.test(e.error)), JSON.stringify(logs));
}

// ---------------------------------------------------------------- [4] 审查单的内容
console.log('\n[4] 审查单的内容：来自机器采集的结果，不替成员补写');
{
  const reports = join(TMP, 'reports');
  mkdirSync(reports, { recursive: true });
  const r1 = join(reports, 'task-1.md');
  const r2 = join(reports, 'task-2.md');
  writeFileSync(r1, '# 报告\n\n## 回报\n结论：开关放在 urgent 字段\n遗留：无\n', 'utf8');
  // 报告里没有「结论」那一行：动态记录的说明这时存的是验收原因，不是成员的结论
  writeFileSync(r2, '# 报告\n\n## 做了什么\n补了两段文档\n', 'utf8');
  const body = buildReviewBody({
    execSessionId: '20261206-review-exec',
    objective: '给派单表单加紧急开关',
    tasks: [
      { taskId: 'task-1', title: '改代码', outputPath: r1, workspace: 'C:/x/proj', allowedPaths: ['src'] },
      { taskId: 'task-2', title: '补文档', outputPath: r2 },
    ],
    results: [
      { taskId: 'task-1', accepted: true, driverId: 'doer' },
      { taskId: 'task-2', accepted: false, status: 'failed', driverId: 'doer' },
    ],
    activity: [{
      kind: 'change', taskId: 'task-1', summary: '开关放在 urgent 字段', files: [{ path: 'src/a.ts', status: 'modified', added: 2, deleted: 1 }],
      outOfScope: ['docs/x.md'], commit: { before: 'aaa1111', after: 'aaa1111' },
    }, { kind: 'change', taskId: 'task-2', summary: '验收不通过：缺少「测试原始输出」', files: [] }],
    autoReview: { driverId: 'checker', duty: '挑毛病', forbid: '不动一行代码', handoff: ['结论：可合 / 需修改 / 打回'] },
  });
  const brief = body.tasks[0].brief;
  ok('写明只读不改和禁止事项', brief.includes('只读不改') && brief.includes('你的禁止事项：不动一行代码') && brief.includes('你的职责：挑毛病'), brief.slice(0, 120));
  ok('写明执行会话、目标和改动目录', brief.includes('执行会话：20261206-review-exec') && brief.includes('目标：给派单表单加紧急开关') && brief.includes('改动目录：C:/x/proj（允许改动：src）'), '');
  ok('列出每条任务的成员和验收结论', brief.includes('task-1 改代码（doer，验收通过）') && brief.includes('task-2 补文档（doer，没有通过（failed））'), '');
  ok('带上有采集到的结论、改动清单和范围外改动', brief.includes('结论：开关放在 urgent 字段') && brief.includes('src/a.ts（修改 +2 −1）') && brief.includes('范围外的改动：docs/x.md'), '');
  const briefLines = brief.split('\n');
  const t2 = briefLines.findIndex((l) => l.startsWith('- task-2'));
  ok('没有采集到结论的任务不编造结论，也不把验收原因当成结论', t2 >= 0 && briefLines[t2 + 1]?.startsWith('  报告：') && !brief.includes('验收不通过：缺少'), briefLines.slice(t2, t2 + 3).join(' | '));
  ok('带上报告路径和提交号', brief.includes(`报告：${r1}`) && brief.includes('执行结束时的提交号：aaa1111'), '');
  ok('带上方案里的审查方交接要求', brief.includes('【审查方回复必须包含】\n1. 结论：可合 / 需修改 / 打回'), '');
  ok('回复格式里列出三节', brief.includes('【回复格式】') && REVIEW_SECTIONS.every((s) => brief.includes(s)), '');
  ok('改动目录沿用执行任务的', body.tasks[0].workspace === 'C:/x/proj' && body.tasks[0].allowedPaths[0] === 'src', JSON.stringify(body.tasks[0]));
  ok('审查任务是只读，不交给模拟成员，指定审查成员', body.tasks[0].permissionNeeded === 'read' && body.excludeMocks === true && body.driverId === 'checker', JSON.stringify([body.tasks[0].permissionNeeded, body.excludeMocks, body.driverId]));
  const noScope = buildReviewBody({ execSessionId: 's', objective: 'o', tasks: [{ taskId: 'task-1', title: 't' }], results: [], activity: [], autoReview: { driverId: 'c' } });
  ok('执行时没填改动目录：如实说明以报告为准', noScope.tasks[0].brief.includes('执行时没有填写') && noScope.tasks[0].workspace === undefined, '');
}

// ---------------------------------------------------------------- [5] 整条链路
console.log('\n[5] 面板：选了方案派单，执行任务到执行成员，执行通过后自动派审查单给审查成员');
{
  const repo = join(TMP, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'a.txt'), 'l1\n', 'utf8');
  gitInit(repo);

  const doer = new Worker({ id: 'doer', onWork: () => appendFileSync(join(repo, 'src', 'a.txt'), 'l2\n', 'utf8') });
  const checker = new Worker({ id: 'checker', report: REVIEW_REPORT });
  const controller = new CollabController({
    drivers: [doer, checker], sessionsRoot: SESSIONS,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox5.jsonl') }),
  });
  const panel = createPanelServer({ controller, sessionsRoot: SESSIONS, presetsPath: join(TMP, 'p5.json') });
  const { url } = await panel.listen(0);
  const call = async (method, path, body) => {
    const res = await fetch(url + path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, data, text };
  };
  const saved = await call('POST', '/api/plans', makePlan());
  ok('方案保存成功', saved.status === 200, saved.text.slice(0, 120));

  const d = await call('POST', '/api/dispatch', {
    objective: '给派单表单加紧急开关',
    planId: 'plan-x',
    tasks: [{ ...BASE, title: '改代码', workspace: repo, allowedPaths: ['src'] }],
  });
  const execId = d.data?.sessionId;
  ok('派单成功', d.status === 200 && typeof execId === 'string', d.text.slice(0, 160));
  const session = () => call('GET', `/api/session?id=${execId}`);

  ok('展开后的任务带位置「执行」', (await session()).data.tasks[0].role === 'execute', JSON.stringify((await session()).data.tasks[0].role));
  ok('执行会话记下了审查约定', (await session()).data.autoReview?.state === 'pending' && (await session()).data.autoReview?.driverId === 'checker', JSON.stringify((await session()).data.autoReview));

  const dispatched = await until(async () => (await session()).data.autoReview?.state === 'dispatched', 20000);
  ok('执行通过后自动派出审查单', dispatched, JSON.stringify((await session()).data.autoReview));
  const reviewId = (await session()).data.autoReview?.reviewSessionId ?? '';
  ok('执行任务派给了执行成员，执行成员只接到这一条', doer.briefs.length === 1, String(doer.briefs.length));
  const reviewDone = await until(async () => {
    const j = await call('GET', `/api/job?id=${reviewId}`);
    return j.data?.phase === 'done' || j.data?.phase === 'failed';
  });
  const review = (await call('GET', `/api/session?id=${reviewId}`)).data;
  ok('审查会话跑完', reviewDone && review.results?.[0]?.accepted === true, JSON.stringify(review.results?.[0]?.status));
  ok('审查任务派给了审查成员', review.results?.[0]?.driverId === 'checker', JSON.stringify(review.results?.[0]?.driverId));
  ok('审查成员只接到审查这一条', checker.briefs.length === 1, String(checker.briefs.length));
  const brief = checker.briefs[0] ?? '';
  ok('审查指令里有执行会话号和执行成员的结论', brief.includes(`执行会话：${execId}`) && brief.includes('结论：把开关加到了派单请求的 urgent 字段'), brief.slice(0, 300));
  ok('审查指令里有采集到的改动清单', brief.includes('src/a.txt（修改 +1 −0）'), '');
  ok('审查指令里有方案里的禁止事项', brief.includes('不动一行代码'), '');
  ok('审查会话自己没有再触发审查', review.autoReview === null, JSON.stringify(review.autoReview));
  const actNow = (await session()).data.activity;
  const changeIdx = actNow.findIndex((r) => r.kind === 'change' && r.taskId === 'task-1');
  const noteIdx = actNow.findIndex((r) => r.kind === 'note' && r.actor === '面板');
  ok('执行会话的动态里先有改动记录，后有派审查的留言（派审查前先等改动采集完成）', changeIdx >= 0 && noteIdx > changeIdx, JSON.stringify(actNow.map((r) => [r.kind, r.taskId, r.actor])));

  // 关掉自动审查
  doer.briefs = [];
  checker.briefs = [];
  const off = await call('POST', '/api/dispatch', {
    objective: '关掉自动审查', planId: 'plan-x', autoReview: false,
    tasks: [{ ...BASE, title: '再改一次' }],
  });
  const offId = off.data?.sessionId;
  await until(async () => (await call('GET', `/api/job?id=${offId}`)).data?.phase !== 'running');
  await sleep(300);
  ok('调用方关掉后不派审查单', off.status === 200 && (await call('GET', `/api/session?id=${offId}`)).data.autoReview === null && checker.briefs.length === 0, JSON.stringify((await call('GET', `/api/session?id=${offId}`)).data.autoReview));

  // 写了位置却没选方案
  const noPlan = await call('POST', '/api/dispatch', { objective: 'x', tasks: [{ ...BASE, role: 'execute' }] });
  ok('写了位置却没选方案：400，指明字段', noPlan.status === 400 && noPlan.data.field === 'role', `${noPlan.status} ${noPlan.text.slice(0, 100)}`);

  // 同一张单里既有执行任务又有审查任务：各归各的位置
  doer.briefs = [];
  checker.briefs = [];
  const mixed = await call('POST', '/api/dispatch', {
    objective: '执行加审查一张单', planId: 'plan-x', autoReview: false,
    tasks: [{ ...BASE, title: '做' }, { ...BASE, title: '查', role: 'review' }],
  });
  const mixedId = mixed.data?.sessionId;
  await until(async () => (await call('GET', `/api/job?id=${mixedId}`)).data?.phase !== 'running');
  const mixedRes = (await call('GET', `/api/session?id=${mixedId}`)).data.results ?? [];
  // 同一个面板进程里 task-1 这个编号已被前面的会话占用，这一单的第一条会自动带会话前缀，所以按顺序取
  ok('执行任务到执行成员，审查任务到审查成员', mixedRes[0]?.driverId === 'doer' && mixedRes[1]?.driverId === 'checker', JSON.stringify(mixedRes.map((r) => [r.title, r.taskId, r.driverId])));

  // 续跑后全部通过，同样自动派审查
  doer.briefs = [];
  checker.briefs = [];
  const pend = await call('POST', '/api/dispatch', {
    objective: '有待批准任务的一单', planId: 'plan-x',
    tasks: [{ ...BASE, title: '先做' }, { ...BASE, title: '上线', permissionNeeded: 'irreversible' }],
  });
  const pendId = pend.data?.sessionId;
  await until(async () => (await call('GET', `/api/job?id=${pendId}`)).data?.phase !== 'running');
  await until(async () => (await call('GET', `/api/session?id=${pendId}`)).data.autoReview?.state === 'skipped', 10000);
  ok('有待批准的任务时不派审查单，原因写进动态', /待批准/.test((await call('GET', `/api/session?id=${pendId}`)).data.autoReview?.reason ?? ''), JSON.stringify((await call('GET', `/api/session?id=${pendId}`)).data.autoReview));
  // 同一个面板进程里 task-1、task-2 这些默认编号会被前面的会话占住，后面的会话自动带会话前缀，这里按顺序取第二条
  const secondTask = ((await call('GET', `/api/session?id=${pendId}`)).data.tasks ?? [])[1]?.taskId;
  const resumed = await call('POST', '/api/decide', { sessionId: pendId, taskIds: [secondTask], decision: 'approve', decidedBy: '哥哥' });
  ok('批准并续跑成功', resumed.status === 200 && resumed.data.ok === true, resumed.text.slice(0, 160));
  const afterResume = await until(async () => (await call('GET', `/api/session?id=${pendId}`)).data.autoReview?.state === 'dispatched', 20000);
  ok('续跑后全部通过：自动派出审查单', afterResume, JSON.stringify((await call('GET', `/api/session?id=${pendId}`)).data.autoReview));
  await panel.close();
}

function gitInit(dir) {
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init');
}

/**
 * 清临时目录。Windows 上收尾偶发 EBUSY：审查链路的服务端刚写完 artifacts，
 * 文件句柄还没放掉，rmdir 就撞上了。断言此时已经全部跑完，清理失败不该判测试失败——
 * 重试几次，仍失败就告警并把路径打出来（留着不影响下一次运行，临时目录会自己攒）。
 */
function cleanupTemp(dir, attempts = 6) {
  for (let i = 0; i < attempts; i++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
      return true;
    } catch (e) {
      if (i === attempts - 1) {
        console.warn(`警告：临时目录清理失败（${e.code ?? e.message}）：${dir}`);
        return false;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    }
  }
  return false;
}

cleanupTemp(TMP);
console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
