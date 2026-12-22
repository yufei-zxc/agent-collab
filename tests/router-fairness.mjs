/**
 * 公平性罚分回归 —— 修「累计负载压过能力差」导致的连派误路由。
 *
 * 背景（2026-12-04 实测）：旧式 fairness = 1/(1+load)，load 是累计派单数。
 * 做完一单罚 0.125 分，而 file-write .95 与 .90 的能力差只值 0.03，
 * 于是第二单从 workbuddy-ui(0.97) 掉到 0.845，被 doubao(0.94) 抢走。
 * 改为有界衰减后，罚分上界 0.025 < 0.03，能力永远优先，公平性只做同分摊派。
 *
 * 覆盖：
 *  1. 边界与形状：load=0 满分、有下界、单调不增、高负载饱和
 *  2. 不变式：罚分上界必须小于典型能力差
 *  3. 能力优先：连派第 2 / 第 10 单仍归更能干的成员（S1 反例回归）
 *  4. 公平性仍在：同分同成本时摊到另一个成员
 *  5. 脏输入：负数 / NaN / null 不崩且视为 0
 *  6. 真实链路：同一 controller 连派两单，#load 真累积后仍不误路由
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import {
  rankCandidates,
  FAIRNESS_MAX_PENALTY,
  FAIRNESS_HALF_LOAD,
} from '../src/controller/router.mjs';

const ROOT = mkdtempSync(join(tmpdir(), 'agent-collab-fairness-'));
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

const T = (caps, extra = {}) => ({
  taskId: 't', title: '任务', brief: '指令',
  requiredCapabilities: caps,
  permissionNeeded: 'write',
  outputPath: join(tmpdir(), 'out.md'),
  acceptance: { minBytes: 1 },
  ...extra,
});

const POLICY = { maxConcurrent: 1, weights: { fit: 0.6, availability: 0.25, cost: 0.15 } };
const HEALTH_OK = () => ({ ok: true, detail: 'test' });

/** 单成员打分，取 availability（health ok、无并发占用时等于 fairness）。 */
function availAt(load, spec = {}) {
  const d = rankCandidates({
    task: T(['file-write']),
    drivers: [{ id: 'm', capabilities: { 'file-write': 0.9 }, cost: 1, ...spec }],
    healthOf: HEALTH_OK,
    loadOf: () => load,
    inFlightOf: () => 0,
    policy: POLICY,
  });
  return d.ranked[0].availability;
}

// ---------------------------------------------------------------- 1. 形状

section('1. 罚分曲线的边界与形状');

await check('load=0 时 availability 恰为 1（不无辜降权）', () => {
  assert.equal(availAt(0), 1);
});

await check('任意负载都不低于 1 - 上界', () => {
  const floor = 1 - FAIRNESS_MAX_PENALTY;
  for (const load of [0, 1, 3, 9, 100, 1e6, 1e9]) {
    const a = availAt(load);
    assert.ok(a >= floor - 1e-9, `load=${load} avail=${a} 低于下界 ${floor}`);
    assert.ok(a <= 1, `load=${load} avail=${a} 超过 1`);
  }
});

await check('随负载单调不增', () => {
  const seq = [0, 1, 2, 3, 5, 10, 100].map(availAt);
  for (let i = 1; i < seq.length; i++) {
    assert.ok(seq[i] <= seq[i - 1] + 1e-9, `第 ${i} 项 ${seq[i]} > 前项 ${seq[i - 1]}`);
  }
});

await check('高负载饱和：1e6 与 1e9 几乎同分（不再无限衰减）', () => {
  assert.ok(Math.abs(availAt(1e6) - availAt(1e9)) < 1e-4);
});

await check('半衰负载处恰好罚掉上界的一半', () => {
  const expected = 1 - FAIRNESS_MAX_PENALTY / 2;
  assert.ok(Math.abs(availAt(FAIRNESS_HALF_LOAD) - expected) < 1e-9);
});

// ---------------------------------------------------------------- 2. 不变式

section('2. 不变式：公平性不得压过能力差');

await check('罚分上界 < 典型能力差（.95 vs .90）', () => {
  const maxScorePenalty = POLICY.weights.availability * FAIRNESS_MAX_PENALTY;
  const fitGap = POLICY.weights.fit * (0.95 - 0.9);
  assert.ok(
    maxScorePenalty < fitGap,
    `罚分上界 ${maxScorePenalty} 必须小于能力差 ${fitGap}，否则又会误路由`,
  );
});

// ---------------------------------------------------------------- 3. 能力优先

/** 复刻真实配置：wb 能力 .95、db 能力 .90，同 cost，任务要 local-exec。 */
const WB = { id: 'wb-like', capabilities: { 'local-exec': 0.95 }, cost: 3 };
const DB = { id: 'db-like', capabilities: { 'local-exec': 0.9 }, cost: 3 };

