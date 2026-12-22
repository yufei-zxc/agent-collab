#!/usr/bin/env node
/**
 * WorkBuddy 复审（20261206071609-review-merge）必改项的回归守卫。
 *
 * 覆盖本轮真实修掉的四处：
 *  Q7-A  异步收尾「取值本身抛错」→ settleSafe 必须仍然收尾并留日志（否则静默僵尸锁）；
 *  Q1    #notify 遇到非 Error 抛出（throw null）不得零日志，且日志要带 sessionId/driverId；
 *  Q4    同步段 abort / release 二次抛错必须留痕，且不得顶替原始错误；
 *  Q7-B  默认 taskId 跨会话撞键 → 仅在真会撞键时加会话前缀，正常单仍是 task-N。
 * 全部用假 driver / 假 hub，不碰真桌面、不写项目目录。
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatch, GuiLock, JobRegistry, readArtifactFile, forwardEvent } from '../src/panel/workbench.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { Notifier } from '../src/notify/channels.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-review-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GUI = { id: 'workbuddy-ui', kind: 'workbuddy' };

function env({ run, onChange, hub, driver } = {}) {
  const dir = mkdtempSync(join(TMP, 'case-'));
  const lock = new GuiLock(join(dir, '.gui-lock.json'), onChange ? { onChange } : {});
  lock.init();
  const logs = [];
  const h = hub ?? { broadcast() {} };
  const jobs = new JobRegistry(h, { log: (e) => logs.push(e) });
  const d = driver ?? GUI;
  const controller = {
    drivers: [d],
    previewRoute: () => ({ picked: { driver: d } }),
    run: run ?? (() => Promise.resolve({ ok: true })),
  };
  return {
    dir, lock, jobs, hub: h, logs, controller,
    deps: { controller, sessionsRoot: dir, lock, jobs, hub: h, log: (e) => logs.push(e) },
  };
}

function body(label, tasks) {
  return {
    objective: '复审必改项回归',
    sessionLabel: label,
    tasks: tasks ?? [{ title: 'x', brief: 'x', outputPath: 'o.md', requiredCapabilities: ['local-exec'] }],
  };
}

console.log('\n[1] Q7-A 异步收尾取值抛错仍须收尾（settleSafe）');
for (const [name, run, wantLog] of [
  ['resolve null', () => Promise.resolve(null), 'dispatch-settle-prepare-failed'],
  ['resolve undefined', () => Promise.resolve(undefined), 'dispatch-settle-prepare-failed'],
  ['reject null', () => Promise.reject(null), 'dispatch-run-failed'],
  ['reject 裸字符串', () => Promise.reject('炸了'), 'dispatch-run-failed'],
]) {
  const e = env({ run });
  const r = dispatch(e.deps, body('settle'));
  ok(`${name}：同步仍 200`, r.status === 200, String(r.status));
  await sleep(120);
  const rec = e.jobs.list()[0];
  ok(`${name}：记录已终结`, rec?.phase === 'failed' && rec?.endedAt, `${rec?.phase}/${rec?.endedAt}`);
  ok(`${name}：锁已释放`, e.lock.snapshot().busy === false);
  ok(`${name}：留下收尾日志`, e.logs.some((l) => l.action === wantLog),
    JSON.stringify(e.logs.map((l) => l.action)));
}

console.log('\n[2] Q7-A 非 Error 拒绝的错误文本不得丢失');
{
  const e = env({ run: () => Promise.reject('裸字符串错误') });
  dispatch(e.deps, body('errtext'));
  await sleep(120);
  const rec = e.jobs.list()[0];
  ok('error 记为原文而非 undefined', rec?.error === '裸字符串错误', String(rec?.error));
}
{
  const e = env({ run: () => Promise.reject(null) });
  dispatch(e.deps, body('errnull'));
  await sleep(120);
  const rec = e.jobs.list()[0];
  ok('reject null 也有可读 error', typeof rec?.error === 'string' && rec.error.length > 0, String(rec?.error));
}

console.log('\n[3] Q7-A 正常路径不受影响');
{
  const e = env({ run: () => Promise.resolve({ ok: true, pendingApprovals: [1, 2] }) });
  dispatch(e.deps, body('normal'));
  await sleep(120);
  const rec = e.jobs.list()[0];
  ok('正常单仍 done', rec?.phase === 'done', rec?.phase);
  ok('pendingApprovals 正确透传', rec?.pendingApprovals === 2, String(rec?.pendingApprovals));
  ok('锁已释放', e.lock.snapshot().busy === false);
  ok('正常路径不产生失败日志', !e.logs.some((l) => String(l.action).includes('failed')),
    JSON.stringify(e.logs.map((l) => l.action)));
}

console.log('\n[4] Q1 #notify 遇非 Error 抛出不得零日志');
for (const [name, thrown, want] of [
  ['throw null', null, 'null'],
  ['throw 字符串', '通知炸了', '通知炸了'],
  ['throw Error', new Error('普通错误'), '普通错误'],
]) {
  const logs = [];
  const lock = new GuiLock(join(mkdtempSync(join(TMP, 'notify-')), '.gui-lock.json'), {
    onChange: () => { throw thrown; },
    log: (e) => logs.push(e),
  });
  lock.init();
  logs.length = 0;
  lock.acquire({ sessionId: 's-notify', driverId: 'workbuddy-ui' });
  const entry = logs.find((l) => l.action === 'gui-lock-notify-failed');
  ok(`${name}：有日志`, Boolean(entry), JSON.stringify(logs));
  ok(`${name}：error 可读`, entry?.error === want, String(entry?.error));
  ok(`${name}：带 sessionId`, entry?.sessionId === 's-notify', String(entry?.sessionId));
  ok(`${name}：带 driverId`, entry?.driverId === 'workbuddy-ui', String(entry?.driverId));
  ok(`${name}：锁本身仍生效`, lock.snapshot().busy === true);
}

console.log('\n[5] Q4 同步段二次抛错须留痕且不顶替原错误');
{
  const e = env({ hub: { broadcast(evt) { if (evt === 'session.updated') throw new Error('会话广播失败'); } } });
  e.lock.release = () => { throw new Error('release-抛错'); };
  let threw = null;
  try { dispatch(e.deps, body('sync')); } catch (err) { threw = err; }
  ok('原始错误未被顶替', threw?.message === '会话广播失败', threw?.message);
  ok('release 失败已记日志', e.logs.some((l) => l.action === 'dispatch-release-failed'),
    JSON.stringify(e.logs.map((l) => l.action)));
  ok('记录已收尾', e.jobs.list()[0]?.phase === 'failed');
}
{
  const e = env({ hub: { broadcast(evt) { if (evt === 'session.updated') throw new Error('会话广播失败'); } } });
  e.jobs.abort = () => { throw new Error('abort-抛错'); };
  let threw = null;
  try { dispatch(e.deps, body('sync2')); } catch (err) { threw = err; }
  ok('abort 失败不顶替原错误', threw?.message === '会话广播失败', threw?.message);
  ok('abort 失败已记日志', e.logs.some((l) => l.action === 'dispatch-abort-failed'),
    JSON.stringify(e.logs.map((l) => l.action)));
  ok('abort 失败后仍执行 release', e.lock.snapshot().busy === false);
}

console.log('\n[6] Q7-B 默认 taskId 仅在真撞键时加会话前缀');
// 撞键只可能发生在「两个会话同时在跑」时。GUI 单彼此互斥（第二单必然 409），
// 所以这里用 mock 驱动 —— 它不占 GUI 锁，才构造得出并存的两个会话。
const MOCK = { id: 'mock-writer', kind: 'mock' };
{
  const e = env({ driver: MOCK, run: () => new Promise(() => {}) });   // 永不结束，保持 running
  const a = dispatch(e.deps, body('sessA'));
  const b = dispatch(e.deps, body('sessB'));
  ok('两个会话都建起来了', a.status === 200 && b.status === 200, `${a.status}/${b.status}`);
  const sA = a.payload.sessionId;
  const sB = b.payload.sessionId;
  ok('先一会话仍用 task-1（约定不变）', e.jobs.sessionOfTask('task-1') === sA,
    String(e.jobs.sessionOfTask('task-1')));
  ok('后一会话改用带前缀的 id', e.jobs.sessionOfTask(`${sB}-t1`) === sB,
    String(e.jobs.sessionOfTask(`${sB}-t1`)));
  ok('两会话事件不再互相错投', e.jobs.sessionOfTask('task-1') !== sB);
}
{
  // 收敛复审 R4：finish 有意不清 taskIndex，会话结束后索引仍指向它，
  // 迟到事件照样错投。故判据放宽为「索引仍指向别的会话」，不再看 phase。
  const e = env({ driver: MOCK, run: () => Promise.resolve({ ok: true }) });
  const a = dispatch(e.deps, body('doneA'));
  await sleep(120);
  const b = dispatch(e.deps, body('doneB'));
  const sB = b.payload.sessionId;
  ok('前一会话已结束也仍加前缀（索引未被清）',
    e.jobs.sessionOfTask(`${sB}-t1`) === sB, String(e.jobs.sessionOfTask(`${sB}-t1`)));
  ok('task-1 仍指向先一会话，迟到事件不错投',
    e.jobs.sessionOfTask('task-1') === a.payload.sessionId, String(e.jobs.sessionOfTask('task-1')));
  ok('前一会话记录未被改写', e.jobs.get(a.payload.sessionId)?.phase === 'done');
}
{
  const e = env({ driver: MOCK, run: () => new Promise(() => {}) });
  const t = [{ taskId: 'dup', title: 'x', brief: 'x', outputPath: 'o.md', requiredCapabilities: ['local-exec'] }];
  dispatch(e.deps, body('dupA', t));
  const b = dispatch(e.deps, body('dupB', t));
  ok('显式重名不改归属但必须留痕',
    e.logs.some((l) => l.action === 'job-taskid-collision' && l.taskId === 'dup'),
    JSON.stringify(e.logs.map((l) => l.action)));
  ok('撞键日志带 from/to', e.logs.some((l) => l.action === 'job-taskid-collision' && l.to === b.payload.sessionId));
}

console.log('\n[7] 收敛复审 R1：取值即抛自身的对象也必须收尾');
{
  // nasty 的 message / toString / Symbol.toPrimitive 全部抛出自身：
  // 老写法在 settleSafe 的 catch 里再取一次值就会二次抛出，settle 仍不被调用。
  const nasty = new Proxy({}, {
    get(_t, k) {
      if (k === 'message' || k === 'toString' || k === Symbol.toPrimitive || k === 'stack') throw nasty;
      return undefined;
    },
  });
  for (const [name, run] of [
    ['resolve 的 ok getter 抛 nasty', () => Promise.resolve(new Proxy({}, {
      get(_t, k) { if (k === 'ok') throw nasty; return undefined; },
    }))],
    ['reject nasty', () => Promise.reject(nasty)],
  ]) {
    const e = env({ run });
    dispatch(e.deps, body('nasty'));
    await sleep(150);
    const rec = e.jobs.list()[0];
    ok(`${name}：记录已终结`, rec?.phase === 'failed' && rec?.endedAt, `${rec?.phase}/${rec?.endedAt}`);
    ok(`${name}：锁已释放`, e.lock.snapshot().busy === false);
    ok(`${name}：error 是可读字符串`, typeof rec?.error === 'string' && rec.error.length > 0, String(rec?.error));
    ok(`${name}：留下收尾日志`,
      e.logs.some((l) => ['dispatch-settle-prepare-failed', 'dispatch-run-failed'].includes(l.action)),
      JSON.stringify(e.logs.map((l) => l.action)));
  }
}

console.log('\n[8] 收敛复审 R2：release 的失败日志要能定位到是哪一单');
{
  const logs = [];
  const lock = new GuiLock(join(mkdtempSync(join(TMP, 'rel-')), '.gui-lock.json'), {
    onChange: () => { throw new Error('通知炸了'); },
    log: (e) => logs.push(e),
  });
  lock.init();
  lock.acquire({ sessionId: 's-rel', driverId: 'workbuddy-ui' });
  logs.length = 0;
  lock.release('s-rel');
  const entry = logs.find((l) => l.where === 'release');
  ok('release 日志带 sessionId（不是 null）', entry?.sessionId === 's-rel', String(entry?.sessionId));
  ok('release 日志带 driverId（不是 null）', entry?.driverId === 'workbuddy-ui', String(entry?.driverId));
  ok('锁确实已释放', lock.snapshot().busy === false);
}
{
  const logs = [];
  const lock = new GuiLock(join(mkdtempSync(join(TMP, 'relp-')), '.gui-lock.json'), {
    onChange: () => { throw new Error('通知炸了'); },
    log: (e) => logs.push(e),
  });
  lock.init();
  lock.acquire({ sessionId: 's-relp', driverId: 'dsh' });
  logs.length = 0;
  lock.releaseProcess();
  const entry = logs.find((l) => l.where === 'releaseProcess');
  ok('releaseProcess 日志带 sessionId', entry?.sessionId === 's-relp', String(entry?.sessionId));
}

console.log('\n[9] 收敛复审 R4：加前缀后仍能按旧文件名取产物');
{
  const e = env({ driver: MOCK, run: () => new Promise(() => {}) });
  // 不给 outputPath，才会走默认的 task-N.md（给了 o.md 就测不到文件名约定）
  const bare = [{ title: 'x', brief: 'x', requiredCapabilities: ['local-exec'] }];
  const a = dispatch(e.deps, body('artA', bare));
  const b = dispatch(e.deps, body('artB', bare));
  const dirA = join(e.dir, a.payload.sessionId);
  const dirB = join(e.dir, b.payload.sessionId);
  writeFileSync(join(dirA, 'artifacts', 'task-1.md'), 'A 的产物', 'utf8');
  writeFileSync(join(dirB, 'artifacts', 'task-1.md'), 'B 的产物', 'utf8');
  const sB = b.payload.sessionId;
  const byId = readArtifactFile(dirB, `${sB}-t1`);
  ok('B 按自己的新 taskId 可取', byId.status === 200 && byId.body === 'B 的产物', String(byId.status));
  const byName = readArtifactFile(dirB, 'task-1');
  ok('B 按旧文件名 task-1 也可取（别名匹配）', byName.status === 200 && byName.body === 'B 的产物',
    `${byName.status}/${byName.body ?? JSON.stringify(byName.payload)}`);
  const aByName = readArtifactFile(dirA, 'task-1');
  ok('A 不受影响', aByName.status === 200 && aByName.body === 'A 的产物', String(aByName.status));
}

console.log('\n[10] 收敛复审 R8-A：生产接线必须把 log 传进 JobRegistry');
{
  const src = readFileSync(new URL('../src/panel/server.mjs', import.meta.url), 'utf8');
  ok('server.mjs 用 new JobRegistry(hub, { log })',
    /new JobRegistry\(hub,\s*\{\s*log\s*\}\)/.test(src),
    (src.match(/new JobRegistry\([^)]*\)/) ?? ['未找到'])[0]);
  const single = readFileSync(new URL('../agent-collab.single.mjs', import.meta.url), 'utf8');
  ok('单文件产物同样传了 log',
    /new JobRegistry\(hub,\s*\{\s*log\s*\}\)/.test(single),
    (single.match(/new JobRegistry\([^)]*\)/) ?? ['未找到'])[0]);
  // 光传 log 还不够：接收端若只在 entry.error 非空时打印，
  // 没有 error 字段的 job-taskid-collision 照样被丢掉（本轮实测）。
  const cli = readFileSync(new URL('../src/cli.mjs', import.meta.url), 'utf8');
  ok('cli 日志接收端不再只认 entry.error',
    !/if \(entry\.error\) console\.error/.test(cli), '仍写着 if (entry.error)');
  ok('cli 接收端会输出无 error 的告警',
    /entry\.error \?\? JSON\.stringify\(entry\)/.test(cli), '未找到兜底输出');
}

console.log('\n[11] 已知缺陷：run 返回非 Promise / 同步抛错也必须收尾');
for (const [name, run, wantPhase, wantLog] of [
  // Promise.resolve 会把普通值收编成 fulfilled，所以 {ok:true} 是正常成功单，不该有失败日志
  ['返回 undefined', () => undefined, 'failed', 'dispatch-settle-prepare-failed'],
  ['返回普通对象', () => ({ ok: true }), 'done', null],
  ['同步抛错', () => { throw new Error('run 同步炸了'); }, 'failed', 'dispatch-run-failed'],
  ['then getter 抛错', () => ({ get then() { throw new Error('then getter 炸了'); } }), 'failed', 'dispatch-run-failed'],
]) {
  const e = env({ run });
  let threw = null;
  try { dispatch(e.deps, body('shape')); } catch (err) { threw = err?.message ?? String(err); }
  await sleep(150);
  const rec = e.jobs.list()[0];
  ok(`${name}：不再把异常抛出 dispatch`, threw === null, String(threw));
  ok(`${name}：记录已终结为 ${wantPhase}`, rec?.phase === wantPhase && rec?.endedAt, `${rec?.phase}/${rec?.endedAt}`);
  ok(`${name}：锁已释放`, e.lock.snapshot().busy === false);
  if (wantLog) {
    ok(`${name}：留下 ${wantLog}`, e.logs.some((l) => l.action === wantLog),
      JSON.stringify(e.logs.map((l) => l.action)));
  } else {
    ok(`${name}：正常收编不产生失败日志`, !e.logs.some((l) => String(l.action).includes('failed')),
      JSON.stringify(e.logs.map((l) => l.action)));
  }
}

console.log('\n[12] 已知缺陷：task.* 事件自带 sessionId，转发不再靠索引猜');
{
  // 真实 CollabController + MockDriver，跑一个必然验收失败的任务，捕获真实事件
  const dir = mkdtempSync(join(TMP, 'evt-'));
  const evts = [];
  const notifier = new Notifier({
    channels: [{ type: 'json', path: join(dir, 'outbox.jsonl') }],
    outboxPath: join(dir, 'outbox.jsonl'),
  });
  const ctl = new CollabController({
    drivers: [new MockDriver({ id: 'm-evt', latencyMs: 1 })],
    sessionsRoot: dir,
    notifier,
    onEvent: (e) => evts.push(e),
  });
  const out = await ctl.run({
    objective: '事件 sessionId 验收',
    sessionLabel: 'evt',
    skipDiscussion: true,
    tasks: [{
      taskId: 'dup', title: 'x', brief: 'x',
      requiredCapabilities: ['file-write'], permissionNeeded: 'write',
      acceptance: { minBytes: 999999 },
    }],
  });
  const taskEvts = evts.filter((e) => String(e.type).startsWith('task.'));
  ok('真的产生了 task.* 事件', taskEvts.length > 0, String(taskEvts.length));
  ok('每条 task.* 都带 sessionId', taskEvts.every((e) => typeof e.sessionId === 'string' && e.sessionId),
    JSON.stringify(taskEvts.map((e) => [e.type, e.sessionId])));
  const realId = out.sessionId ?? out.session?.id;
  ok('sessionId 与实际会话一致', taskEvts.every((e) => e.sessionId === realId), String(realId));
}
{
  // 索引指向 A，但事件自称 B —— 必须听事件的，不能听索引
  const e = env({ driver: MOCK, run: () => new Promise(() => {}) });
  const t = [{ taskId: 'dup', title: 'x', brief: 'x', outputPath: 'o.md', requiredCapabilities: ['local-exec'] }];
  const a = dispatch(e.deps, body('fwdA', t));
  const seen = [];
  const hub = { broadcast: (evt, payload) => seen.push([evt, payload]) };
  forwardEvent({ type: 'task.verified', taskId: 'dup', ok: true, sessionId: 'sess-B' }, {
    controller: e.controller, jobs: e.jobs, hub, lock: e.lock, log: () => {},
  });
  ok('优先用事件自带的 sessionId', seen.some(([ev, p]) => ev === 'session.updated' && p.sessionId === 'sess-B'),
    JSON.stringify(seen));
  ok('没有错投给索引里的 A', !seen.some(([ev, p]) => p.sessionId === a.payload.sessionId));
  seen.length = 0;
  forwardEvent({ type: 'task.verified', taskId: 'dup', ok: true }, {
    controller: e.controller, jobs: e.jobs, hub, lock: e.lock, log: () => {},
  });
  ok('老事件不带 sessionId 时仍回退索引',
    seen.some(([ev, p]) => ev === 'session.updated' && p.sessionId === a.payload.sessionId), JSON.stringify(seen));
}

rmSync(TMP, { recursive: true, force: true });

console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：${failures.join(' / ')}`);
  console.log(`通过 ${pass} 项`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
process.exit(0);