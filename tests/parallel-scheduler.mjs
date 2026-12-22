#!/usr/bin/env node
/**
 * 分池并行调度（M2）：池容量、同目录写任务串行、结果顺序、真实控制器并发。
 *
 * 只测会真出错的地方：
 *  - 两个 CLI 成员并行是否真的省时间（而不是「看起来并行」）；
 *  - GUI 池上限 1：三个 GUI 任务任何时刻只能有一个在跑；
 *  - 同一个改动目录的写任务必须串行，读任务可以并行；
 *  - 结果数组必须按任务原顺序返回，完成先后不能改顺序。
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { TaskScheduler, poolOfDriver } from '../src/controller/Scheduler.mjs';
import { normalizeTask } from '../src/protocol/task.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-parallel-'));

function task(id, extra = {}) {
  return normalizeTask({
    taskId: id, title: id, brief: id,
    outputPath: join(TMP, `${id}.md`),
    acceptance: { minBytes: 1 },
    ...extra,
  });
}

console.log('\n[1] 池归属');
{
  ok('mock → cli', poolOfDriver({ kind: 'mock' }) === 'cli');
  ok('workbuddy-cli → cli', poolOfDriver({ kind: 'workbuddy-cli' }) === 'cli');
  ok('workbuddy-ui → gui', poolOfDriver({ kind: 'workbuddy' }) === 'gui');
  ok('doubao → gui', poolOfDriver({ kind: 'doubao' }) === 'gui');
  ok('显式 pool 优先', poolOfDriver({ kind: 'mock', pool: 'gui' }) === 'gui');
}

/** 跑一批，记录最大并发与总耗时。 */
async function runBatch({ tasks, limits, poolMap, latencyMs = 300, workspaceOf }) {
  let running = 0;
  let maxConcurrent = 0;
  const t0 = Date.now();
  const scheduler = new TaskScheduler({
    tasks,
    limits,
    preview: (t) => poolMap[t.taskId] ?? null,
    execute: async (t, ctx) => {
      running += 1;
      maxConcurrent = Math.max(maxConcurrent, running);
      await sleep(latencyMs);
      running -= 1;
      return { task: t, status: 'done', accepted: true, driverId: ctx.driverId };
    },
    isWrite: (t) => t.permissionNeeded !== 'read',
    workspaceOf: workspaceOf ?? (() => null),
    onSkip: (t, reason) => ({ task: t, status: 'skipped', accepted: false, reason }),
  });
  const results = await scheduler.run();
  return { results, maxConcurrent, elapsed: Date.now() - t0 };
}

console.log('\n[2] CLI 并行 vs 串行');
{
  const tasks = [task('a'), task('b')];
  const poolMap = { a: { driverId: 'A', pool: 'cli' }, b: { driverId: 'B', pool: 'cli' } };
  const par = await runBatch({ tasks, limits: { parallel: true, cliMax: 2, guiMax: 1 }, poolMap, latencyMs: 350 });
  ok('两条 CLI 任务真的同时跑', par.maxConcurrent === 2, `实际 ${par.maxConcurrent}`);
  const seq = await runBatch({ tasks, limits: { parallel: false, cliMax: 2, guiMax: 1 }, poolMap, latencyMs: 350 });
  ok('并行总耗时明显短于串行两段', par.elapsed < seq.elapsed * 0.82 && par.elapsed < 680, `par=${par.elapsed}ms seq=${seq.elapsed}ms`);
  ok('parallel=false 时退化为串行', seq.maxConcurrent === 1, `实际 ${seq.maxConcurrent}`);
  ok('串行耗时至少两段', seq.elapsed >= 660, `实际 ${seq.elapsed}ms`);
}

console.log('\n[3] GUI 池上限 1');
{
  const tasks = [task('g1'), task('g2'), task('g3')];
  const poolMap = Object.fromEntries(tasks.map((t, i) => [t.taskId, { driverId: `G${i}`, pool: 'gui' }]));
  const out = await runBatch({ tasks, limits: { parallel: true, cliMax: 4, guiMax: 1 }, poolMap, latencyMs: 150 });
  ok('三个 GUI 任务任何时刻只跑一个', out.maxConcurrent === 1, `实际 ${out.maxConcurrent}`);
  ok('全部完成且顺序不变', out.results.map((r) => r.task.taskId).join(',') === 'g1,g2,g3');
}

