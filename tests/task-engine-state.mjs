#!/usr/bin/env node
/**
 * V3.0 阶段 2 基线：TaskEngine 现有状态机与不变量（P2-01）。
 * 只观察现有公开 API 行为，不直接修改源码内部状态。
 * 跑法：node tests/task-engine-state.mjs
 */
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine, EngineError, ENGINE_STATUS, TERMINAL_STATUSES } from '../src/formation/task-engine.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const expectError = async (name, fn, check) => {
  try {
    await fn();
    ok(name, false, '未抛出错误');
  } catch (e) {
    const detail = `${e?.name}/${e?.code}/${e?.message}`;
    ok(name, typeof check === 'function' ? check(e) : true, detail);
  }
};

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-state-baseline-'));
let seq = 0;
const dir = () => join(TMP, `e${++seq}`);

try {
  console.log('\n[1] 状态量与终态集合基线');
  {
    ok('ENGINE_STATUS 七状态与源码一致', JSON.stringify(Object.values(ENGINE_STATUS).sort()) === JSON.stringify(['cancelled', 'failed', 'queued', 'running', 'succeeded', 'timeout', 'waiting_approval'].sort()));
    ok('TERMINAL_STATUSES 为 succeeded/failed/timeout/cancelled', [...TERMINAL_STATUSES].sort().join(',') === 'cancelled,failed,succeeded,timeout');
  }

  console.log('\n[2] 正常路径：queued → running → succeeded 与历史/版本');
  {
    let release;
    const engine = new TaskEngine({
      path: join(dir(), 'tasks.json'), pollIntervalMs: 10, defaultTimeoutMs: 2000,
      dispatcher: async () => { await new Promise((r) => { release = r; }); return { output: 'ok result', summary: '摘要', artifacts: [] }; },
    });
    const r = engine.ask({ idempotencyKey: 'base-ok', targetMemberId: 'm1', prompt: 'ok', requesterId: 'tester' });
    const running = engine.get(r.task.taskId);
    ok('ask 后任务进入 running 且版本为 2', running.status === 'running' && running.version === 2, `${running.status}/v${running.version}`);
    await sleep(0);
    release();
    const done = await engine.waitFor(r.task.taskId, { timeoutMs: 1000 });
    ok('执行完成 → succeeded', done.status === 'succeeded' && done.finishedAt && done.version === 3, `${done.status}/v${done.version}`);
    ok('成功结果含 resultPath/summary/artifacts', Boolean(done.result?.resultPath) && existsSync(done.result.resultPath) && readFileSync(done.result.resultPath, 'utf8').length > 0 && typeof done.result.summary === 'string' && Array.isArray(done.result.artifacts));
    ok('history 版本递增且首尾为 null→queued→running→succeeded', done.history.map((h) => `${h.from}>${h.to}@${h.version}`).join('|') === 'null>queued@1|queued>running@2|running>succeeded@3', JSON.stringify(done.history));
    const before = engine.get(r.task.taskId);
    const res1 = engine.getResult(r.task.taskId);
    const res2 = engine.getResult(r.task.taskId);
    const after = engine.get(r.task.taskId);
    ok('重复读取 result 不改写 updatedAt/attempts/version', after.updatedAt === before.updatedAt && after.attempts === before.attempts && after.version === before.version);
    ok('重复读取 getResult 内容一致且无 ok 字段（边界由外层包装补）', JSON.stringify(res1) === JSON.stringify(res2) && res1.ok === undefined);
    await expectError('取消已成功任务 → ALREADY_TERMINAL 409', () => engine.cancel(r.task.taskId), (e) => e instanceof EngineError && e.code === 'ALREADY_TERMINAL' && e.status === 409);
    await expectError('重试已成功任务 → NOT_RETRYABLE 409', () => engine.retry(r.task.taskId), (e) => e.code === 'NOT_RETRYABLE' && e.status === 409);
    await expectError('取消不存在任务 → TASK_NOT_FOUND 404', () => engine.cancel('ghost'), (e) => e.code === 'TASK_NOT_FOUND' && e.status === 404);
    engine.close();
  }

  console.log('\n[3] 审批路径：waiting_approval → queued/running 或 cancelled');
  {
    let release;
    const engine = new TaskEngine({
      path: join(dir(), 'tasks.json'), pollIntervalMs: 10, approvalTimeoutMs: 5000,
      dispatcher: async () => { await new Promise((r) => { release = r; }); return 'approved ok'; },
    });
    const r = engine.ask({ idempotencyKey: 'appr-1', targetMemberId: 'm1', prompt: 'need approval', requesterId: 'tester', requiresApproval: true });
    ok('requiresApproval → waiting_approval 且带 nonce/binding', engine.get(r.task.taskId).status === 'waiting_approval' && Boolean(engine.get(r.task.taskId).approval?.nonce) && Boolean(engine.get(r.task.taskId).approval?.binding));
    await expectError('发起者不能审批自己 → SELF_APPROVAL_FORBIDDEN 409', () => engine.approve(r.task.taskId, { decision: 'approve', by: 'tester' }), (e) => e.code === 'SELF_APPROVAL_FORBIDDEN' && e.status === 409);
    await expectError('错误的 expectedVersion → VERSION_CONFLICT 409', () => engine.approve(r.task.taskId, { decision: 'approve', by: 'operator', expectedVersion: 99 }), (e) => e.code === 'VERSION_CONFLICT' && e.status === 409);
    const approved = engine.approve(r.task.taskId, { decision: 'approve', by: 'operator', expectedVersion: 1 });
    ok('approve → 返回 approved=true，waiting_approval→queued→running 且版本递增', approved.approved === true && approved.task.version >= 3 && approved.task.history.some((h) => h.from === 'waiting_approval' && h.to === 'queued' && h.version === 2) && approved.task.approval.status === 'approved', `${approved.task.status}/v${approved.task.version}`);
    await sleep(0);
    release();
    const done = await engine.waitFor(r.task.taskId, { timeoutMs: 1000 });
    ok('批准后执行成功 → succeeded', done.status === 'succeeded' && done.attempts === 1);

    const r2 = engine.ask({ idempotencyKey: 'appr-2', targetMemberId: 'm1', prompt: 'reject me', requesterId: 'tester', requiresApproval: true });
    const rejected = engine.approve(r2.task.taskId, { decision: 'reject', by: 'operator', note: '不要做' });
    ok('reject → cancelled，错误码 APPROVAL_REJECTED', rejected.approved === false && rejected.task.status === 'cancelled' && rejected.task.error?.code === 'APPROVAL_REJECTED', JSON.stringify(rejected.task.error));

    const r3 = engine.ask({ idempotencyKey: 'appr-3', targetMemberId: 'm1', prompt: 'expire', requesterId: 'tester', requiresApproval: true, approvalTimeoutMs: 30 });
    const expired = engine.expireApprovals(Date.now() + 60);
    ok('审批超时 → cancelled，错误码 APPROVAL_TIMEOUT', expired.includes(r3.task.taskId) && engine.get(r3.task.taskId).status === 'cancelled' && engine.get(r3.task.taskId).error?.code === 'APPROVAL_TIMEOUT');
    engine.close();
  }

  console.log('\n[4] 排队/重试/超时/取消与错误码基线');
  {
    let mode = 'fail';
    const engine = new TaskEngine({
      path: join(dir(), 'tasks.json'), pollIntervalMs: 10, defaultTimeoutMs: 5000,
      dispatcher: async (task) => {
        if (task.prompt === 'block') { await new Promise((r, j) => { task.__block = r; }); return 'block ok'; }
        if (task.prompt === 'fail') { if (mode === 'fail') throw new EngineError('模拟失败', { code: 'MOCK_FAIL' }); return 'retry ok'; }
        if (task.prompt === 'timeout') { await new Promise((r) => setTimeout(r, 200).unref?.()); return 'late ok'; }
        return 'ok';
      },
    });
    const f = engine.ask({ idempotencyKey: 'f1', targetMemberId: 'm1', prompt: 'fail', requesterId: 't', maxAttempts: 2 });
    const tf = await engine.waitFor(f.task.taskId, { timeoutMs: 1000 });
    ok('dispatcher 抛错 → failed 且保留错误码', tf.status === 'failed' && tf.error?.code === 'MOCK_FAIL' && tf.version === 3);
    await expectError('已派发失败任务重试无确认 → RETRY_SIDE_EFFECT_RISK 409', () => engine.retry(f.task.taskId), (e) => e.code === 'RETRY_SIDE_EFFECT_RISK' && e.status === 409);
    mode = 'ok';
    engine.retry(f.task.taskId, { by: 't', allowSideEffects: true });
    const tr = await engine.waitFor(f.task.taskId, { timeoutMs: 1000 });
    ok('retry 后 succeeded，attempts=2，版本单调递增', tr.status === 'succeeded' && tr.attempts === 2 && tr.version > tf.version, `${tr.status} a${tr.attempts} v${tr.version}`);
    ok('retry 重新入队会清空 error/finishedAt，成功终态 error 为 null', tr.error === null && Boolean(tr.finishedAt) && tr.history.some((h) => h.from === 'failed' && h.to === 'queued' && h.version === tf.version + 1), JSON.stringify({ error: tr.error, history: tr.history.map((h) => `${h.from}>${h.to}@${h.version}`) }));

    const tm = engine.ask({ idempotencyKey: 't1', targetMemberId: 'm2', prompt: 'timeout', timeoutMs: 30, maxAttempts: 1 });
    const tt = await engine.waitFor(tm.task.taskId, { timeoutMs: 1000 });
    ok('超时 → timeout 且 error.code=TIMEOUT', tt.status === 'timeout' && tt.error?.code === 'TIMEOUT');
    await expectError('达到 maxAttempts 后重试 → MAX_ATTEMPTS 409', () => engine.retry(tm.task.taskId, { allowSideEffects: true }), (e) => e.code === 'MAX_ATTEMPTS' && e.status === 409);
    // 迟到回调保护：dispatcher 在超时后仍 resolve，不得覆盖 timeout 终态/结果/updatedAt
    await sleep(260);
    const late = engine.get(tm.task.taskId);
    ok('超时后 dispatcher 迟到 resolve 不覆盖终态', late.status === 'timeout' && late.result === null && late.updatedAt === tt.updatedAt && late.version === tt.version, JSON.stringify({ status: late.status, result: late.result, version: late.version }));

    // 串行占位 + 取消排队任务
    let releaseBlock;
    const engine2 = new TaskEngine({
      path: join(dir(), 'tasks.json'), pollIntervalMs: 10, concurrency: 1,
      dispatcher: async (task) => { await new Promise((r) => { if (task.prompt === 'hold') releaseBlock = r; else r(); }); return 'done'; },
    });
    const hold = engine2.ask({ idempotencyKey: 'hold', targetMemberId: 'm1', prompt: 'hold' });
    const q = engine2.ask({ idempotencyKey: 'q1', targetMemberId: 'm1', prompt: 'queued' });
    ok('同成员前一任务运行中时后一任务保持 queued', engine2.get(hold.task.taskId).status === 'running' && engine2.get(q.task.taskId).status === 'queued');
    await sleep(0);
    const cq = engine2.cancel(q.task.taskId, { by: 't' });
    ok('取消排队任务 → cancelled，changed=true，且必有原因 CANCELLED', cq.changed === true && cq.task.status === 'cancelled' && cq.task.error?.code === 'CANCELLED', JSON.stringify(cq.task.error));
    ok('取消排队任务后从 queue 移除', engine2.queue.includes(q.task.taskId) === false);
    releaseBlock();
    await engine2.waitFor(hold.task.taskId, { timeoutMs: 1000 });
    engine2.close();
    engine.close();
  }

  console.log('\n[5] 重启恢复基线：running → failed(ENGINE_RESTARTED)');
  {
    const p = join(dir(), 'tasks.json');
    const now = new Date().toISOString();
    const fs = await import('node:fs');
    fs.mkdirSync(join(p, '..'), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ version: 1, queue: [], tasks: [
      { taskId: 'ft-run', version: 2, idempotencyKey: 'r', requesterId: 'x', targetMemberId: 'm1', title: 'running', prompt: 'p', status: 'running', attempts: 1, maxAttempts: 3, timeoutMs: 1000, createdAt: now, updatedAt: now, startedAt: now, finishedAt: null, error: null, result: null, history: [{ at: now, from: null, to: 'queued', version: 1 }, { at: now, from: 'queued', to: 'running', version: 2 }] },
      { taskId: 'ft-q', version: 1, idempotencyKey: 'q', requesterId: 'x', targetMemberId: 'm1', title: 'q', prompt: 'p', status: 'queued', attempts: 0, maxAttempts: 3, timeoutMs: 1000, createdAt: now, updatedAt: now, startedAt: null, finishedAt: null, error: null, result: null, history: [{ at: now, from: null, to: 'queued', version: 1 }] },
    ] }, null, 2));
    const e = new TaskEngine({ path: p, dispatcher: null });
    const run = e.get('ft-run');
    ok('重启后 running 标 failed(ENGINE_RESTARTED)，版本 3，finishedAt 有值', run.status === 'failed' && run.error?.code === 'ENGINE_RESTARTED' && run.version === 3 && Boolean(run.finishedAt), `${run.status}/v${run.version}`);
    ok('恢复追加 history：running→failed@3', run.history.at(-1)?.from === 'running' && run.history.at(-1)?.to === 'failed' && run.history.at(-1)?.version === 3);
    ok('queued 任务重启后保持 queued', e.get('ft-q').status === 'queued');
    e.close();
  }

  console.log('\n[7] 规范状态迁移表（P2-02）');
  {
    const { TASK_TRANSITIONS } = await import('../src/formation/task-engine.mjs');
    const expected = {
      queued: ['running', 'cancelled'],
      waiting_approval: ['queued', 'cancelled'],
      running: ['succeeded', 'failed', 'timeout', 'cancelled'],
      succeeded: [],
      failed: ['queued'],
      timeout: ['queued'],
      cancelled: [],
    };
    ok('TASK_TRANSITIONS 与规范表逐项一致', JSON.stringify(TASK_TRANSITIONS) === JSON.stringify(expected), JSON.stringify(TASK_TRANSITIONS));
    ok('TRANSITIONS 键覆盖全部 7 个状态', Object.keys(TASK_TRANSITIONS).length === 7 && Object.values(ENGINE_STATUS).every((s) => Array.isArray(TASK_TRANSITIONS[s])));
  }

  console.log('\n[6] 状态写入审计基线（源码文本检查，只读）');
  {
    const srcPath = new URL('../src/formation/task-engine.mjs', import.meta.url);
    const src = readFileSync(srcPath, 'utf8');
    const statusAssigns = [...src.matchAll(/(?<![=!<>])\b(?:task|t|kid|current|next)\.status\s*=(?!=)/g)].map((m) => m[0]);
    ok('除唯一 #transition 外无其他 .status 赋值点（V3.0 固定为 1 处）', statusAssigns.length === 1, JSON.stringify(statusAssigns));
  }
} finally {
  for (let i = 0; i < 20; i += 1) {
    try { rmSync(TMP, { recursive: true, force: true }); break; } catch { await sleep(100); }
  }
}

console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n   - ')}`);
  process.exit(1);
}
console.log(`task-engine-state 全部通过：${pass} 项`);