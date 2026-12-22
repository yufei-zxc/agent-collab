#!/usr/bin/env node
/**
 * dispatch 异常路径回滚验收（JobRegistry.abort）。
 *
 * 只测会真出错的地方：
 *  - 同步段任一步抛错后，GUI 锁必须释放、任务记录必须收尾（否则前端永远显示「在跑」）；
 *  - abort 必须清 taskIndex，否则 sessionOfTask 指向一个从未跑过的会话；
 *  - 回滚自身抛错绝不能顶替原始错误（这是审查实测到的失效模式）；
 *  - start 之前失败时记录尚未建立，abort 必须安全返回 null；
 *  - mock 单走同一路径不得误放他人的锁。
 * 全部用假 driver / 假 hub，不碰真桌面、不写项目目录。
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatch, GuiLock, JobRegistry } from '../src/panel/workbench.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-abort-'));

const GUI = { id: 'workbuddy-ui', kind: 'workbuddy' };
const MOCK = { id: 'mock-writer', kind: 'mock' };

function body(label = 'abort') {
  return {
    objective: '回滚验收',
    sessionLabel: label,
    tasks: [{
      taskId: 'a1', title: '回滚用例', brief: '不会真跑', outputPath: 'o.md',
      requiredCapabilities: ['local-exec'],
    }],
  };
}

/**
 * 造一套可注入故障的 dispatch 环境。
 * failAt: 'mkdir' | 'start-broadcast' | 'session-updated' | 'log' | 'abort-broadcast' | null
 */
function harness({ failAt = null, gui = true, jobsStub = null } = {}) {
  const dir = mkdtempSync(join(TMP, 'case-'));
  let sessionsRoot = dir;
  if (failAt === 'mkdir') {
    sessionsRoot = join(dir, 'i-am-a-file');
    writeFileSync(sessionsRoot, 'x', 'utf8');
  }
  const lock = new GuiLock(join(dir, '.gui-lock.json'));
  lock.init();

  const events = [];
  let n = 0;
  const hub = {
    broadcast(evt, payload) {
      n++;
      events.push({ evt, payload });
      // 第1次=start 内 job.phase；第2次=dispatch 的 session.updated
      if (failAt === 'start-broadcast' && n === 1) throw new Error('start 广播失败');
      // abort-broadcast 组必须先在 session.updated 处失败进 catch，再让回滚广播也失败
      if ((failAt === 'session-updated' || failAt === 'abort-broadcast') && n === 2) throw new Error('会话广播失败');
      // abort 内的广播：start 成功后 n 已到 2，abort 是第 3、4 次
      if (failAt === 'abort-broadcast' && n >= 3) throw new Error('回滚广播也失败');
    },
  };
  const jobs = jobsStub ?? new JobRegistry(hub);
  const driver = gui ? GUI : MOCK;
  let runCalled = false;
  const controller = {
    drivers: [driver],
    previewRoute: () => ({ picked: { driver } }),
    run: () => { runCalled = true; return Promise.resolve({ ok: true }); },
  };
  const log = () => { if (failAt === 'log') throw new Error('日志写入失败'); };

  const run = () => dispatch({ controller, sessionsRoot, lock, jobs, hub, log }, body());
  return { lock, jobs, hub, events, run, wasRunCalled: () => runCalled };
}

function catchOf(h) {
  try { h.run(); return null; } catch (e) { return e; }
}

console.log('\n[1] 同步段抛错 → 锁释放 + 记录收尾');
{
  const h = harness({ failAt: 'session-updated' });
  const e = catchOf(h);
  ok('dispatch 抛出原错误', e?.message === '会话广播失败', e?.message);
  ok('锁已释放', h.lock.snapshot().busy === false);
  const rec = h.jobs.list()[0];
  ok('记录 phase=failed', rec?.phase === 'failed', rec?.phase);
  ok('endedAt 非空', !!rec?.endedAt);
  ok('error 记录原 message', rec?.error === '会话广播失败', rec?.error);
  ok('taskIndex 已清理', h.jobs.sessionOfTask('a1') === null);
  ok('controller.run 从未被调用', h.wasRunCalled() === false);
}

console.log('\n[2] jobs.start 内部广播抛错（记录已建立）');
{
  const h = harness({ failAt: 'start-broadcast' });
  const e = catchOf(h);
  ok('抛出原错误', e?.message === 'start 广播失败', e?.message);
  ok('锁已释放', h.lock.snapshot().busy === false);
  const rec = h.jobs.list()[0];
  ok('记录仍被收尾', rec?.phase === 'failed', rec?.phase);
  ok('taskIndex 已清理', h.jobs.sessionOfTask('a1') === null);
}

console.log('\n[3] log 抛错（同步段最后一步）');
{
  const h = harness({ failAt: 'log' });
  const e = catchOf(h);
  ok('抛出原错误', e?.message === '日志写入失败', e?.message);
  ok('锁已释放', h.lock.snapshot().busy === false);
  ok('记录被收尾', h.jobs.list()[0]?.phase === 'failed');
}

console.log('\n[4] mkdirSync 抛错（start 之前，记录尚未建立）');
{
  const h = harness({ failAt: 'mkdir' });
  const e = catchOf(h);
  ok('抛出文件系统错误', !!e && (e.code === 'ENOTDIR' || e.code === 'ENOENT' || e.code === 'EEXIST'), e?.code);
  ok('锁已释放', h.lock.snapshot().busy === false);
  ok('无残留任务记录', h.jobs.list().length === 0);
}

