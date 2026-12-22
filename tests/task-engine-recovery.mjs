#!/usr/bin/env node
/**
 * V3.0 阶段 2（P2-05）：重启后 queued 队列自动调度（隔离临时目录）。
 * 覆盖：queue 丢失修复、FIFO + concurrency=1、running 恢复策略不变、重复恢复不重复派单。
 * 跑法：node tests/task-engine-recovery.mjs
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine } from '../src/formation/task-engine.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const mkTask = (id, status, extra = {}) => ({
  taskId: id, version: 1, idempotencyKey: `key-${id}`, requesterId: 'recovery-test', targetMemberId: 'm1',
  title: id, prompt: `prompt-${id}`, status, attempts: 0, maxAttempts: 3, timeoutMs: 2000,
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), startedAt: null, finishedAt: null,
  error: null, result: null, history: [{ at: new Date().toISOString(), from: null, to: status, version: 1 }],
  ...extra,
});

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-recovery-'));
try {
  console.log('\n[1] 重启后 queued 无需新请求自动调度，且修复缺失 queue');
  {
    const p = join(TMP, 'r1', 'tasks.json');
    mkdirSync(join(TMP, 'r1'), { recursive: true });
    const now = new Date().toISOString();
    const running = mkTask('ft-running', 'running', { version: 2, attempts: 1, startedAt: now, history: [{ at: now, from: null, to: 'queued', version: 1 }, { at: now, from: 'queued', to: 'running', version: 2 }] });
    const q1 = mkTask('ft-q1', 'queued');
    const q2 = mkTask('ft-q2', 'queued');
    // 故意让 queue 丢失且掺入不存在/非 queued 的脏 ID
    writeFileSync(p, JSON.stringify({ version: 1, queue: ['ft-ghost', 'ft-running'], tasks: [running, q1, q2] }, null, 2));

    const calls = [];
    const engine = new TaskEngine({
      path: p, pollIntervalMs: 10, concurrency: 1,
      dispatcher: async (task) => { calls.push(task.taskId); await sleep(20); return `done:${task.taskId}`; },
    });
    ok('load 后 queue 修复为 [ft-q1, ft-q2]（保持 tasks 顺序，排除 running/ghost）', engine.queue.join(',') === 'ft-q1,ft-q2', engine.queue.join(','));
    const [a, b] = await Promise.all([engine.waitFor('ft-q1', { timeoutMs: 2000 }), engine.waitFor('ft-q2', { timeoutMs: 2000 })]);
    ok('两个历史 queued 任务在无新 ask 下自动 success', a.status === 'succeeded' && b.status === 'succeeded', `${a.status}/${b.status}`);
    ok('执行顺序 FIFO 且只派发历史 queued 两次', calls.join(',') === 'ft-q1,ft-q2', calls.join(','));
    ok('running 任务仍按 ENGINE_RESTARTED 标 failed，不自动重跑', engine.get('ft-running').status === 'failed' && engine.get('ft-running').error?.code === 'ENGINE_RESTARTED' && !calls.includes('ft-running'));
    ok('重启后 queued 任务 history 追加 running/succeeded 且版本递增', a.history.map((h) => h.to).join('>') === 'queued>running>succeeded' && a.version === 3, a.history.map((h) => h.to).join('>'));
    engine.close();

    console.log('\n[2] 重复恢复不重复派发已终态任务');
    const calls2 = [];
    const engine2 = new TaskEngine({
      path: p, pollIntervalMs: 10, concurrency: 1,
      dispatcher: async () => { calls2.push('unexpected'); return 'should not run'; },
    });
    await sleep(80);
    ok('再次构造引擎：queue 为空，不重复派发', engine2.queue.length === 0 && calls2.length === 0, JSON.stringify({ queue: engine2.queue, calls2 }));
    ok('历史 queued 仍保持 succeeded', engine2.get('ft-q1').status === 'succeeded' && engine2.get('ft-q2').status === 'succeeded');
    engine2.close();
  }

  console.log('\n[3] 持久化 queue 正常时按原 FIFO 顺序恢复，concurrency=1 不并发');
  {
    const p = join(TMP, 'r2', 'tasks.json');
    mkdirSync(join(TMP, 'r2'), { recursive: true });
    const q1 = mkTask('ft-a', 'queued');
    const q2 = mkTask('ft-b', 'queued');
    writeFileSync(p, JSON.stringify({ version: 1, queue: ['ft-a', 'ft-b'], tasks: [q1, q2] }, null, 2));
    let active = 0; let maxActive = 0; const order = [];
    const engine = new TaskEngine({
      path: p, pollIntervalMs: 10, concurrency: 1,
      dispatcher: async (task) => {
        active += 1; maxActive = Math.max(maxActive, active); order.push(task.taskId);
        await sleep(30); active -= 1; return `ok:${task.taskId}`;
      },
    });
    await Promise.all([engine.waitFor('ft-a', { timeoutMs: 2000 }), engine.waitFor('ft-b', { timeoutMs: 2000 })]);
    ok('恢复后按 [ft-a, ft-b] 顺序执行', order.join(',') === 'ft-a,ft-b', order.join(','));
    ok('concurrency=1 时最大并发始终为 1', maxActive === 1, `maxActive=${maxActive}`);
    engine.close();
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
console.log(`task-engine-recovery 全部通过：${pass} 项`);