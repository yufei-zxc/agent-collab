#!/usr/bin/env node
/**
 * 直聊（direct）规则集验收。
 *
 * 这条形式是给「不想开圆桌、只想快速对齐」的会用的，所以只测真正会出错的地方：
 *  - 人数与遍数的边界拒绝；
 *  - 座位顺序发言、每人每遍只说一次、不许抢话（没有主席这条开口）；
 *  - 一遍说完自动进下一遍，最后一遍说完必须真的结束（endedReason=directComplete）；
 *  - 合法动作之外的 action 被拒且状态不变；
 *  - 公开视角不泄露 internal；回放两次状态一致；
 *  - runner 端到端跑完，turn 数 = 人数 × 遍数。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RoomRunner, ScriptedAgent, direct, seededRandom,
  createRoom, submitAction, replay, viewFor, buildPrompt,
} from '../src/room/index.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
}
function throws(name, fn, match = null) {
  try { fn(); ok(name, false, '没有抛错'); }
  catch (e) { ok(name, !match || String(e.message).includes(match), `实际：${e.message}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'room-direct-'));
const seats = (n) => Array.from({ length: n }, (_, i) => ({
  id: `p${i + 1}`,
  name: `成员${i + 1}`,
  seat: i + 1,
  persona: '',
}));

function newRoom({ n = 2, passes = 1, config = {}, participants = null, roomId = 'dr' } = {}) {
  return createRoom({
    ruleset: direct,
    topic: '直聊验收',
    participants: participants ?? seats(n),
    config: { passes, ...config },
    random: seededRandom(1),
    now: 1000,
    roomId,
  });
}

console.log('\n[1] 建房：pending 落在座位第一位，阶段是 talk');
{
  const room = newRoom({ n: 3 });
  eq('房间 id', room.state.id, 'dr');
  eq('规则集', room.state.rulesetId, 'direct');
  eq('阶段', room.state.phase, 'talk');
  eq('第 1 遍', room.state.round, 1);
  eq('第一位轮次', room.state.pending?.actorId, 'p1');
  eq('动作类型', room.state.pending?.actionType, 'speak');
  eq('配置回写遍数', room.state.config?.passes, 1);
}

console.log('\n[2] 座位号决定发言顺序（乱序入座也按 seat 排）');
{
  const room = newRoom({
    participants: [
      { id: 'p3', name: '三', seat: 3 },
      { id: 'p1', name: '一', seat: 1 },
      { id: 'p2', name: '二', seat: 2 },
    ],
  });
  eq('首位是 seat=1', room.state.pending?.actorId, 'p1');
}

console.log('\n[3] 边界：人数 1 人 / 7 人、遍数 0 / 4 都要拒绝');
{
  throws('1 人建不了直聊', () => newRoom({ n: 1 }), '2–6');
  throws('7 人建不了直聊', () => newRoom({ n: 7 }), '2–6');
  throws('遍数 0 被拒', () => newRoom({ passes: 0 }), '1–3');
  throws('遍数 4 被拒', () => newRoom({ passes: 4 }), '1–3');
}

console.log('\n[4] 一人一段：说完一位才轮到下一位');
{
  const room = newRoom({ n: 3 });
  const r1 = submitAction(room.state, direct, 'p1', { action: 'speak', content: '我的一句' }, { now: 1001, seq: room.events.length + 1 });
  ok('p1 发言被接受', r1.ok);
  eq('轮到 p2', r1.state.pending?.actorId, 'p2');
  const again = submitAction(r1.state, direct, 'p1', { action: 'speak', content: '再说一句' }, { now: 1002, seq: r1.nextSeq });
  ok('同一遍不能重复发言', !again.ok, again.error);
  eq('被拒也不改 pending', again.state.pending?.actorId, 'p2');
}

console.log('\n[5] 没有主席：抢话直接拒，且不留任何发言事件');
{
  const room = newRoom({ n: 2 });
  const before = room.state.events.length;
  const r = submitAction(room.state, direct, 'p2', { action: 'speak', content: '我先说' }, { now: 1001, seq: before + 1 });
  ok('抢话被拒', !r.ok, r.error);
  eq('只多一条 action.rejected', r.events.map((e) => e.type), ['action.rejected']);
  eq('pending 没被别人顶掉', r.state.pending?.actorId, 'p1');
}

console.log('\n[6] 只认 speak：vote / 空内容 / 非对象都拒');
{
  const room = newRoom({ n: 2 });
  const seq = room.events.length + 1;
  ok('vote 被拒', !submitAction(room.state, direct, 'p1', { action: 'vote', targetId: 'p2' }, { now: 1, seq }).ok);
  ok('空 content 被拒', !submitAction(room.state, direct, 'p1', { action: 'speak', content: '   ' }, { now: 1, seq }).ok);
  ok('非对象被拒', !submitAction(room.state, direct, 'p1', null, { now: 1, seq }).ok);
}

console.log('\n[7] 一遍说完就进下一遍；最后一遍说完必须结束');
{
  const room = newRoom({ n: 2, passes: 2 });
  const r1 = submitAction(room.state, direct, 'p1', { action: 'speak', content: 'A1' }, { now: 1, seq: room.events.length + 1 });
  const r2 = submitAction(r1.state, direct, 'p2', { action: 'speak', content: 'B1' }, { now: 2, seq: r1.nextSeq });
  eq('第 1 遍结束后进入第 2 遍', r2.state.round, 2);
  eq('第 2 遍阶段', r2.state.phase, 'talk');
  eq('第 2 遍又从第一位开始', r2.state.pending?.actorId, 'p1');
  const r3 = submitAction(r2.state, direct, 'p1', { action: 'speak', content: 'A2' }, { now: 3, seq: r2.nextSeq });
  const r4 = submitAction(r3.state, direct, 'p2', { action: 'speak', content: 'B2' }, { now: 4, seq: r3.nextSeq });
  eq('两遍说完状态是 ended', r4.state.status, 'ended');
  eq('结束原因', r4.state.endedReason, 'directComplete');
  eq('结束后没有 pending', r4.state.pending, null);
  ok('有 game.ended 事件', r4.events.some((e) => e.type === 'game.ended'));
}

console.log('\n[8] 公开视角：不带 internal、带 passes、prompt 里有「直聊」');
{
  const room = newRoom({ n: 2, passes: 2 });
  const view = viewFor(room.state, direct, 'p1');
  const json = JSON.stringify(view);
  ok('公开视角不含 internal', !json.includes('"internal"'), 'JSON 里搜到了 internal');
  eq('公开 config 带遍数', view.room.config?.passes, 2);
  ok('privateBrief 说明无身份', String(view.private?.roleId) === 'participant');
  const prompt = buildPrompt(view, direct);
  ok('prompt 提到直聊', prompt.includes('直聊'));
  ok('prompt 带 speak 形状', prompt.includes('"action":"speak"'));
  ok('prompt 提到第 1/2 遍', prompt.includes('共 2 遍'));
}

console.log('\n[9] 回放一致：同一事件流两次归约结果相同');
{
  const room = newRoom({ n: 3, passes: 2 });
  let state = room.state;
  let seq = room.events.length + 1;
  for (const id of ['p1', 'p2', 'p3']) {
    const r = submitAction(state, direct, id, { action: 'speak', content: `${id}-1` }, { now: seq, seq });
    state = r.state; seq = r.nextSeq;
  }
  const replayed = replay(state.events, direct);
  eq('回放状态一致', JSON.stringify(replayed), JSON.stringify(state));
}

console.log('\n[10] runner 端到端：turn 数 = 人数 × 遍数');
{
  const roomId = 'dr-e2e';
  const participants = seats(3);
  const agents = new Map(participants.map((p) => [p.id, new ScriptedAgent({
    id: p.id,
    script: [
      { action: 'speak', content: `${p.id} 第一遍` },
      { action: 'speak', content: `${p.id} 第二遍` },
    ],
  })]));
  const runner = new RoomRunner({
    ruleset: direct,
    agents,
    clock: () => 2000,
    random: seededRandom(2),
    roomId,
  });
  runner.start({ topic: '端到端', participants, config: { passes: 2 } });
  const result = await runner.run({ maxSteps: 20 });
  eq('房间跑完', runner.state.status, 'ended');
  eq('结束原因', runner.state.endedReason, 'directComplete');
  eq('发言条数 = 3 人 × 2 遍', runner.state.events.filter((e) => e.type === 'speech').length, 6);
  ok('没有撞步数上限', result?.steps === 6, `steps=${result?.steps}`);
}

console.log(`\n${fail === 0 ? 'PASS 全部通过' : 'FAIL 有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
process.exit(fail ? 1 : 0);