console.log('\n[5] start 自身抛错且未建记录 → abort 安全返回 null');
{
  const stub = { start() { throw new Error('登记失败'); }, abort: JobRegistry.prototype.abort, jobs: new Map(), taskIndex: new Map(), hub: { broadcast() {} }, list() { return []; }, sessionOfTask() { return null; } };
  const h = harness({ jobsStub: stub });
  const e = catchOf(h);
  ok('抛出原错误', e?.message === '登记失败', e?.message);
  ok('锁已释放', h.lock.snapshot().busy === false);
  ok('abort 对不存在记录返回 null 不抛', stub.abort('nope') === null);
}

console.log('\n[6] 回滚自身广播也抛错 → 原错误不被顶替');
{
  const h = harness({ failAt: 'abort-broadcast' });
  const e = catchOf(h);
  ok('抛出的仍是原始错误', e?.message === '会话广播失败', e?.message);
  ok('锁已释放', h.lock.snapshot().busy === false);
  ok('记录仍被收尾', h.jobs.list()[0]?.phase === 'failed');
}

console.log('\n[7] mock 单走同一路径，不得误放他人锁');
{
  const h = harness({ failAt: 'session-updated', gui: false });
  // 先让别的会话占住锁
  h.lock.acquire({ driverId: 'someone-else', sessionId: 'other-session' });
  const e = catchOf(h);
  ok('抛出原错误', e?.message === '会话广播失败', e?.message);
  const snap = h.lock.snapshot();
  ok('他人锁仍在', snap.busy === true && snap.sessionId === 'other-session', JSON.stringify(snap));
  ok('mock 单记录也被收尾', h.jobs.list()[0]?.phase === 'failed');
}

console.log('\n[8] abort 对不存在记录 / 二次 abort 的真实行为');
{
  const seen = [];
  const jobs = new JobRegistry({ broadcast(e, p) { seen.push(e); } });
  const before = seen.length;
  ok('不存在记录返回 null', jobs.abort('ghost') === null);
  ok('不存在记录时 0 次广播', seen.length === before, `实际 ${seen.length - before}`);

  jobs.start({ sessionId: 's1', dir: TMP, taskCount: 1, taskIds: ['t1'], gui: true, driverId: 'x' });
  const r1 = jobs.abort('s1', { error: 'e1' });
  ok('首次 abort 置 failed', r1.phase === 'failed' && r1.error === 'e1');
  const r2 = jobs.abort('s1', { error: 'e2' });
  ok('二次 abort 不抛', !!r2);
  // 真正被改写的是 error 字段；endedAt 在同毫秒内可能相同，不能拿它当非幂等的证据。
  ok('二次 abort 改写 error（真实非幂等点）', r2.error === 'e2', r2.error);
  ok('二次 abort 后 phase 仍为 failed', r2.phase === 'failed');
  ok('taskIndex 已清', jobs.sessionOfTask('t1') === null);
}

console.log('\n[9] abort 后再 finish 会覆盖（已知行为，生产路径不可达）');
{
  const jobs = new JobRegistry({ broadcast() {} });
  jobs.start({ sessionId: 's2', dir: TMP, taskCount: 1, taskIds: ['t2'], gui: true, driverId: 'x' });
  jobs.abort('s2', { error: 'boom' });
  const after = jobs.finish('s2', { ok: true });
  // 记录为已知行为：finish 会把 abort 的 failed 覆盖成 done 并清空 error。
  ok('finish 会覆盖 abort 的 phase（已知）', after.phase === 'done', after.phase);
  ok('finish 会清空 error（已知）', after.error === null);
  // 生产不可达的依据见组[1]：同步段抛错时 controller.run 从未被调用，
  // .then/.catch 里的 finish 不会执行，故二者不会撞车。
}

console.log('\n[10] release 的 onChange 抛错时 abort 仍须执行（复审 M1 回归守卫）');
{
  const dir = mkdtempSync(join(TMP, 'm1-'));
  let n = 0;
  const hub = {
    broadcast() { n++; if (n === 2) throw new Error('会话广播失败'); },
  };
  const jobs = new JobRegistry(hub);
  // onChange 在释放（busy=false）时抛错，模拟复审 M1 的失效模式
  const lock = new GuiLock(join(dir, '.gui-lock.json'), {
    onChange: (snap) => { if (!snap.busy) throw new Error('onChange-release-抛错'); },
  });
  lock.init();
  // 复审 Q4 附带发现：#notify 已在源头吞掉 onChange 抛错，原来靠 onChange 注入
  // 已无法让 release 真的抛错 —— 这条守卫成了空守卫。改为直接 stub release，
  // 恢复它本来的目的：release 抛错时 abort 仍须先执行、原始错误不被顶替。
  lock.release = () => { throw new Error('release-抛错'); };
  const driver = GUI;
  const controller = {
    drivers: [driver],
    previewRoute: () => ({ picked: { driver } }),
    run: () => Promise.resolve({ ok: true }),
  };
  let threw = null;
  const logs = [];
  try {
    dispatch({ controller, sessionsRoot: dir, lock, jobs, hub, log: (e) => logs.push(e) }, body('m1'));
  } catch (e) { threw = e; }
  ok('抛出的仍是原始错误，未被 onChange 顶替', threw?.message === '会话广播失败', threw?.message);
  const rec = jobs.list()[0];
  ok('abort 仍执行，记录已收尾', rec?.phase === 'failed', rec?.phase);
  ok('无僵尸 running 记录', jobs.list().every((r) => r.phase !== 'running'));
  // release 被 stub 成必抛，锁不会真的释放；这里要验的是「失败被隔离并留痕」，
  // 而不是「锁已释放」——后者在此注入下不可能成立。
  ok('release 抛错被隔离并记日志', logs.some((l) => l.action === 'dispatch-release-failed'),
    JSON.stringify(logs.map((l) => l.action)));
}

rmSync(TMP, { recursive: true, force: true });

console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：${failures.join(' / ')}`);
  console.log(`通过 ${pass} 项`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);