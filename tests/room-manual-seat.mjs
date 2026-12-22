/**
 * 集成：3 人圆桌（1 个无调试口本人席 + 2 个函数成员）
 * 跑满 2 轮讨论 + 1 轮复盘，验证本人席位的 pending/action 协议、turns 账本和终局。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RoomStore, RoomRunner, roundtable, ManualAgent, FunctionAgent, seededRandom,
} from '../src/room/index.mjs';

let passed = 0;
let failed = 0;
function ok(name, cond, extra = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.error(`  ✗ ${name}${extra ? `（${extra}）` : ''}`); }
}

const root = mkdtempSync(join(tmpdir(), 'room-manual-seat-'));
const roomId = 'manual-seat-3p';
const roomDir = join(root, roomId);
const ledger = { rows: [], append(row) { this.rows.push(row); } };
const manual = new ManualAgent({ id: 'p1', roomDir, ledger, pollMs: 10, timeoutMs: 5000 });
const speaker = (id) => new FunctionAgent({ id, fn: () => ({ action: 'speak', content: `${id} 的发言` }) });
const agents = new Map([['p1', manual], ['p2', speaker('p2')], ['p3', speaker('p3')]]);
const runner = new RoomRunner({
  store: new RoomStore(root),
  ruleset: roundtable,
  agents,
  clock: () => Date.now(),
  roomId,
  random: seededRandom(5),
});

console.log('\n[1] 3 人圆桌：2 轮讨论 + 1 轮复盘');
runner.start({
  topic: '验证无调试口成员席',
  participants: [
    { id: 'p1', name: '我', seat: 1, persona: '本人', driverId: 'manual' },
    { id: 'p2', name: '豆包', seat: 2, persona: '豆包', driverId: 'mock' },
    { id: 'p3', name: 'WorkBuddy', seat: 3, persona: 'WorkBuddy', driverId: 'mock' },
  ],
  config: { discussionRounds: 2, reviewRounds: 1, seed: 5 },
});

let manualTurns = 0;
let steps = 0;
while (runner.state.status === 'running' && steps < 20) {
  if (runner.state.pending?.actorId === 'p1') {
    const waiting = runner.step();
    const pendingPath = join(roomDir, 'manual', 'pending.json');
    const deadline = Date.now() + 3000;
    while (!existsSync(pendingPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    ok('本人席位题面出现', existsSync(pendingPath));
    const pending = JSON.parse(readFileSync(pendingPath, 'utf8'));
    writeFileSync(join(roomDir, 'manual', 'action.json'), JSON.stringify({
      actionId: pending.actionId,
      actorId: pending.actorId,
      content: `我本人第 ${pending.round} 轮发言`,
    }), { encoding: 'utf8', flag: 'wx' });
    await waiting;
    manualTurns += 1;
  } else {
    await runner.step();
  }
  steps += 1;
}

const { meta, events } = new RoomStore(root).load(roomId);
const speeches = events.filter((e) => e.type === 'speech');
const rounds = [...new Set(speeches.map((e) => e.round))].sort();
ok('2 个讨论轮 + 1 个复盘轮都执行', rounds.join(',') === '1,2,3', rounds.join(','));
ok('2 轮讨论（6 条）+ 1 人总结（1 条）共 7 条', speeches.length === 7, String(speeches.length));
ok('本人席位提交 2 次（只在讨论轮）', manualTurns === 2, String(manualTurns));
ok('终局原因为 reviewComplete', runner.state.endedReason === 'reviewComplete', runner.state.endedReason);
ok('房间状态为 ended', runner.state.status === 'ended', runner.state.status);
ok('meta 记录讨论/复盘轮配置', meta.config?.discussionRounds === 2 && meta.config?.reviewRounds === 1);
ok('turns 账本记录 2 次本人发言', ledger.rows.length === 2, String(ledger.rows.length));
ok('turns 的 driverId 为 manual', ledger.rows.every((r) => r.driverId === 'manual'));
ok('turns 不伪造 sessionId/taskId', ledger.rows.every((r) => r.sessionId === null && r.taskId === null));
ok('终局无残留 pending', !existsSync(join(roomDir, 'manual', 'pending.json')));
ok('终局无残留 action', !existsSync(join(roomDir, 'manual', 'action.json')));

rmSync(root, { recursive: true, force: true });
console.log(`\n${failed ? 'FAIL' : 'PASS'} ${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
