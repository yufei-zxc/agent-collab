#!/usr/bin/env node
/**
 * 无调试口成员席的 CLI 入口。
 *
 * 用法：
 *   node scripts/room-manual.mjs --room <roomId>                 # 只读题
 *   node scripts/room-manual.mjs --room <roomId> --submit "发言"  # 提交发言
 *   ... --submit -                                              # 从 stdin 读发言
 *
 * 它不接 CDP、不派 workbench 单；只把 pending.json 的 actionId 原样带回，
 * 写 action.json 后由房间 runner 取走。和面板走同一份文件协议。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = { room: null, root: 'sessions/rooms', submit: null, help: false };
for (let i = 0; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a === '--room') args.room = process.argv[++i];
  else if (a === '--root') args.root = process.argv[++i];
  else if (a === '--submit') args.submit = process.argv[++i];
  else if (a === '--help' || a === '-h') args.help = true;
}
if (args.help) {
  console.log('用法：node scripts/room-manual.mjs --room <roomId> [--root sessions/rooms] [--submit "发言" | --submit -]');
  process.exit(0);
}
if (!args.room || !/^[A-Za-z0-9_-]{1,120}$/.test(args.room)) {
  console.error('缺 --room，或房间 id 非法（只允许字母、数字、下划线、短横线）');
  process.exit(1);
}

const dir = join(args.root, args.room);
const pendingPath = join(dir, 'manual', 'pending.json');
if (!existsSync(pendingPath)) {
  console.error(`当前没有本人席位题面：${pendingPath}`);
  process.exit(1);
}
const pending = JSON.parse(readFileSync(pendingPath, 'utf8'));
console.log(`房间：${args.room}`);
console.log(`轮到：${pending.actorId}（第 ${pending.round ?? '-'} 轮 · ${pending.phase ?? '-'}）`);
console.log('--- 题面 ---');
console.log(pending.prompt ?? '');
console.log('--- 题面结束 ---');

if (args.submit == null) {
  console.log(`\n提交：node scripts/room-manual.mjs --room ${args.room} --submit "你的发言"`);
  process.exit(0);
}

let content = args.submit;
if (content === '-') content = readFileSync(0, 'utf8');
content = String(content ?? '').trim();
if (!content) {
  console.error('发言不能为空');
  process.exit(1);
}
const actionPath = join(dir, 'manual', 'action.json');
try {
  writeFileSync(actionPath, `${JSON.stringify({
    actionId: pending.actionId,
    actorId: pending.actorId,
    content,
    submittedAt: new Date().toISOString(),
  }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
} catch (error) {
  if (error?.code === 'EEXIST') {
    console.error('这一轮已经提交过 action.json，等房间取走后再下一轮');
    process.exit(1);
  }
  throw error;
}
console.log(`已提交：${actionPath}`);
