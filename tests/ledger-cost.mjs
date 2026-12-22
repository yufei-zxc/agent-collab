/**
 * 成本账本 + 「批准不能覆盖验收」回归测试。
 * 跑法：node tests/ledger-cost.mjs
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollabController, costFields } from '../src/controller/CollabController.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { Notifier } from '../src/notify/channels.mjs';

let pass = 0;
let fail = 0;
const ok = (cond, name) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`); }
};
const sessionsRoot = mkdtempSync(join(tmpdir(), 'collab-ledger-'));
const mkController = (drivers) => new CollabController({
  drivers,
  sessionsRoot,
  notifier: new Notifier({ channels: [{ type: 'json', path: join(sessionsRoot, 'outbox.jsonl') }], outboxPath: join(sessionsRoot, 'outbox.jsonl') }),
});
const ledgerOf = (dir) => readFileSync(join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const task = (over = {}) => ({
  taskId: 't-cost', title: '成本账本任务', brief: '写一段不少于 10 字节的说明。',
  requiredCapabilities: ['file-write'], permissionNeeded: 'write',
  acceptance: { minBytes: 10 }, ...over,
});

console.log('\n[1] 成功任务记成本三字段（mock 不占桌面）');
{
  const c = mkController([new MockDriver({ id: 'm1', kind: 'mock', cost: 1, latencyMs: 30 })]);
  const r = await c.run({ objective: 'cost', tasks: [task()], sessionLabel: 'cost-ok', skipDiscussion: true });
  const v = ledgerOf(r.session.dir).find((e) => e.step === 'task.verified');
  ok(v?.driverCost === 1, 'ledger driverCost=1');
  ok(Number.isFinite(v?.wallMs) && v.wallMs >= 0, `ledger wallMs 数值（${v?.wallMs}）`);
  ok(v?.desktopMs === 0, 'mock desktopMs=0');
  const saved = JSON.parse(readFileSync(join(r.session.dir, 'results.json'), 'utf8'))[0];
  ok(saved.driverCost === 1 && Number.isFinite(saved.wallMs) && saved.desktopMs === 0, 'results.json 同三字段');
}

console.log('\n[2] 失败也记账（a cheap run that fails is not a saving）');
{
  const c = mkController([new MockDriver({ id: 'm2', kind: 'mock', cost: 1.2, latencyMs: 30, faultMode: 'fail' })]);
  const r = await c.run({ objective: 'cost-fail', tasks: [task()], sessionLabel: 'cost-fail', skipDiscussion: true });
  const f = ledgerOf(r.session.dir).find((e) => e.step === 'task.failed');
  ok(f?.driverCost === 1.2, '失败事件 driverCost=1.2');
  ok(Number.isFinite(f?.wallMs), '失败事件 wallMs 数值');
  ok(f?.desktopMs === 0, '失败事件 desktopMs=0');
}

console.log('\n[3] 人工批准不能覆盖机器验收（锁死现状行为）');
{
  const c = mkController([new MockDriver({ id: 'm3', kind: 'mock', cost: 1, latencyMs: 30, faultMode: 'no-artifact' })]);
  const r = await c.run({
    objective: 'approval-gate', sessionLabel: 'cost-approval', skipDiscussion: true,
    tasks: [task({ taskId: 't-irr', permissionNeeded: 'irreversible' })],
  });
  ok(r.pendingApprovals?.length === 1, '不可逆任务先挂起');
  const resumed = await c.resume({
    sessionDir: r.session.dir,
    decisions: [{ taskId: 't-irr', decision: 'approve', decidedBy: 'regression', note: '批准但产物缺失' }],
  });
  const res = resumed.results.find((x) => x.task?.taskId === 't-irr' || x.taskId === 't-irr');
  const led = ledgerOf(r.session.dir);
  ok(led.some((e) => e.step === 'approval.approved'), '账本留有批准记录');
  ok(res?.accepted === false, '批准后产物缺失仍判不通过（accepted=false）');
  ok(led.some((e) => e.step === 'task.verified' && e.ok === false), '验收事件 ok=false 未被批准改写');
}

console.log('\n[4] costFields 纯函数口径');
{
  const gui = costFields({ kind: 'doubao', cost: 3 }, { elapsedMs: 1200 });
  ok(gui.driverCost === 3 && gui.wallMs === 1200 && gui.desktopMs === 1200, 'GUI 成员 desktopMs=wallMs');
  const cli = costFields({ kind: 'workbuddy-cli', cost: 2 }, { elapsedMs: 500 });
  ok(cli.desktopMs === 0, 'CLI 子进程不占桌面记 0');
  const nopoll = costFields({ kind: 'workbuddy', cost: 3 }, undefined);
  ok(nopoll.wallMs === null && nopoll.desktopMs === null, '无 poll 时 wallMs/desktopMs 为 null');
}

console.log(`\n${'='.repeat(50)}`);
if (fail) { console.log(`失败 ${fail} 项 / 通过 ${pass} 项`); process.exit(1); }
console.log(`全部通过：${pass} 项`);