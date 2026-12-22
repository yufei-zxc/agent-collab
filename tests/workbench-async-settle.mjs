#!/usr/bin/env node
/**
 * dispatch 异步收尾验收（settle / then(onOk,onErr) / #notify 下沉）。
 *
 * 只测会真出错的地方：
 *  - 收尾任一步抛错都不得漏锁，更不得冒泡成未处理拒绝（Node 默认终止进程 = 面板崩）；
 *  - .then 回调抛错不得被 onErr 接住，否则成功单被二次 finish 污染成 failed；
 *  - acquire 的 onChange 抛错不得让锁泄漏（它在 dispatch 的 try 之外）；
 *  - finish 抛错时 taskIndex 必须保留，否则 forwardEvent 丢事件；
 *  - mock 单不得误放他人锁。
 * 末尾用子进程复验「不装监听器时进程是否真的存活」——装监听器会掩盖真崩。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { dispatch, GuiLock, JobRegistry } from '../src/panel/workbench.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-settle-'));
const HERE = dirname(fileURLToPath(import.meta.url));

const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(e?.message ?? String(e)));

const GUI = { id: 'workbuddy-ui', kind: 'workbuddy' };
const MOCK = { id: 'mock-writer', kind: 'mock' };

/**
 * failFinish: finish 的 job.phase 广播抛错（用 endedAt 非空区分 finish 与 start）
 * onChangeAt: 'acquire' | 'release' | null
 * runOk: controller.run 成功与否
 * logThrows: 异步段日志抛错
 * finishThrows / releaseThrows: 强制收尾两步各自抛错
 */
function harness({
  failFinish = false, onChangeAt = null, runOk = true, gui = true,
  logThrows = false, finishThrows = false, releaseThrows = false,
  pendingApprovals = 2,
} = {}) {
  const dir = mkdtempSync(join(TMP, 'c-'));
  const logs = [];
  const hub = {
    broadcast(evt, payload) {
      if (failFinish && evt === 'job.phase' && payload?.endedAt) throw new Error('收尾广播失败');
    },
  };
  let jobs = new JobRegistry(hub);
  if (finishThrows) {
    const real = jobs;
    jobs = {
      start: (...a) => real.start(...a),
      abort: (...a) => real.abort(...a),
      finish: () => { throw new Error('finish 强制抛错'); },
      list: () => real.list(),
      sessionOfTask: (t) => real.sessionOfTask(t),
    };
  }
  let releaseCalls = 0;
  const lock = new GuiLock(join(dir, '.gui-lock.json'), {
    log: (e) => logs.push(e),
    onChange: (snap) => {
      if (onChangeAt === 'acquire' && snap.busy) throw new Error('onChange-acquire-抛错');
      if (onChangeAt === 'release' && !snap.busy) throw new Error('onChange-release-抛错');
    },
  });
  lock.init();
  if (releaseThrows) {
    lock.release = () => { releaseCalls++; throw new Error('release 强制抛错'); };
  }
  const driver = gui ? GUI : MOCK;
  const controller = {
    drivers: [driver],
    previewRoute: () => ({ picked: { driver } }),
    run: () => (runOk
      ? Promise.resolve({ ok: true, pendingApprovals: Array.from({ length: pendingApprovals }, (_, i) => ({ id: `p${i}` })) })
      : Promise.reject(new Error('run 本身失败'))),
  };
  // 只让「异步收尾段」的日志抛错；同步段那条 action='dispatch' 必须放行，
  // 否则 dispatch 在同步 try 内就失败，测不到异步路径。
  const log = (e) => { logs.push(e); if (logThrows && e.action !== 'dispatch') throw new Error('日志写入失败'); };
  const run = () => dispatch({ controller, sessionsRoot: dir, lock, jobs, hub, log }, {
    objective: '异步收尾验收',
    sessionLabel: 'settle',
    tasks: [{ taskId: 's1', title: 'x', brief: 'x', outputPath: 'o.md', requiredCapabilities: ['local-exec'] }],
  });
  return { lock, jobs, logs, run, releaseCalls: () => releaseCalls };
}

const base = unhandled.length;
const newRejections = () => unhandled.length - base;

console.log('\n[1] .then 内 finish 广播抛错（run 成功）');
{
  const h = harness({ failFinish: true });
  const r = h.run();
  ok('dispatch 同步返回 200', r.status === 200);
  await sleep(250);
  ok('锁已释放', h.lock.snapshot().busy === false);
  ok('无未处理拒绝', newRejections() === 0, unhandled.join('/'));
  const rec = h.jobs.list()[0];
  ok('记录 phase=done（成功单未被污染）', rec?.phase === 'done', rec?.phase);
  ok('pendingApprovals 保留真实值', rec?.pendingApprovals === 2, String(rec?.pendingApprovals));
}

console.log('\n[2] .catch 内 finish 广播抛错（run 失败）');
{
  const before = unhandled.length;
  const h = harness({ failFinish: true, runOk: false });
  h.run();
  await sleep(250);
  ok('锁已释放', h.lock.snapshot().busy === false);
  ok('无未处理拒绝', unhandled.length === before);
  const rec = h.jobs.list()[0];
  ok('phase=failed', rec?.phase === 'failed', rec?.phase);
  ok('error 为 run 原始 message', rec?.error === 'run 本身失败', rec?.error);
}

