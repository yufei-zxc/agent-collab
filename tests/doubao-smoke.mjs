/**
 * 豆包真 driver 冒烟 —— 验证「控制器 + 真 driver」确实配合工作。
 *
 * ⚠️ 有真实副作用：会在本机隔离目录创建文件，并驱动豆包客户端执行任务。
 *    仅在需要验证真成员时手动运行：node tests/doubao-smoke.mjs
 *
 * 前置：豆包以 --remote-debugging-port=9222 启动，且处于「工作」模式。
 * 与 mock-e2e 的区别：这里走的是真 CDP、真 agent_infra 执行、真落盘。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DoubaoDriver } from '../src/drivers/DoubaoDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';

const WORK_ROOT = process.env.AGENT_COLLAB_SMOKE_DIR || join(tmpdir(), 'agent-collab-doubao-smoke');
const SESSIONS = join(WORK_ROOT, 'sessions');

console.log('=== 豆包真 driver 冒烟 ===\n');

const driver = new DoubaoDriver({ id: 'doubao', autoGrantPermission: false });

// 1. 探活
const health = await driver.health();
console.log(`探活：${health.ok ? '✓' : '✗'} ${health.detail}`);
console.log(`  env=${health.meta?.envSelected}  permission=${health.meta?.permissionText}`);
if (!health.ok) {
  console.error('\n豆包不可驱动，冒烟中止。');
  process.exit(1);
}

// 2. 走控制器（与 mock 完全同一条路径）
const controller = new CollabController({
  drivers: [driver],
  sessionsRoot: SESSIONS,
  notifier: new Notifier({ channels: [{ type: 'json', path: join(SESSIONS, 'outbox.jsonl') }] }),
  onEvent: (e) => {
    if (e.type === 'task.assigned') console.log(`派单 → ${e.driver}（${e.taskId}）`);
    if (e.type === 'task.verified') console.log(`验收 ${e.ok ? '通过' : '不通过'}（${e.taskId}）`);
  },
});

const result = await controller.run({
  skipDiscussion: true,
  objective: '验证豆包 driver 能产出可机器校验的文件',
  sessionLabel: 'doubao-smoke',
  tasks: [{
    taskId: 'doubao-check',
    title: '生成验收自检文件',
    brief: '在指定路径创建 markdown 文件，写入一段关于「任务验收为什么要机器校验」的三句话说明。',
    requiredCapabilities: ['file-write'],
    permissionNeeded: 'write',
    acceptance: { minBytes: 100, mustContain: ['验收'] },
  }],
});

const r = result.results?.[0];
console.log(`\n会话：${result.session?.dir}`);
console.log(`状态：${r?.status}（${r?.reason}）`);
if (r?.verification) {
  for (const c of r.verification.checks) console.log(`  ${c.ok ? '·' : '×'} ${c.name}: ${c.detail}`);
}

if (r?.accepted) {
  const content = readFileSync(r.task.outputPath, 'utf8');
  console.log(`\n产物前 200 字：\n${content.slice(0, 200)}`);
  console.log('\n结论：真 driver 通过控制器链路，产出可机器校验的文件 ✓');
  process.exit(0);
}

console.log('\n结论：真 driver 未通过验收 ✗');
if (r?.task?.outputPath) {
  console.log(`产物是否存在：${existsSync(r.task.outputPath)}`);
  if (existsSync(r.task.outputPath)) {
    console.log(`产物大小：${readFileSync(r.task.outputPath, 'utf8').length} 字符`);
  }
}
assert.fail('真 driver 冒烟失败');
