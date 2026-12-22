/**
 * 无调试口成员席：真人通过 pending/action 文件读题、发言。
 *
 * 这里不打 CDP、不打 workbench，直接验证文件协议、并发旧轮拒绝和 turns 记账。
 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualAgent, JsonlTurnLedger } from '../src/room/index.mjs';
import { readManualPending, submitManualSpeak } from '../src/panel/server.mjs';

let pass = 0;
let fail = 0;
const failures = [];
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(10);
  }
  return false;
};
const throws = (name, fn, contains) => {
  try { fn(); ok(name, false, '没有抛错'); }
  catch (error) { ok(name, String(error.message).includes(contains), error.message); }
};

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-manual-'));
const ROOM = join(TMP, 'room');
mkdirSync(ROOM, { recursive: true });

console.log('\n[1] ManualAgent：题面落盘 → 等待 → 提交 → 返回 speak');
{
  const ledger = new JsonlTurnLedger(ROOM);
  const agent = new ManualAgent({ id: '本人', roomDir: ROOM, ledger, pollMs: 10, now: () => 123 });
  const pending = agent.act({
    prompt: '【你是谁】名字：本人\n【当前任务】轮到你说',
    view: { room: { id: 'r1', round: 2, phase: 'discussion' } },
  });
  ok('pending.json 已落盘', await until(() => existsSync(join(ROOM, 'manual', 'pending.json'))));
  const p = JSON.parse(readFileSync(join(ROOM, 'manual', 'pending.json'), 'utf8'));
  ok('题面完整', p.prompt.includes('轮到你说'));
  ok('带 actorId', p.actorId === '本人');
  ok('带 actionId', typeof p.actionId === 'string' && p.actionId.length > 10);
  ok('公开 pending 不含 driverId', !('driverId' in p));

  // 旧轮的 actionId 不能推进本轮
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  writeFileSync(join(ROOM, 'manual', 'action.json'), JSON.stringify({
    actionId: 'stale-id', actorId: '本人', content: '不该生效',
  }), 'utf8');
  await sleep(60);
  ok('旧 actionId 被忽略，仍在等待', settled === false);

  writeFileSync(join(ROOM, 'manual', 'action.json'), JSON.stringify({
    actionId: p.actionId, actorId: '本人', content: '这是我本人写的发言。',
  }), 'utf8');
  const action = await pending;
  ok('返回 speak', action.action === 'speak');
  ok('内容来自本人', action.content === '这是我本人写的发言。');
  ok('pending 已清理', !existsSync(join(ROOM, 'manual', 'pending.json')));
  ok('action 已清理', !existsSync(join(ROOM, 'manual', 'action.json')));

  const turn = JSON.parse(readFileSync(join(ROOM, 'turns.jsonl'), 'utf8').trim());
  ok('turns 记了 manual 驱动', turn.driverId === 'manual');
  ok('turns 没有伪造 sessionId', turn.sessionId === null);
  ok('turns 记了发言类型', turn.actionType === 'speak');
}

console.log('\n[1b] 超时必须清掉题面，不能把私密 prompt 留在盘上');
{
  const room2 = join(TMP, 'room-timeout');
  mkdirSync(room2, { recursive: true });
  const agent = new ManualAgent({ id: '本人', roomDir: room2, pollMs: 5, timeoutMs: 30 });
  const pending = agent.act({ prompt: '私密题面', view: { room: { id: 'r2', round: 1, phase: 'discussion' } } });
  ok('超时前 pending 已落盘', await until(() => existsSync(join(room2, 'manual', 'pending.json'))));
  let caught = null;
  try { await pending; } catch (error) { caught = error; }
  ok('超时抛 manual_timeout', caught?.code === 'manual_timeout');
  ok('超时后 pending 已清理', !existsSync(join(room2, 'manual', 'pending.json')));
}

console.log('\n[2] 面板读题 / 提交：只接受当前轮，不暴露 driverId');{
  const root = join(TMP, 'sessions');
  const dir = join(root, 'rooms', 'room-manual');
  mkdirSync(join(dir, 'manual'), { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    id: 'room-manual', topic: '手动席测试', rulesetId: 'roundtable', createdAt: 1,
    participants: [{ id: '本人', name: '本人', seat: 1, persona: '本人', driverId: 'manual' }],
  }), 'utf8');
  writeFileSync(join(dir, 'manual', 'pending.json'), JSON.stringify({
    actionId: 'a1', actorId: '本人', round: 1, phase: 'discussion', prompt: '请发言', createdAt: 2,
  }), 'utf8');

  const read = readManualPending(root, 'room-manual');
  ok('读到 pending', read.pending?.actionId === 'a1');
  ok('题面为原文', read.pending?.prompt === '请发言');
  ok('读题不含 driverId', !JSON.stringify(read).includes('driverId'));

  const good = submitManualSpeak(root, {
    roomId: 'room-manual', actorId: '本人', actionId: 'a1', content: '本人发言',
  });
  ok('提交成功', good.ok === true);
  const action = JSON.parse(readFileSync(join(dir, 'manual', 'action.json'), 'utf8'));
  ok('action 带当前轮 id', action.actionId === 'a1');
  ok('action 内容正确', action.content === '本人发言');

  throws('旧轮 actionId 被拒', () => submitManualSpeak(root, {
    roomId: 'room-manual', actorId: '本人', actionId: 'a0', content: '旧',
  }), '当前这一轮');
  throws('空内容被拒', () => submitManualSpeak(root, {
    roomId: 'room-manual', actorId: '本人', actionId: 'a1', content: '   ',
  }), '不能为空');
  throws('路径穿越被拒', () => readManualPending(root, '../room-manual'), '非法房间 id');
}

console.log(`\nPASS ${pass} 项通过，${fail} 项失败`);
if (fail) {
  console.error('失败项：', failures.join('、'));
  process.exit(1);
}
rmSync(TMP, { recursive: true, force: true });