console.log('\n[3] release 的 onChange 抛错，成功单不得被污染');
{
  const before = unhandled.length;
  const h = harness({ onChangeAt: 'release' });
  h.run();
  await sleep(250);
  const rec = h.jobs.list()[0];
  ok('phase 仍为 done', rec?.phase === 'done', rec?.phase);
  ok('error 仍为 null', rec?.error === null, String(rec?.error));
  ok('pendingApprovals 未被清零', rec?.pendingApprovals === 2, String(rec?.pendingApprovals));
  ok('无未处理拒绝', unhandled.length === before);
  ok('锁已释放', h.lock.snapshot().busy === false);
}

console.log('\n[4] acquire 的 onChange 抛错（在 dispatch 的 try 之外）');
{
  const before = unhandled.length;
  const h = harness({ onChangeAt: 'acquire' });
  let threw = null;
  try { h.run(); } catch (e) { threw = e; }
  ok('dispatch 不抛异常', threw === null, threw?.message);
  ok('锁为合法持有（单在跑）', h.lock.snapshot().busy === true);
  ok('任务记录已建立', h.jobs.list().length === 1);
  await sleep(250);
  ok('跑完锁释放，未被永久 409', h.lock.snapshot().busy === false);
  ok('无未处理拒绝', unhandled.length === before);
  ok('记了 gui-lock-notify-failed 日志', h.logs.some((l) => l.action === 'gui-lock-notify-failed'));
}

console.log('\n[5] 异步段 log 抛错');
{
  const before = unhandled.length;
  const h = harness({ runOk: false, logThrows: true });
  h.run();
  await sleep(250);
  ok('无未处理拒绝', unhandled.length === before, unhandled.join('/'));
  ok('锁已释放', h.lock.snapshot().busy === false);
}

console.log('\n[6] mock 单 finish 抛错，不得误放他人锁');
{
  const before = unhandled.length;
  const h = harness({ failFinish: true, gui: false });
  h.lock.acquire({ driverId: 'someone-else', sessionId: 'other-session' });
  h.run();
  await sleep(250);
  const snap = h.lock.snapshot();
  ok('他人锁仍在', snap.busy === true && snap.sessionId === 'other-session', JSON.stringify(snap));
  ok('无未处理拒绝', unhandled.length === before);
}

console.log('\n[7] finish 与 release 同时抛错');
{
  const before = unhandled.length;
  const h = harness({ finishThrows: true, releaseThrows: true });
  h.run();
  await sleep(250);
  ok('release 仍被调用（未被 finish 阻断）', h.releaseCalls() >= 1);
  ok('无未处理拒绝', unhandled.length === before, unhandled.join('/'));
  ok('记了 dispatch-finish-failed', h.logs.some((l) => l.action === 'dispatch-finish-failed'));
  ok('记了 dispatch-release-failed', h.logs.some((l) => l.action === 'dispatch-release-failed'));
}

console.log('\n[8] 收尾抛错不得触发 onErr（双参 then 回归守卫）');
{
  const h = harness({ failFinish: true });
  h.run();
  await sleep(250);
  ok('成功单不出现 dispatch-run-failed 日志', !h.logs.some((l) => l.action === 'dispatch-run-failed'));
  ok('phase 未被改写成 failed', h.jobs.list()[0]?.phase === 'done');
}

console.log('\n[9] finish 抛错时 taskIndex 必须保留（防丢事件）');
{
  const h = harness({ failFinish: true });
  h.run();
  await sleep(250);
  ok('sessionOfTask 仍指向本会话', h.jobs.sessionOfTask('s1') !== null);
}

console.log('\n[10] 子进程复验：不装监听器时进程必须存活');
{
  const workbenchUrl = pathToFileURL(join(HERE, '..', 'src', 'panel', 'workbench.mjs')).href;
  const childScript = join(TMP, 'child-async-leak.mjs');
  writeFileSync(childScript, `
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatch, GuiLock, JobRegistry } from ${JSON.stringify(workbenchUrl)};

const tmp = mkdtempSync(join(tmpdir(), 'async-leak-'));
try {
  const lock = new GuiLock(join(tmp, '.gui-lock.json'));
  lock.init();
  let failFinishBroadcast = false;
  const hub = {
    broadcast(evt) {
      if (failFinishBroadcast && evt === 'job.phase') throw new Error('收尾广播失败');
    },
  };
  const jobs = new JobRegistry(hub);
  const driver = { id: 'workbuddy-ui', kind: 'workbuddy' };
  const controller = {
    drivers: [driver],
    previewRoute: () => ({ picked: { driver } }),
    run: () => Promise.resolve({ ok: true }),
  };
  dispatch({ controller, sessionsRoot: tmp, lock, jobs, hub, log: () => {} }, {
    objective: '异步漏锁子进程复验',
    sessionLabel: 'asyncleak',
    tasks: [{ taskId: 'b1', title: 'x', brief: 'x', outputPath: 'o.md', requiredCapabilities: ['local-exec'] }],
  });
  failFinishBroadcast = true;
  await new Promise((r) => setTimeout(r, 300));
  if (lock.snapshot().busy) process.exit(1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
`, 'utf8');
  const r = spawnSync(process.execPath, [childScript], {
    encoding: 'utf8',
    timeout: 30000,
  });
  ok('子进程退出码 0（未因未处理拒绝而崩）', r.status === 0, `status=${r.status} ${(r.stderr || '').slice(0, 160)}`);
}

rmSync(TMP, { recursive: true, force: true });

console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：${failures.join(' / ')}`);
  console.log(`通过 ${pass} 项`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);