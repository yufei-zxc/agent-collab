#!/usr/bin/env node
/**
 * WorkBuddy CLI 真实端到端验证（登录后跑这一条）。
 *
 * 与单测的分工：
 *   单测（tests/workbuddy-cli-driver.mjs）用假进程验证「参数拼装 / 判定 / 中止」；
 *   本脚本验证「真模型是否真的把文件写出来了」——这是单测证明不了的部分。
 *
 * 做法：走完整的 controller 链路（派单 → 轮询 → 机器验收 → 汇总 → 通知），
 * 只用一个成员，跳过讨论环节，把注意力集中在「产物到底对不对」。
 *
 * 用法：
 *   node scripts/verify-workbuddy-real.mjs
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkBuddyCliDriver } from '../src/drivers/WorkBuddyCliDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const STAMP = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
const SESSIONS = join(ROOT, 'sessions');

const driver = new WorkBuddyCliDriver({
  id: 'workbuddy',
  // 真实验证要能动文件，用 acceptEdits；遇到需要跑命令的任务再考虑 bypassPermissions
  permissionMode: 'acceptEdits',
  timeoutMs: 5 * 60 * 1000,
});

console.log('\n=== WorkBuddy CLI 真实端到端验证 ===');
console.log(`CLI：${driver.cliPath}`);

console.log('\n[1] 探活（未登录会在这里停住，不会派单）');
const health = await driver.health();
console.log(`  ${health.ok ? '✓' : '✗'} ${health.detail}`);
if (!health.ok) {
  console.log('\n未通过：先跑 npm run wb:diagnose 看具体卡在哪，再按它的建议处理。');
  console.log('  注入凭据：CODEBUDDY_AUTH_TOKEN=<token> npm run verify:wb');
  console.log('  或走 CDP：右键托盘退出 WorkBuddy → 双击 wb-debug-restart.cmd');
  process.exitCode = 2;
  process.exit();
}

console.log('\n[2] 跑一条真任务：让成员写一个指定文件');
const controller = new CollabController({
  drivers: [driver],
  sessionsRoot: SESSIONS,
  notifier: new Notifier({
    channels: [{ type: 'json' }],
    outboxPath: join(SESSIONS, 'outbox.jsonl'),
  }),
});

const marker = `WB-${STAMP}`;
const started = Date.now();
const run = await controller.run({
  objective: '验证 WorkBuddy CLI 能否把指定内容真实写入指定文件',
  skipDiscussion: true,
  sessionLabel: 'wbcli-real',
  tasks: [{
    taskId: 'task-real-note',
    title: '写一份协作说明',
    brief: [
      `写一份简短的协作说明（Markdown，8 行以内），说明「讨论 → 拆解 → 派单 → 验收」这条链路。`,
      `文中必须原样包含这个标记：${marker}`,
    ].join('\n'),
    requiredCapabilities: ['file-write'],
    permissionNeeded: 'write',
    acceptance: { minBytes: 80, mustContain: [marker, '验收'] },
  }],
});
const elapsed = ((Date.now() - started) / 1000).toFixed(1);

console.log(`\n[3] 结果（耗时 ${elapsed}s）`);
const r = run.results[0];
const checks = r.verification?.checks ?? [];
const notePath = r.task?.outputPath ?? join(run.session?.dir ?? '', 'artifacts', 'task-real-note.md');
console.log(`  成员：${r.driverId ?? '(未派单)'}`);
console.log(`  状态：${r.status}  验收：${r.accepted ? '✓ 通过' : '✗ 不通过'}  ${r.reason ?? ''}`);
if (r.routing) {
  console.log(`  路由：${r.routing.driverId} 分 ${r.routing.score}（fit ${r.routing.fit} / avail ${r.routing.availability} / cost ${r.routing.cost}）`);
}
for (const c of checks) {
  const name = c.name ?? c.id ?? c.type ?? '检查';
  const detail = c.detail ?? c.verdict ?? (c.value != null ? String(c.value) : '');
  console.log(`    ${c.ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}
console.log(`  产物：${notePath}`);
try {
  const body = readFileSync(notePath, 'utf8');
  console.log('\n--- 产物内容（前 400 字）---');
  console.log(body.slice(0, 400));
  console.log('--- 完 ---');
} catch {
  console.log(`\n读不到产物：${notePath}`);
}

console.log(`\n会话目录：${run.session?.dir ?? '(无)'}`);
console.log(`总结：${run.summaryPath ?? '(无)'}`);
console.log('（会话目录保留，产物 / 账本 / 原始输出都在里面）');
if (!r.accepted) process.exitCode = 1;
