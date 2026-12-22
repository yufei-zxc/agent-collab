/**
 * P1 全链路验证 —— 不只测「能跑通」，也测「该失败时会失败」。
 *
 * 覆盖：
 *  1. 契约校验：不合格 driver 在控制器构造期就被拒绝
 *  2. 任务协议：缺 outputPath / 路径越界 被拦下
 *  3. 正常链路：讨论 → 派单 → 执行 → 验收通过 → 汇总 → 通知
 *  4. 验收拒绝：产物太短、无产物 → 判不通过（不是「driver 说完成就算完成」）
 *  5. 执行失败：driver 报错 → 任务 failed，链路不崩
 *  6. 权限闸门：不可逆任务默认挂起待批准
 *  7. 能力路由：无匹配成员 → 拒绝派单
 *  8. 账本完整：每一步都有记录，taskId 与产物路径一致
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { MemberBase, assertDriver } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { normalizeTask, TaskProtocolError } from '../src/protocol/task.mjs';
import { verify } from '../src/protocol/verifier.mjs';

const ROOT = mkdtempSync(join(tmpdir(), 'agent-collab-e2e-'));
let passed = 0;
const failures = [];

function section(name) {
  console.log(`\n── ${name} ──`);
}

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  ✗ ${name}\n    ${error.message}`);
  }
}

function newController(drivers, opts = {}) {
  const sessionsRoot = join(ROOT, `s-${Math.random().toString(36).slice(2, 7)}`);
  const notifier = new Notifier({
    channels: [{ type: 'json', path: join(sessionsRoot, 'outbox.jsonl') }],
    outboxPath: join(sessionsRoot, 'outbox.jsonl'),
  });
  return new CollabController({ drivers, sessionsRoot, notifier, ...opts });
}

// ---------------------------------------------------------------- 1. 契约

section('1. driver 契约校验');

await check('缺方法的 driver 被判不合格', () => {
  const bad = { id: 'bad', kind: 'x', health: async () => ({ ok: true }) };
  const r = assertDriver(bad);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('assign')));
});

await check('控制器拒绝不合格 driver（构造即失败）', () => {
  assert.throws(() => newController([{ id: 'bad', kind: 'x' }]), /契约不满足/);
});

await check('MockDriver 满足契约', () => {
  assert.equal(assertDriver(new MockDriver({ id: 'm' })).ok, true);
});

// ---------------------------------------------------------------- 2. 任务协议

section('2. 任务协议');

await check('缺 outputPath 被拒绝', () => {
  assert.throws(() => normalizeTask({ title: 't', brief: 'b' }), TaskProtocolError);
});

await check('路径越界被拒绝', () => {
  assert.throws(
    () => normalizeTask(
      { title: 't', brief: 'b', outputPath: resolve(ROOT, '..', 'evil.md') },
      { workspaceRoot: ROOT },
    ),
    /越界/,
  );
});

await check('相对路径被拒绝', () => {
  assert.throws(() => normalizeTask({ title: 't', brief: 'b', outputPath: 'rel/a.md' }), /绝对路径/);
});

// ---------------------------------------------------------------- 3. 正常链路

section('3. 正常全链路（含讨论）');

const okTasks = [
  {
    taskId: 't-points',
    title: '生成方案要点清单',
    brief: '整理核心结论为要点清单',
    requiredCapabilities: ['file-write'],
    permissionNeeded: 'write',
    acceptance: { minBytes: 150, mustContain: ['要点'] },
  },
  {
    taskId: 't-risks',
    title: '生成风险清单',
    brief: '列出主要风险点',
    requiredCapabilities: ['file-write'],
    permissionNeeded: 'write',
    acceptance: { minBytes: 150, mustContain: ['风险'] },
  },
];

let happy = null;
await check('讨论 + 派单 + 执行 + 验收 + 汇总 + 通知 全通', async () => {
  const controller = newController([
    new MockDriver({ id: 'm1', latencyMs: 50 }),
    new MockDriver({ id: 'm2', latencyMs: 50 }),
  ]);
  happy = await controller.run({
    objective: '验证协作链路',
    templateId: 'tech-selection',
    maxRounds: 1,
    tasks: okTasks,
    sessionLabel: 'happy',
  });
  assert.equal(happy.ok, true, `链路应成功：${JSON.stringify(happy.results?.map((r) => r.reason))}`);
  assert.equal(happy.results.filter((r) => r.accepted).length, 2);
  assert.ok(existsSync(happy.summaryPath), 'summary.md 应存在');
});

await check('两个任务分散到不同成员（负载均衡生效）', () => {
  const drivers = happy.results.map((r) => r.handle.driverId);
  assert.equal(new Set(drivers).size, 2, `应派给两个不同成员，实际 ${drivers.join(',')}`);
});

await check('taskId 与产物文件名一致', () => {
  for (const r of happy.results) {
    assert.ok(r.task.outputPath.endsWith(`${r.task.taskId}.md`),
      `${r.task.taskId} 的产物路径是 ${r.task.outputPath}`);
  }
});

await check('账本每步有记录且含 taskId', () => {
  const ledger = readFileSync(join(happy.session.dir, 'ledger.jsonl'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));
  const steps = ledger.map((e) => e.step);
  for (const expected of ['session.created', 'discussion.done', 'tasks.decomposed', 'task.assigned', 'task.verified', 'summary.written']) {
    assert.ok(steps.includes(expected), `账本缺 ${expected}，实际：${steps.join(',')}`);
  }
  const assigned = ledger.filter((e) => e.step === 'task.assigned');
  assert.ok(assigned.every((e) => e.taskId), '派单记录必须带 taskId');
});

await check('通知已落盘', () => {
  const outbox = join(happy.session.dir, '..', 'outbox.jsonl');
  assert.ok(existsSync(outbox), 'outbox.jsonl 应存在');
  const last = readFileSync(outbox, 'utf8').trim().split('\n').pop();
  const msg = JSON.parse(last);
  assert.ok(['done', 'partial', 'approval'].includes(msg.kind));
});

await check('讨论终稿落到 plan.md', () => {
  const plan = readFileSync(join(happy.session.dir, 'plan.md'), 'utf8');
  assert.ok(plan.length > 20, 'plan.md 不应为空');
});

// ---------------------------------------------------------------- 4. 验收拒绝

section('4. 验收器真的会拒绝');

await check('产物太短 → 验收不通过', async () => {
  const controller = newController([new MockDriver({ id: 'shorty', latencyMs: 10, faultMode: 'short-content' })]);
  const r = await controller.run({
    skipDiscussion: true,
    objective: 'x',
    tasks: [{
      taskId: 't-short', title: '短文任务', brief: 'b',
      requiredCapabilities: ['file-write'],
      acceptance: { minBytes: 500, mustContain: ['要点'] },
    }],
    sessionLabel: 'short',
  });
  assert.equal(r.results[0].accepted, false, '不应通过');
  assert.equal(r.ok, false);
  const failed = r.results[0].verification.checks.filter((c) => !c.ok).map((c) => c.name);
  assert.ok(failed.length >= 2, `应有多项不通过，实际 ${failed.join(',')}`);
});

await check('driver 说完成但没产物 → 验收不通过', async () => {
  const controller = newController([new MockDriver({ id: 'noart', latencyMs: 10, faultMode: 'no-artifact' })]);
  const r = await controller.run({
    skipDiscussion: true,
    objective: 'x',
    tasks: [{
      taskId: 't-noart', title: '无产物任务', brief: 'b',
      requiredCapabilities: ['file-write'],
      acceptance: { minBytes: 10 },
    }],
    sessionLabel: 'noart',
  });
  assert.equal(r.results[0].accepted, false);
  assert.match(r.results[0].reason, /产物不存在/);
});

await check('内容不含要求关键词 → 验收不通过', async () => {
  const dir = join(ROOT, 'kw');
  const task = normalizeTask({
    taskId: 't-kw', title: '关键词任务', brief: 'b',
    outputPath: join(dir, 'out.md'),
    acceptance: { minBytes: 5, mustContain: ['绝不该出现的词'] },
  });
  mkdirSync(dir, { recursive: true });
  writeFileSync(task.outputPath, '完全无关的内容', 'utf8');
  const result = verify(task);
  assert.equal(result.ok, false);
  assert.match(result.verdict, /绝不该出现的词/);
});

// ---------------------------------------------------------------- 5. 执行失败

section('5. 执行失败不拖垮链路');

await check('driver 报错 → 任务 failed，其他任务照常', async () => {
  const controller = newController([
    new MockDriver({ id: 'broken', latencyMs: 10, faultMode: 'fail' }),
    new MockDriver({ id: 'healthy', latencyMs: 10 }),
  ]);
  const r = await controller.run({
    skipDiscussion: true,
    objective: 'x',
    tasks: [
      { taskId: 't-a', title: 'A', brief: 'b', requiredCapabilities: ['file-write'], acceptance: { minBytes: 10 } },
      { taskId: 't-b', title: 'B', brief: 'b', requiredCapabilities: ['file-write'], acceptance: { minBytes: 10 } },
    ],
    sessionLabel: 'mixed',
  });
  assert.equal(r.results.length, 2);
  assert.ok(r.results.some((x) => x.status === 'failed'), '应有失败任务');
  assert.ok(r.results.some((x) => x.accepted), '应有成功任务');
  assert.equal(r.ok, false, '有失败时整体不算全成功');
});

// ---------------------------------------------------------------- 6. 权限闸门

section('6. 权限闸门');

await check('不可逆任务默认挂起待批准', async () => {
  const controller = newController([new MockDriver({ id: 'm', latencyMs: 10 })]);
  const r = await controller.run({
    skipDiscussion: true,
    objective: 'x',
    tasks: [{
      taskId: 't-del', title: '删除旧数据', brief: 'b',
      requiredCapabilities: ['file-write'],
      permissionNeeded: 'irreversible',
      acceptance: { minBytes: 10 },
    }],
    sessionLabel: 'approval',
  });
  assert.equal(r.results[0].status, 'pending');
  assert.equal(r.ok, false);
});

await check('显式批准后放行', async () => {
  const controller = newController([new MockDriver({ id: 'm', latencyMs: 10 })]);
  const r = await controller.run({
    skipDiscussion: true,
    approveIrreversible: true,
    objective: 'x',
    tasks: [{
      taskId: 't-del2', title: '删除旧数据', brief: 'b',
      requiredCapabilities: ['file-write'],
      permissionNeeded: 'irreversible',
      acceptance: { minBytes: 10 },
    }],
    sessionLabel: 'approved',
  });
  assert.notEqual(r.results[0].status, 'pending');
});

// ---------------------------------------------------------------- 7. 能力路由

section('7. 能力路由');

await check('无成员具备所需能力 → 拒绝派单', async () => {
  const controller = newController([new MockDriver({ id: 'm', capabilities: ['text'] })]);
  const r = await controller.run({
    skipDiscussion: true,
    objective: 'x',
    tasks: [{
      taskId: 't-gui', title: '操作 GUI', brief: 'b',
      requiredCapabilities: ['gui-control'],
      acceptance: { minBytes: 10 },
    }],
    sessionLabel: 'noroute',
  });
  assert.equal(r.results[0].status, 'rejected');
  assert.match(r.results[0].reason, /无成员/);
});

await check('探活失败的成员被跳过', async () => {
  const controller = newController([new MockDriver({ id: 'dead', latencyMs: 10, faultMode: 'fail' })]);
  await controller.probeDrivers();
  const r = await controller.run({
    skipDiscussion: true,
    objective: 'x',
    tasks: [{ taskId: 't-x', title: 'X', brief: 'b', requiredCapabilities: ['file-write'], acceptance: { minBytes: 10 } }],
    sessionLabel: 'deadroute',
  });
  assert.equal(r.results[0].status, 'rejected');
  assert.match(r.results[0].reason, /无成员/);
});

// ---------------------------------------------------------------- 8. 换 driver 不改控制器

section('8. 换真 driver 无需改编排层（接口隔离验证）');

await check('自定义 driver 只需实现四方法即可接入', async () => {
  class CsvDriver extends MemberBase {
    constructor() { super({ id: 'csv', kind: 'custom', capabilities: ['file-write'] }); }
    async health() { return { ok: true, detail: 'custom ok' }; }
    async assign(task) {
      const h = { handleId: 'csv-1', taskId: task.taskId, driverId: this.id, assignedAt: Date.now() };
      this._jobs.set(h.handleId, { task, done: false });
      return h;
    }
    async readResult(handle) {
      const job = this._jobs.get(handle.handleId);
      if (!job) return { status: 'failed', message: 'no job' };
      if (!job.done) {
        mkdirSync(join(job.task.outputPath, '..'), { recursive: true });
        writeFileSync(job.task.outputPath, '# 自定义产出\n要点：自定义 driver 也能通过验收', 'utf8');
        job.done = true;
      }
      return { status: 'done', artifactPath: job.task.outputPath };
    }
    async abort() { return { ok: true }; }
  }
  const controller = newController([new CsvDriver()]);
  const r = await controller.run({
    skipDiscussion: true,
    objective: 'x',
    tasks: [{
      taskId: 't-custom', title: '自定义任务', brief: 'b',
      requiredCapabilities: ['file-write'],
      acceptance: { minBytes: 10, mustContain: ['要点'] },
    }],
    sessionLabel: 'custom',
  });
  assert.equal(r.ok, true, `自定义 driver 应能通过：${r.results[0]?.reason}`);
});

// ---------------------------------------------------------------- 汇总

console.log(`\n${'='.repeat(50)}`);
if (failures.length === 0) {
  console.log(`全部通过：${passed} 项`);
} else {
  console.log(`通过 ${passed} 项，失败 ${failures.length} 项`);
  for (const f of failures) console.log(`  ✗ ${f.name}\n    ${f.error.stack?.split('\n')[1] ?? f.error.message}`);
}
console.log(`临时目录：${ROOT}`);
rmSync(ROOT, { recursive: true, force: true });
process.exitCode = failures.length ? 1 : 0;
