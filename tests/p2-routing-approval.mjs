/**
 * P2 验证 —— 能力带权重的三因子路由 + 可操作的人工批准闸门。
 *
 * 覆盖：
 *  1. 能力归一化：三种写法等价，老配置不用改
 *  2. 硬约束：缺能力 / 等级不足 / 探活失败 / 并发满 —— 分数再高也不派
 *  3. 三因子：能力优先、成本次之、探活影响可用性、权重可调
 *  4. 公平性：连续派单会摊到不同成员
 *  5. 批准记录：指纹、幂等、重复决定被拒、任务被换后批准失效
 *  6. 续跑：批准 → 执行并验收；拒绝 → 不执行且无产物；未决定 → 仍挂起
 *  7. 可复盘：账本记录全部候选分数与淘汰原因
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { ApprovalStore, ApprovalError, taskFingerprint } from '../src/controller/approvals.mjs';
import { normalizeCapabilities, normalizeRequirements, normalizeWeights, rankCandidates } from '../src/controller/router.mjs';

const ROOT = mkdtempSync(join(tmpdir(), 'agent-collab-p2-'));
let passed = 0;
const failures = [];

function section(name) { console.log(`\n── ${name} ──`); }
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

const T = (caps, extra = {}) => ({
  taskId: 't', title: '任务', brief: '指令',
  requiredCapabilities: caps,
  permissionNeeded: 'write',
  outputPath: join(tmpdir(), 'out.md'),
  acceptance: { minBytes: 1 },
  ...extra,
});

// ---------------------------------------------------------------- 1. 归一化

section('1. 能力归一化（兼容老写法）');

await check('字符串数组 → 全部 1.0', () => {
  const m = normalizeCapabilities(['file-write', 'text']);
  assert.equal(m.get('file-write'), 1);
  assert.equal(m.get('text'), 1);
});

await check('对象表 → 按声明等级', () => {
  const m = normalizeCapabilities({ 'file-write': 0.7, 'text': 1.5 });
  assert.equal(m.get('file-write'), 0.7);
  assert.equal(m.get('text'), 1, '超范围应被夹到 1');
});

await check('对象数组 → 按 level', () => {
  const m = normalizeCapabilities([{ id: 'gui-control', level: 0.4 }]);
  assert.equal(m.get('gui-control'), 0.4);
});

await check('需求支持 weight / minLevel', () => {
  const r = normalizeRequirements([{ id: 'file-write', weight: 3, minLevel: 0.6 }]);
  assert.deepEqual(r, [{ id: 'file-write', weight: 3, minLevel: 0.6 }]);
});

await check('权重归一化到和为 1', () => {
  const w = normalizeWeights({ fit: 2, availability: 1, cost: 1 });
  assert.equal(Math.round((w.fit + w.availability + w.cost) * 1e6) / 1e6, 1);
});

// ---------------------------------------------------------------- 2. 硬约束

section('2. 硬约束：分数再高也不该派');

const drv = (spec) => {
  const d = new MockDriver(spec);
  return d;
};

await check('缺能力直接淘汰（不靠低分兜）', () => {
  const d = rankCandidates({
    task: T(['gui-control']),
    drivers: [drv({ id: 'a', capabilities: ['file-write'] })],
  });
  assert.equal(d.picked, null);
  assert.match(d.rejected[0].reason, /缺能力/);
});

await check('能力等级低于 minLevel 淘汰', () => {
  const d = rankCandidates({
    task: T([{ id: 'file-write', minLevel: 0.8 }]),
    drivers: [drv({ id: 'weak', capabilities: { 'file-write': 0.5 } })],
  });
  assert.equal(d.picked, null);
  assert.match(d.rejected[0].reason, /能力不足/);
});

await check('探活失败淘汰', () => {
  const d = rankCandidates({
    task: T(['file-write']),
    drivers: [drv({ id: 'dead' })],
    healthOf: () => ({ ok: false, detail: '连不上' }),
  });
  assert.equal(d.picked, null);
  assert.match(d.rejected[0].reason, /探活失败/);
});

await check('并发已满淘汰', () => {
  const d = rankCandidates({
    task: T(['file-write']),
    drivers: [drv({ id: 'busy' })],
    inFlightOf: () => 1,
    policy: { maxConcurrent: 1 },
  });
  assert.equal(d.picked, null);
  assert.match(d.rejected[0].reason, /并发已满/);
});

await check('合格的被淘汰项不影响其他人接单', () => {
  const d = rankCandidates({
    task: T(['file-write']),
    drivers: [drv({ id: 'dead' }), drv({ id: 'ok' })],
    healthOf: (id) => (id === 'dead' ? { ok: false } : { ok: true }),
  });
  assert.equal(d.picked.driver.id, 'ok');
});

// ---------------------------------------------------------------- 3. 三因子

section('3. 三因子打分');

await check('能力更强的一方胜出（成本相同时）', () => {
  const d = rankCandidates({
    task: T(['file-write']),
    drivers: [
      drv({ id: 'weak', capabilities: { 'file-write': 0.5 }, cost: 1 }),
      drv({ id: 'strong', capabilities: { 'file-write': 1 }, cost: 1 }),
    ],
  });
  assert.equal(d.picked.driver.id, 'strong');
});

await check('更便宜的一方胜出（能力相同时）', () => {
  const d = rankCandidates({
    task: T(['file-write']),
    drivers: [
      drv({ id: 'pricey', capabilities: { 'file-write': 1 }, cost: 5 }),
      drv({ id: 'cheap', capabilities: { 'file-write': 1 }, cost: 1 }),
    ],
  });
  assert.equal(d.picked.driver.id, 'cheap');
});

await check('已探活优于未探活', () => {
  const d = rankCandidates({
    task: T(['file-write']),
    drivers: [drv({ id: 'unprobed' }), drv({ id: 'probed' })],
    healthOf: (id) => (id === 'probed' ? { ok: true } : null),
  });
  assert.equal(d.picked.driver.id, 'probed');
});

await check('把 fit 权重调到 0 后成本说了算', () => {
  const d = rankCandidates({
    task: T(['file-write']),
    drivers: [
      drv({ id: 'weak-but-cheap', capabilities: { 'file-write': 0.6 }, cost: 1 }),
      drv({ id: 'strong-but-pricey', capabilities: { 'file-write': 1 }, cost: 4 }),
    ],
    policy: { weights: { fit: 0, availability: 0, cost: 1 } },
  });
  assert.equal(d.picked.driver.id, 'weak-but-cheap');
});

await check('候选排序带可读算式（能解释为什么）', () => {
  const d = rankCandidates({
    task: T(['file-write']),
    drivers: [drv({ id: 'a', capabilities: { 'file-write': 0.9 }, cost: 2 })],
  });
  assert.match(d.ranked[0].note, /fit .* × .* \+ avail/);
});

// ---------------------------------------------------------------- 4. 公平性

section('4. 公平性（避免全压一个人）');

await check('连续两次派单会摊到两个成员', () => {
  const a = drv({ id: 'a' });
  const b = drv({ id: 'b' });
  const d1 = rankCandidates({ task: T(['file-write']), drivers: [a, b], loadOf: () => 0 });
  assert.equal(d1.picked.driver.id, 'a', '同分按 id 兜底');
  const d2 = rankCandidates({
    task: T(['file-write']),
    drivers: [a, b],
    loadOf: (id) => (id === 'a' ? 1 : 0),
  });
  assert.equal(d2.picked.driver.id, 'b', 'a 已接一单，第二单应给 b');
});

// ---------------------------------------------------------------- 5. 批准记录

section('5. 批准记录（指纹绑定）');

const apDir = join(ROOT, 'ap-unit');
const apTask = T(['file-write'], { taskId: 'task-del', title: '删除目录', permissionNeeded: 'irreversible', outputPath: join(apDir, 'a.md') });

await check('未决定时为 pending，指纹随内容生成', () => {
  const store = new ApprovalStore(apDir);
  const rec = store.open({ task: apTask });
  assert.equal(rec.status, 'pending');
  assert.equal(rec.fingerprint, taskFingerprint(apTask));
  assert.equal(store.pending().length, 1);
});

await check('重复登记幂等，不产生重复待办', () => {
  const store = new ApprovalStore(apDir);
  store.open({ task: apTask });
  assert.equal(store.pending().length, 1);
});

await check('任务被换掉后批准被拒（防「批 A 跑 B」）', () => {
  const store = new ApprovalStore(apDir);
  const swapped = { ...apTask, brief: '删除整个磁盘' };
  assert.throws(
    () => store.decide('task-del', { decision: 'approve', task: swapped }),
    (e) => e instanceof ApprovalError && e.code === 'fingerprint-mismatch',
  );
});

await check('批准后状态落盘且不可重复决定', () => {
  const store = new ApprovalStore(apDir);
  const rec = store.decide('task-del', { decision: 'approve', task: apTask, decidedBy: 'tester', note: '同意' });
  assert.equal(rec.status, 'approved');
  assert.equal(rec.decidedBy, 'tester');
  assert.throws(() => store.decide('task-del', { decision: 'reject', task: apTask }), /已是 approved/);
  const onDisk = JSON.parse(readFileSync(join(apDir, 'approvals.json'), 'utf8'));
  assert.equal(onDisk[0].status, 'approved');
});

await check('未知 taskId 被拒', () => {
  const store = new ApprovalStore(apDir);
  assert.throws(() => store.decide('nope', { decision: 'approve' }), /没有 taskId=nope/);
});

// ---------------------------------------------------------------- 6. 续跑

section('6. 续跑：批准才执行，拒绝就不跑');

const approvalTask = (id) => ({
  taskId: id,
  title: '归档并清理临时目录',
  brief: '归档后再删除原文件',
  requiredCapabilities: ['file-write'],
  permissionNeeded: 'irreversible',
  acceptance: { minBytes: 40, mustContain: ['归档'] },
});

let runSession = null;
await check('不可逆任务默认挂起，且落成待办', async () => {
  const controller = newController([new MockDriver({ id: 'm', latencyMs: 10 })]);
  const r = await controller.run({
    skipDiscussion: true,
    objective: '闸门验证',
    tasks: [approvalTask('task-arch')],
    sessionLabel: 'gate',
  });
  runSession = r.session;
  assert.equal(r.results[0].status, 'pending');
  assert.equal(r.ok, false);
  assert.equal(r.pendingApprovals.length, 1, '应有一条待批准');
  assert.ok(existsSync(join(r.session.dir, 'approvals.json')));
  assert.ok(!existsSync(r.results[0].task.outputPath), '未批准时不应产生产物');
});

let gateController = null;
let gateDir = null;
await check('批准后 resume 执行并通过验收', async () => {
  gateController = newController([new MockDriver({ id: 'm', latencyMs: 10 })]);
  const r = await gateController.run({
    skipDiscussion: true,
    objective: '闸门验证',
    tasks: [approvalTask('task-arch2')],
    sessionLabel: 'gate2',
  });
  gateDir = r.session.dir;
  const output = r.results[0].task.outputPath;
  const resumed = await gateController.resume({
    sessionDir: r.session.dir,
    decisions: [{ taskId: 'task-arch2', decision: 'approve', decidedBy: 'tester', note: '允许归档' }],
  });
  assert.equal(resumed.results[0].status, 'done', `应完成：${resumed.results[0].reason}`);
  assert.equal(resumed.ok, true);
  assert.ok(existsSync(output), '批准后应产生产物');
  assert.equal(resumed.pendingApprovals.length, 0);
});

await check('resume 后账本记录了批准人与结论', () => {
  const entries = readFileSync(join(gateDir, 'ledger.jsonl'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));
  const approved = entries.find((e) => e.step === 'approval.approved');
  assert.ok(approved, '应有 approval.approved 记录');
  assert.equal(approved.by, 'tester');
  assert.equal(approved.note, '允许归档');
  assert.ok(entries.some((e) => e.step === 'resume.done'), '应有 resume.done');
});

await check('拒绝后不执行且无产物', async () => {
  const controller = newController([new MockDriver({ id: 'm', latencyMs: 10 })]);
  const r = await controller.run({
    skipDiscussion: true, objective: 'x', tasks: [approvalTask('task-arch3')], sessionLabel: 'reject',
  });
  const output = r.results[0].task.outputPath;
  const resumed = await controller.resume({
    sessionDir: r.session.dir,
    decisions: [{ taskId: 'task-arch3', decision: 'reject', decidedBy: 'tester', note: '不要删' }],
  });
  assert.equal(resumed.results[0].status, 'aborted');
  assert.match(resumed.results[0].reason, /人工拒绝/);
  assert.ok(!existsSync(output), '拒绝后不应有产物');
  assert.equal(resumed.ok, false);
});

await check('不给决定时仍挂起，不会被偷偷执行', async () => {
  const controller = newController([new MockDriver({ id: 'm', latencyMs: 10 })]);
  const r = await controller.run({
    skipDiscussion: true, objective: 'x', tasks: [approvalTask('task-arch4')], sessionLabel: 'nodecision',
  });
  const output = r.results[0].task.outputPath;
  const resumed = await controller.resume({ sessionDir: r.session.dir, decisions: [] });
  assert.equal(resumed.results[0].status, 'pending');
  assert.equal(resumed.pendingApprovals.length, 1);
  assert.ok(!existsSync(output));
});

await check('批准已被换掉的任务 → resume 抛错且不执行', async () => {
  const controller = newController([new MockDriver({ id: 'm', latencyMs: 10 })]);
  const r = await controller.run({
    skipDiscussion: true, objective: 'x', tasks: [approvalTask('task-swap')], sessionLabel: 'swap',
  });
  const output = r.results[0].task.outputPath;

  // 模拟：批准前有人改了 tasks.json 里的任务内容
  const tasksPath = join(r.session.dir, 'tasks.json');
  const tasks = JSON.parse(readFileSync(tasksPath, 'utf8'));
  tasks[0].brief = '删除整个用户目录';
  writeFileSync(tasksPath, JSON.stringify(tasks, null, 2), 'utf8');

  await assert.rejects(
    () => controller.resume({
      sessionDir: r.session.dir,
      decisions: [{ taskId: 'task-swap', decision: 'approve' }],
    }),
    (e) => e.code === 'fingerprint-mismatch',
  );
  assert.ok(!existsSync(output), '指纹不符时不得执行');
});

// ---------------------------------------------------------------- 7. 可复盘

section('7. 路由决策可复盘');

await check('账本记录全部候选分数与淘汰原因', async () => {
  const controller = newController([
    new MockDriver({ id: 'weak', capabilities: { 'file-write': 0.5 }, latencyMs: 10 }),
    new MockDriver({ id: 'strong', capabilities: { 'file-write': 1 }, latencyMs: 10, cost: 2 }),
    new MockDriver({ id: 'nocap', capabilities: ['text'], latencyMs: 10 }),
  ]);
  const r = await controller.run({
    skipDiscussion: true,
    objective: 'x',
    tasks: [{ taskId: 't1', title: 'A', brief: 'b', requiredCapabilities: ['file-write'], acceptance: { minBytes: 10 } }],
    sessionLabel: 'ledger',
  });
  const ledger = readFileSync(join(r.session.dir, 'ledger.jsonl'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));
  const assigned = ledger.find((e) => e.step === 'task.assigned');
  assert.ok(assigned, '应有派单记录');
  assert.ok(Array.isArray(assigned.ranked) && assigned.ranked.length === 2, '应有 2 个合格候选的分数');
  assert.ok(assigned.rejected.some((x) => x.driverId === 'nocap'), '应记录缺能力的淘汰原因');
  assert.ok(assigned.score > 0 && assigned.score <= 1, `分数应在 0..1：${assigned.score}`);
});

await check('minLevel 在真实链路里生效', async () => {
  const controller = newController([
    new MockDriver({ id: 'weak', capabilities: { 'file-write': 0.2 }, latencyMs: 10 }),
  ]);
  const r = await controller.run({
    skipDiscussion: true,
    objective: 'x',
    tasks: [{
      taskId: 't-hi', title: '高要求', brief: 'b',
      requiredCapabilities: [{ id: 'file-write', minLevel: 0.8 }],
      acceptance: { minBytes: 10 },
    }],
    sessionLabel: 'minlevel',
  });
  assert.equal(r.results[0].status, 'rejected');
  assert.match(r.results[0].reason, /能力不足/);
});

// ---------------------------------------------------------------- 汇总

console.log(`\n${'='.repeat(50)}`);
if (failures.length === 0) {
  console.log(`全部通过：${passed} 项`);
} else {
  console.log(`通过 ${passed} 项，失败 ${failures.length} 项`);
  for (const f of failures) console.log(`  ✗ ${f.name}\n    ${f.error.stack?.split('\n')[1] ?? f.error.message}`);
}
rmSync(ROOT, { recursive: true, force: true });
process.exitCode = failures.length ? 1 : 0;
