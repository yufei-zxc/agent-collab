/**
 * P0-B 真机验证：「便宜成员干粗活、贵成员干细活」——本项目核心命题。
 * 四类任务：纯 file-write（粗）/ planning（粗）/ writing（粗）/ local-exec（细，只有贵成员会）。
 * skipDiscussion 直接派单；复盘 sessions/<会话>/ledger.jsonl 的 ranked/rejected。
 * 注意：t4 可能落到 workbuddy-ui（真 GUI，消耗小额额度）或 doubao（向当前豆包会话注入消息），
 * 因此本脚本必须后台运行，前台跑会死锁。全程写 p0b-routing.log。
 * 命题判定如实记录：不符合预期也是有价值的结论，不改数据凑好看。
 */
import { readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDrivers } from '../src/drivers/factory.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOG = join(ROOT, 'p0b-routing.log');
writeFileSync(LOG, '');
const log = (...a) => {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${a.map(String).join(' ')}`;
  console.log(line);
  appendFileSync(LOG, `${line}\n`);
};

const raw = JSON.parse(readFileSync(join(ROOT, 'config', 'collab.json'), 'utf8'));
const sessionsRoot = resolve(ROOT, 'config', raw.sessionsRoot ?? '../sessions');
const { drivers, skipped } = createDrivers(raw.drivers);
for (const s of skipped) log('跳过成员:', s.id, s.reason);
const outbox = join(sessionsRoot, 'outbox.jsonl');
const controller = new CollabController({
  drivers,
  sessionsRoot,
  notifier: new Notifier({ channels: [{ type: 'json', path: outbox }], outboxPath: outbox }),
  routePolicy: raw.routePolicy,
  onEvent: (evt) => {
    if (evt.type === 'task.assigned') log('派单 →', evt.driver, `(${evt.taskId}, 得分 ${evt.score})`);
    if (evt.type === 'task.verified') log('验收', evt.ok ? '通过' : '不通过', evt.taskId);
    if (evt.type === 'task.failed') log('执行失败', evt.taskId);
  },
});

const probes = await controller.probeDrivers();
for (const p of probes) log('探活', p.ok ? '✓' : '✗', p.id, 'cost', p.cost, p.detail ?? '');

const tasks = [
  {
    taskId: 't1-filewrite', title: '粗活：纯文件写入',
    brief: '写一段不少于 40 字节的中文说明：什么是机器验收。',
    requiredCapabilities: ['file-write'], permissionNeeded: 'write',
    acceptance: { minBytes: 40 },
  },
  {
    taskId: 't2-planning', title: '粗活：规划',
    brief: '列出「把资产迁移到新平台」的规划要点，不超过 3 条，不少于 40 字节。',
    requiredCapabilities: [{ id: 'planning', weight: 2 }, { id: 'file-write', weight: 1 }],
    permissionNeeded: 'write', acceptance: { minBytes: 40 },
  },
  {
    taskId: 't3-writing', title: '粗活：写作',
    brief: '写一段不少于 40 字节的短文，说明为什么结论要放在开头。',
    requiredCapabilities: [{ id: 'writing', weight: 2 }, { id: 'file-write', weight: 1 }],
    permissionNeeded: 'write', acceptance: { minBytes: 40 },
  },
  {
    taskId: 't4-localexec', title: '细活：命令执行',
    brief: '执行命令 node --version，把命令本身和它的输出原样写进产物，各占一行。',
    requiredCapabilities: [{ id: 'local-exec', weight: 1 }, { id: 'file-write', weight: 1 }],
    permissionNeeded: 'write', acceptance: { minBytes: 20, mustContain: ['node', 'v'] },
  },
];

const result = await controller.run({
  objective: 'P0-B 验证：便宜成员干粗活、贵成员干细活',
  tasks,
  sessionLabel: 'p0b-routing',
  skipDiscussion: true,
});
log('会话:', result.session?.dir);
for (const r of result.results ?? []) {
  log('结果:', r.task?.taskId, '→', r.driverId, r.status, r.accepted ? '验收通过' : `验收不通过（${r.reason}）`);
}

// 复盘账本：每条派单的全部候选算式与淘汰原因
const entries = readFileSync(join(result.session.dir, 'ledger.jsonl'), 'utf8')
  .trim().split('\n').map((l) => JSON.parse(l));
const assigned = entries.filter((e) => e.step === 'task.assigned');
for (const e of assigned) {
  log(`复盘 ${e.taskId} → ${e.driver}（cost ${e.cost}，score ${e.score}）`);
  for (const c of e.ranked ?? []) log('   候选', c.driverId, 'score', c.score, '|', c.note);
  for (const r of e.rejected ?? []) log('   淘汰', r.driverId, r.reason);
}

// 命题判定
const byId = Object.fromEntries((result.results ?? []).map((r) => [r.task?.taskId, r]));
const costOf = (id) => drivers.find((d) => d.id === id)?.cost ?? null;
const checks = [
  ['t1 纯 file-write 落便宜成员（cost<=1.2）', (costOf(byId['t1-filewrite']?.driverId) ?? 99) <= 1.2],
  ['t2 planning 落便宜成员（cost<=1.2）', (costOf(byId['t2-planning']?.driverId) ?? 99) <= 1.2],
  ['t3 writing 落便宜成员（cost<=1.2）', (costOf(byId['t3-writing']?.driverId) ?? 99) <= 1.2],
  ['t4 local-exec 落贵成员（cost>=3）', (costOf(byId['t4-localexec']?.driverId) ?? 0) >= 3],
  ['账本含每次派单的全候选算式与淘汰原因', assigned.length === 4 && assigned.every((e) => (e.ranked?.length ?? 0) > 0 && Array.isArray(e.rejected))],
];
let all = true;
for (const [name, ok] of checks) { log(ok ? '✓' : '✗', name); if (!ok) all = false; }
log(all ? 'P0-B 命题成立 ✓' : 'P0-B 命题不完全成立 ✗（如实记录，见上方复盘）');
log('总结:', result.summaryPath);
process.exit(0);