function pickWith(loadMap) {
  return rankCandidates({
    task: T(['local-exec']),
    drivers: [WB, DB],
    healthOf: HEALTH_OK,
    loadOf: (id) => loadMap[id] ?? 0,
    inFlightOf: () => 0,
    policy: POLICY,
  });
}

section('3. 能力优先（S1 误路由反例回归）');

await check('第一单归能力更强者', () => {
  assert.equal(pickWith({}).picked.driver.id, 'wb-like');
});

await check('第二单仍归能力更强者（旧实现此处会跳到 db-like）', () => {
  const d = pickWith({ 'wb-like': 1 });
  assert.equal(d.picked.driver.id, 'wb-like', `实得 ${d.picked.driver.id}`);
  const wb = d.ranked.find((c) => c.driverId === 'wb-like');
  const db = d.ranked.find((c) => c.driverId === 'db-like');
  assert.ok(wb.score > db.score, `wb ${wb.score} 应高于 db ${db.score}`);
});

await check('连派十单后仍归能力更强者', () => {
  assert.equal(pickWith({ 'wb-like': 9 }).picked.driver.id, 'wb-like');
});

await check('负载极高也不翻转（饱和保护）', () => {
  assert.equal(pickWith({ 'wb-like': 1e6 }).picked.driver.id, 'wb-like');
});

// ---------------------------------------------------------------- 4. 公平性仍在

section('4. 公平性未被削弱：同分仍摊派');

await check('能力成本全同，第二单给另一个成员', () => {
  const a = { id: 'a', capabilities: { 'file-write': 0.9 }, cost: 1 };
  const b = { id: 'b', capabilities: { 'file-write': 0.9 }, cost: 1 };
  const first = rankCandidates({
    task: T(['file-write']), drivers: [a, b], healthOf: HEALTH_OK,
    loadOf: () => 0, policy: POLICY,
  });
  assert.equal(first.picked.driver.id, 'a', '同分按 id 兜底');
  const second = rankCandidates({
    task: T(['file-write']), drivers: [a, b], healthOf: HEALTH_OK,
    loadOf: (id) => (id === 'a' ? 1 : 0), policy: POLICY,
  });
  assert.equal(second.picked.driver.id, 'b', 'a 已接一单，同分时应让给 b');
});

// ---------------------------------------------------------------- 5. 脏输入

section('5. 脏负载不崩');

await check('负数 / NaN / null / undefined 一律视为 0', () => {
  for (const bad of [-5, NaN, null, undefined, 'abc']) {
    assert.equal(availAt(bad), 1, `load=${String(bad)} 应视为 0`);
  }
});

// ---------------------------------------------------------------- 6. 真实链路

section('6. 真实链路：同一 controller 连派两单');

await check('#load 真累积后仍不误路由（非纯函数验证）', async () => {
  const sessionsRoot = join(ROOT, 'live');
  const notifier = new Notifier({
    channels: [{ type: 'json', path: join(sessionsRoot, 'outbox.jsonl') }],
    outboxPath: join(sessionsRoot, 'outbox.jsonl'),
  });
  const controller = new CollabController({
    drivers: [
      new MockDriver({ id: 'wb-like', capabilities: { 'local-exec': 0.95 }, cost: 3, latencyMs: 10 }),
      new MockDriver({ id: 'db-like', capabilities: { 'local-exec': 0.9 }, cost: 3, latencyMs: 10 }),
    ],
    sessionsRoot,
    notifier,
    routePolicy: POLICY,
  });

  // 面板真实用法是先探活再派单；不探活会额外乘 UNPROBED_FACTOR(0.75)，
  // 那样 availability 就不等于 fairness，断言会失去意义。
  await controller.probeDrivers();

  const one = await controller.run({
    skipDiscussion: true, objective: '第一单', sessionLabel: 'fair-1',
    tasks: [{ taskId: 't1', title: '一', brief: 'b', requiredCapabilities: ['local-exec'], acceptance: { minBytes: 10 } }],
  });
  const two = await controller.run({
    skipDiscussion: true, objective: '第二单', sessionLabel: 'fair-2',
    tasks: [{ taskId: 't2', title: '二', brief: 'b', requiredCapabilities: ['local-exec'], acceptance: { minBytes: 10 } }],
  });

  assert.equal(one.results[0].driverId, 'wb-like', `第一单实得 ${one.results[0].driverId}`);
  assert.equal(two.results[0].driverId, 'wb-like', `第二单实得 ${two.results[0].driverId}（旧实现会是 db-like）`);
  assert.equal(one.results[0].routing.availability, 1, '第一单无负载，探活 ok 时应满分');
  assert.ok(two.results[0].routing.availability < 1, '第二单应确实带了负载罚分，否则没验到累积');
  assert.ok(two.results[0].routing.availability > 1 - FAIRNESS_MAX_PENALTY - 1e-9, '罚分不得击穿下界');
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