console.log('\n[4] 同改动目录：写任务串行、读任务可并行');
{
  const ws = join(TMP, 'repo');
  const tasks = [task('w1', { workspace: ws }), task('w2', { workspace: ws })];
  const poolMap = { w1: { driverId: 'A', pool: 'cli' }, w2: { driverId: 'B', pool: 'cli' } };
  const out = await runBatch({ tasks, limits: { parallel: true, cliMax: 2, guiMax: 1 }, poolMap, workspaceOf: (t) => t.workspace ?? null, latencyMs: 150 });
  ok('同目录两个写任务串行', out.maxConcurrent === 1, `实际 ${out.maxConcurrent}`);

  const reads = [
    task('r1', { workspace: ws, permissionNeeded: 'read' }),
    task('r2', { workspace: ws, permissionNeeded: 'read' }),
  ];
  const poolMap2 = { r1: { driverId: 'A', pool: 'cli' }, r2: { driverId: 'B', pool: 'cli' } };
  const out2 = await runBatch({ tasks: reads, limits: { parallel: true, cliMax: 2, guiMax: 1 }, poolMap: poolMap2, workspaceOf: (t) => t.workspace ?? null, latencyMs: 150 });
  ok('同目录两个读任务可以并行', out2.maxConcurrent === 2, `实际 ${out2.maxConcurrent}`);
}

/** 真实控制器用的脚本成员：固定延迟后写产物，用于量并行效果。 */
class SlowDriver extends MemberBase {
  constructor(id, latencyMs, kind = 'mock') {
    super({ id, kind, capabilities: { 'file-write': 1 }, cost: id === 'A' ? 1 : 1.1 });
    this.latencyMs = latencyMs;
    this.running = 0;
    this.maxParallel = 0;
  }
  async health() { return { ok: true, detail: '就绪' }; }
  async assign(t) { return { taskId: t.taskId, outputPath: t.outputPath, startedAt: Date.now() }; }
  async readResult(h) {
    if (Date.now() - h.startedAt < this.latencyMs) return { status: 'running' };
    writeFileSync(h.outputPath, '# 产物\n内容\n', 'utf8');
    return { status: 'done', message: 'ok' };
  }
  async abort() {}
}

console.log('\n[5] 真实控制器：两单并发、无人被「并发已满」误伤');
{
  const root = join(TMP, 'sessions');
  const a = new SlowDriver('A', 400);
  const b = new SlowDriver('B', 400);
  const notifier = new Notifier({
    channels: [{ type: 'json', path: join(root, 'outbox.jsonl') }],
    outboxPath: join(root, 'outbox.jsonl'),
  });
  const controller = new CollabController({
    drivers: [a, b], sessionsRoot: root, notifier,
    scheduler: { parallel: true, cliMax: 2, guiMax: 1 },
  });
  const t0 = Date.now();
  const out = await controller.run({
    objective: '并行验证',
    skipDiscussion: true,
    pollIntervalMs: 30,
    excludeMocks: [],
    tasks: [
      { taskId: 't1', title: 'A 活', brief: 'x', acceptance: { minBytes: 1 } },
      { taskId: 't2', title: 'B 活', brief: 'x', acceptance: { minBytes: 1 } },
    ],
  });
  const elapsed = Date.now() - t0;
  ok('两条都通过', out.results.every((r) => r.accepted), JSON.stringify(out.results.map((r) => r.status)));
  ok('两条任务落在不同成员上', new Set(out.results.map((r) => r.driverId)).size === 2, JSON.stringify(out.results.map((r) => r.driverId)));
  ok('总耗时接近单段而不是两段', elapsed < 760, `实际 ${elapsed}ms`);
  ok('结果顺序与任务顺序一致', out.results.map((r) => r.task.taskId).join(',') === 't1,t2');
  ok('没有「无成员可接单」', !out.results.some((r) => String(r.reason).includes('无成员可接单')));
}

console.log(`\n==================================================`);
if (fail) {
  console.log(`有失败：${fail} 项`);
  console.log(failures.map((f) => `  - ${f}`).join('\n'));
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
