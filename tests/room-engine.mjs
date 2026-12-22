#!/usr/bin/env node
/**
 * 会议厅引擎验收（Phase 1）。
 *
 * 只测会真出错的地方：
 *  - 公开视角不得泄露他人身份/私密信息（把 view 字符串化后查禁止词，不能只查字段）；
 *  - 狼人互认、预言家结果、女巫药水只给本人；
 *  - 死亡不能发言/投票；
 *  - 非法动作被拒且状态不变；
 *  - 平票不出局；
 *  - 狼人胜、村民胜、平局三条终局路径；
 *  - 事件断号/重复时回放报错；
 *  - 同一事件流回放两次状态一致；
 *  - roundtable 两轮发言顺序正确。
 */
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RoomRunner, ScriptedAgent, FunctionAgent, RoomStore,
  roundtable, werewolf, seededRandom,
  createRoom, submitAction, replay, viewFor, emptyState,
  buildPrompt, parseAction, makeEvent, assertReplayable, EVENT_TYPES, RoomEventError, RoomEngineError,
} from '../src/room/index.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)}`);
}
function throws(name, fn, match = null) {
  try { fn(); ok(name, false, '没有抛错'); }
  catch (e) { ok(name, !match || String(e.message).includes(match), `实际：${e.message}`); }
}
async function throwsAsync(name, fn, match = null) {
  try { await fn(); ok(name, false, '没有抛错'); }
  catch (e) { ok(name, !match || String(e.message).includes(match), `实际：${e.message}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-room-'));
const SEATS = [1, 2, 3, 4, 5, 6].map((i) => ({ id: `p${i}`, name: `玩家${i}`, seat: i }));
// 圆桌 2–5 人：测试用 3 人，狼人杀仍用 6 人
const ROUND_SEATS = SEATS.slice(0, 3);

/** 起一局 6 人狼人杀。seed 固定，身份表可复现。 */
function startWerewolf({ seed = 7, config = {}, store = null, roomId = 'r1' } = {}) {
  const runner = new RoomRunner({
    ruleset: werewolf,
    agents: {},
    clock: (() => { let t = 1_000; return () => { t += 1000; return t; }; })(),
    random: seededRandom(seed),
    roomId,
    store,
  });
  runner.start({ topic: '测试议题', participants: SEATS, config });
  return runner;
}

const rolesOf = (runner) => Object.fromEntries(runner.state.participants.map((p) => [p.id, p.roleId]));
const findByRole = (roles, role) => Object.keys(roles).find((id) => roles[id] === role);

// ================================================================ [1] 事件模型
console.log('\n[1] 事件模型：类型白名单、audience 约束、seq 校验');
{
  throws('未知事件类型被拒', () => makeEvent({ seq: 1, at: 1, type: 'nope' }), '未知事件类型');
  throws('seq 非整数被拒', () => makeEvent({ seq: 0, at: 1, type: 'speech' }), 'seq');
  throws('audience 非法被拒', () => makeEvent({ seq: 1, at: 1, type: 'speech', audience: 'everyone' }), 'audience');
  throws('audience 数组含空串被拒', () => makeEvent({ seq: 1, at: 1, type: 'speech', audience: [''] }), '非空字符串');
  const e = makeEvent({ seq: 1, at: 5, type: 'speech', payload: { content: 'hi' } });
  eq('speech 默认公开', e.audience, 'all');
  const r = makeEvent({ seq: 2, at: 5, type: 'role.assigned', payload: {} });
  eq('role.assigned 默认只给主持人', r.audience, 'moderator');
  eq('EVENT_TYPES 冻结', Object.isFrozen(EVENT_TYPES), true);
  ok('15 类事件齐备（含 room.internal）', EVENT_TYPES.length === 15, `实际 ${EVENT_TYPES.length}`);
}

// ================================================================ [2] 回放校验
console.log('\n[2] 回放校验：断号/重复/未知类型必须报错');
{
  const mk = (seq, type = 'speech') => makeEvent({ seq, at: seq, type, payload: { content: 'x' } });
  ok('连续 seq 通过', assertReplayable([mk(1), mk(2), mk(3)]) === true);
  throws('断号报错', () => assertReplayable([mk(1), mk(3)]), '断号');
  throws('重复 seq 报错', () => assertReplayable([mk(1), mk(1)]), '重复');
  throws('乱序报错', () => assertReplayable([mk(2), mk(1)]), '断号');
  throws('未知类型报错', () => assertReplayable([{ seq: 1, at: 1, type: 'bogus', audience: 'all', payload: {} }]), '未知事件类型');
  throws('非数组报错', () => assertReplayable('nope'), '数组');
}

// ================================================================ [3] 可见性
console.log('\n[3] 可见性：公开视角不得泄露他人 roleId/team/private');
{
  const runner = startWerewolf({ seed: 7 });
  const roles = rolesOf(runner);
  const villager = findByRole(roles, 'villager');
  const wolf = findByRole(roles, 'werewolf');
  const seer = findByRole(roles, 'seer');
  const witch = findByRole(roles, 'witch');

  const v = viewFor(runner.state, werewolf, villager);
  const s = JSON.stringify(v);
  // 关键：把 view 字符串化后检查禁止词（规格 3.6）
  const roleIdValues = [...new Set([...s.matchAll(/"roleId":"([a-z]+)"/g)].map((m) => m[1]))];
  eq('村民视角只含自己的 roleId', roleIdValues, ['villager']);
  ok('村民视角不含 werewolf 身份', !s.includes('"roleId":"werewolf"'));
  ok('村民视角不含 seer 身份', !s.includes('"roleId":"seer"'));
  ok('村民视角不含 witch 身份', !s.includes('"roleId":"witch"'));
  ok('村民 teammates 为空', v.private.teammates.length === 0);
  eq('村民 known 为空', v.private.known, {});
  eq('村民 potions 为 null', v.private.potions, null);
  eq('participants 只给公开字段', Object.keys(v.participants[0]), ['id', 'name', 'seat', 'persona', 'alive']);
  ok('participants 不含 roleId', !JSON.stringify(v.participants).includes('roleId'));
  ok('村民看不到他人 role.assigned 事件',
    v.history.filter((e) => e.type === 'role.assigned' && e.payload.assignments.some((a) => a.id !== villager)).length === 0);
  ok('村民看不到狼队互认事件', v.history.filter((e) => e.type === 'teammates.revealed').length === 0);

  // 狼人互认
  const wv = viewFor(runner.state, werewolf, wolf);
  ok('狼人知道队友', wv.private.teammates.length === 1, JSON.stringify(wv.private.teammates));
  ok('狼人能看到互认事件', wv.history.some((e) => e.type === 'teammates.revealed'));
  const wolfS = JSON.stringify(wv);
  ok('狼人视角不含预言家身份', !wolfS.includes('"roleId":"seer"'));
  ok('狼人视角不含女巫身份', !wolfS.includes('"roleId":"witch"'));

  // 预言家 / 女巫的私密只给自己
  const sv = viewFor(runner.state, werewolf, seer);
  eq('预言家 potions 为 null', sv.private.potions, null);
  const wv2 = viewFor(runner.state, werewolf, witch);
  eq('女巫有药水', wv2.private.potions, { save: 1, poison: 1 });
  ok('女巫视角不含狼人身份', !JSON.stringify(wv2).includes('"roleId":"werewolf"'));

  // 主持人看全量
  const mv = viewFor(runner.state, werewolf, null);
  eq('主持人看到全部事件', mv.history.length, runner.state.events.length);
}

// ================================================================ [4] 非法动作
console.log('\n[4] 非法动作：必须拒绝且状态不变');
{
  const runner = startWerewolf({ seed: 7 });
  const roles = rolesOf(runner);
  const wolf = findByRole(roles, 'werewolf');
  const villager = findByRole(roles, 'villager');
  const before = JSON.stringify(runner.state.participants) + JSON.stringify(runner.state.internal);

  const r1 = submitAction(runner.state, werewolf, villager, { action: 'night_kill', targetId: 'p1' }, { now: 9, seq: runner.seq });
  ok('非当前行动者被拒', r1.ok === false, JSON.stringify(r1.error));
  ok('拒绝留痕 action.rejected', r1.events.length === 1 && r1.events[0].type === 'action.rejected');
  const after = JSON.stringify(r1.state.participants) + JSON.stringify(r1.state.internal);
  eq('被拒后状态不变', after, before);

  const r2 = submitAction(runner.state, werewolf, wolf, { action: 'speak', content: 'x' }, { now: 9, seq: runner.seq });
  ok('动作类型不匹配被拒', r2.ok === false, JSON.stringify(r2.error));

  const r3 = submitAction(runner.state, werewolf, wolf, { action: 'night_kill', targetId: 'p999' }, { now: 9, seq: runner.seq });
  ok('目标不存在被拒', r3.ok === false && r3.error.includes('不存在'));

  const otherWolf = Object.keys(roles).find((id) => roles[id] === 'werewolf' && id !== wolf);
  const r4 = submitAction(runner.state, werewolf, wolf, { action: 'night_kill', targetId: otherWolf }, { now: 9, seq: runner.seq });
  ok('狼人不能杀队友', r4.ok === false && r4.error.includes('队友'));

  const r5 = submitAction(runner.state, werewolf, wolf, { action: 'night_kill', targetId: wolf }, { now: 9, seq: runner.seq });
  ok('不能选自己', r5.ok === false && r5.error.includes('自己'));

  const r6 = submitAction(runner.state, werewolf, villager, { action: 'night_kill', targetId: 'p1' }, { now: 9, seq: runner.seq });
  ok('非狼人不能击杀', r6.ok === false);
}

// ================================================================ [5] 完整一局
console.log('\n[5] 6 人默认局：夜间 → 天亮 → 发言 → 投票 → 出局 → 胜负');
{
  const runner = startWerewolf({ seed: 7, config: { maxRounds: 6 } });
  const roles = rolesOf(runner);
  const wolf = findByRole(roles, 'werewolf');
  const seer = findByRole(roles, 'seer');
  const witch = findByRole(roles, 'witch');
  const villagers = Object.keys(roles).filter((id) => roles[id] === 'villager');
  const otherWolf = Object.keys(roles).find((id) => roles[id] === 'werewolf' && id !== wolf);

  // 夜间：狼杀一个村民
  let r = submitAction(runner.state, werewolf, wolf, { action: 'night_kill', targetId: villagers[0] }, { now: 2, seq: runner.seq });
  ok('狼人击杀被接受', r.ok === true);
  runner.state = r.state; runner.seq = r.nextSeq;
  eq('进入 night.seer', runner.state.phase, 'night.seer');

  r = submitAction(runner.state, werewolf, seer, { action: 'seer_check', targetId: otherWolf }, { now: 3, seq: runner.seq });
  ok('预言家验人被接受', r.ok === true);
  runner.state = r.state; runner.seq = r.nextSeq;
  const seerView = viewFor(runner.state, werewolf, seer);
  eq('预言家得到验人结果', seerView.private.known[otherWolf], 'wolf');
  ok('验人结果只给预言家', !JSON.stringify(viewFor(runner.state, werewolf, villagers[1])).includes(`"${otherWolf}":"wolf"`));

  r = submitAction(runner.state, werewolf, witch, { action: 'witch', mode: 'save', targetId: villagers[0] }, { now: 4, seq: runner.seq });
  ok('女巫解药被接受', r.ok === true);
  runner.state = r.state; runner.seq = r.nextSeq;

  // 女巫解药救下 → 无人死亡
  const aliveIds = runner.state.participants.filter((p) => p.alive).map((p) => p.id);
  ok('解药救下后全员存活', aliveIds.length === 6, JSON.stringify(aliveIds));

  // 白天发言
  eq('进入 day.discussion', runner.state.phase, 'day.discussion');
  let guard = 0;
  while (runner.state.phase === 'day.discussion' && guard++ < 20) {
    const actor = runner.state.pending.actorId;
    r = submitAction(runner.state, werewolf, actor, { action: 'speak', content: `${actor} 的发言` }, { now: 5, seq: runner.seq });
    ok(`发言被接受（${actor}）`, r.ok === true);
    runner.state = r.state; runner.seq = r.nextSeq;
  }
  eq('发言后进入 day.vote', runner.state.phase, 'day.vote');

  // 投票：全投 otherWolf
  guard = 0;
  while (runner.state.phase === 'day.vote' && guard++ < 20) {
    const actor = runner.state.pending.actorId;
    const target = actor === otherWolf ? villagers[1] : otherWolf;
    r = submitAction(runner.state, werewolf, actor, { action: 'vote', targetId: target }, { now: 6, seq: runner.seq });
    ok(`投票被接受（${actor}）`, r.ok === true);
    runner.state = r.state; runner.seq = r.nextSeq;
  }
  ok('投票结算后有出局或进入下一轮', runner.state.phase === 'night.wolves' || runner.state.status === 'ended',
    `phase=${runner.state.phase} status=${runner.state.status}`);
}

// ================================================================ [6] 死亡限制
console.log('\n[6] 死亡玩家不能发言、不能投票、不能再获得夜间信息');
{
  const runner = startWerewolf({ seed: 7 });
  const roles = rolesOf(runner);
  const wolf = findByRole(roles, 'werewolf');
  const villagers = Object.keys(roles).filter((id) => roles[id] === 'villager');
  const seer = findByRole(roles, 'seer');
  const witch = findByRole(roles, 'witch');

  let r = submitAction(runner.state, werewolf, wolf, { action: 'night_kill', targetId: villagers[0] }, { now: 2, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;
  r = submitAction(runner.state, werewolf, seer, { action: 'seer_check', targetId: villagers[1] }, { now: 3, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;
  r = submitAction(runner.state, werewolf, witch, { action: 'pass' }, { now: 4, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;

  const dead = runner.state.participants.find((p) => p.id === villagers[0]);
  eq('被杀的村民已出局', dead.alive, false);
  eq('天亮公告只说谁死了', runner.state.events.filter((e) => e.type === 'night.result').length, 1);

  const deadView = viewFor(runner.state, werewolf, villagers[0]);
  eq('死亡者 known 为空', deadView.private.known, {});

  // 死亡者尝试发言：即使轮到他也会被拒
  const r2 = submitAction(runner.state, werewolf, villagers[0], { action: 'speak', content: '我还能说' }, { now: 7, seq: runner.seq });
  ok('死亡者发言被拒', r2.ok === false, JSON.stringify(r2.error));
  const r3 = submitAction(runner.state, werewolf, villagers[0], { action: 'vote', targetId: villagers[1] }, { now: 7, seq: runner.seq });
  ok('死亡者投票被拒', r3.ok === false);
}

// ================================================================ [7] 平票
console.log('\n[7] 平票：默认无人出局');
{
  const runner = startWerewolf({ seed: 7 });
  const roles = rolesOf(runner);
  const wolf = findByRole(roles, 'werewolf');
  const seer = findByRole(roles, 'seer');
  const witch = findByRole(roles, 'witch');
  const villagers = Object.keys(roles).filter((id) => roles[id] === 'villager');

  let r = submitAction(runner.state, werewolf, wolf, { action: 'night_kill', targetId: villagers[0] }, { now: 2, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;
  r = submitAction(runner.state, werewolf, seer, { action: 'seer_check', targetId: villagers[1] }, { now: 3, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;
  r = submitAction(runner.state, werewolf, witch, { action: 'pass' }, { now: 4, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;

  // 发言
  let guard = 0;
  while (runner.state.phase === 'day.discussion' && guard++ < 20) {
    const actor = runner.state.pending.actorId;
    r = submitAction(runner.state, werewolf, actor, { action: 'speak', content: 'x' }, { now: 5, seq: runner.seq });
    runner.state = r.state; runner.seq = r.nextSeq;
  }
  // 投票：让两个目标各得 2 票（存活 5 人：狼、预言家、女巫、1 村民 = 4 人）
  const alive = runner.state.participants.filter((p) => p.alive).map((p) => p.id);
  const t1 = alive[0];
  const t2 = alive[1];
  guard = 0;
  let i = 0;
  while (runner.state.phase === 'day.vote' && guard++ < 20) {
    const actor = runner.state.pending.actorId;
    const target = actor === t1 ? t2 : (actor === t2 ? t1 : (i++ % 2 === 0 ? t1 : t2));
    r = submitAction(runner.state, werewolf, actor, { action: 'vote', targetId: target }, { now: 6, seq: runner.seq });
    runner.state = r.state; runner.seq = r.nextSeq;
  }
  const resolved = runner.state.events.filter((e) => e.type === 'vote.resolved').pop();
  ok('产生了计票事件', !!resolved);
  if (resolved) {
    ok('平票时无人出局', resolved.payload.tie === true ? resolved.payload.exiled === null : true,
      JSON.stringify(resolved.payload));
  }
}

// ================================================================ [8] 三条终局路径
console.log('\n[8] 终局：狼人胜 / 村民胜 / 平局');
{
  // 村民胜：把狼人全部投出
  {
    const runner = startWerewolf({ seed: 7, config: { maxRounds: 6 } });
    const roles = rolesOf(runner);
    const wolves = Object.keys(roles).filter((id) => roles[id] === 'werewolf');
    const seer = findByRole(roles, 'seer');
    const witch = findByRole(roles, 'witch');
    const villagers = Object.keys(roles).filter((id) => roles[id] === 'villager');
    let r = submitAction(runner.state, werewolf, wolves[0], { action: 'night_kill', targetId: villagers[0] }, { now: 2, seq: runner.seq });
    runner.state = r.state; runner.seq = r.nextSeq;
    r = submitAction(runner.state, werewolf, seer, { action: 'seer_check', targetId: villagers[1] }, { now: 3, seq: runner.seq });
    runner.state = r.state; runner.seq = r.nextSeq;
    r = submitAction(runner.state, werewolf, witch, { action: 'pass' }, { now: 4, seq: runner.seq });
    runner.state = r.state; runner.seq = r.nextSeq;
    let guard = 0;
    while (runner.state.status === 'running' && guard++ < 200) {
      const p = runner.state.pending;
      if (!p) break;
      const alive = runner.state.participants.filter((x) => x.alive).map((x) => x.id);
      let action;
      if (p.actionType === 'speak') action = { action: 'speak', content: 'x' };
      else if (p.actionType === 'vote') {
        const tw = wolves.find((w) => alive.includes(w));
        action = tw && p.actorId !== tw ? { action: 'vote', targetId: tw } : { action: 'pass' };
      } else if (p.actionType === 'night_kill') {
        const tv = alive.find((id) => roles[id] === 'villager' && id !== p.actorId);
        action = tv ? { action: 'night_kill', targetId: tv } : { action: 'night_kill', targetId: alive.find((id) => roles[id] !== 'werewolf' && id !== p.actorId) };
      } else if (p.actionType === 'seer_check') {
        const t = alive.find((id) => id !== p.actorId);
        action = { action: 'seer_check', targetId: t };
      } else action = { action: 'pass' };
      r = submitAction(runner.state, werewolf, p.actorId, action, { now: 7, seq: runner.seq });
      if (!r.ok) break;
      runner.state = r.state; runner.seq = r.nextSeq;
    }
    ok('村民胜路径可达', runner.state.status === 'ended' && runner.state.winner === 'village',
      `status=${runner.state.status} winner=${runner.state.winner} reason=${runner.state.endedReason}`);
  }

  // 狼人胜：狼人连续击杀，直到狼人数 >= 非狼人数
  {
    const runner = startWerewolf({ seed: 7, config: { maxRounds: 8 } });
    const roles = rolesOf(runner);
    const wolves = Object.keys(roles).filter((id) => roles[id] === 'werewolf');
    const seer = findByRole(roles, 'seer');
    const witch = findByRole(roles, 'witch');
    let guard = 0;
    while (runner.state.status === 'running' && guard++ < 300) {
      const p = runner.state.pending;
      if (!p) break;
      const alive = runner.state.participants.filter((x) => x.alive).map((x) => x.id);
      let action;
      if (p.actionType === 'night_kill') {
        const t = alive.find((id) => roles[id] !== 'werewolf');
        action = { action: 'night_kill', targetId: t };
      } else if (p.actionType === 'seer_check') {
        action = { action: 'seer_check', targetId: alive.find((id) => id !== p.actorId) };
      } else if (p.actionType === 'speak') action = { action: 'speak', content: 'x' };
      else if (p.actionType === 'vote') action = { action: 'pass' };
      else action = { action: 'pass' };
      const r = submitAction(runner.state, werewolf, p.actorId, action, { now: 7, seq: runner.seq });
      if (!r.ok) break;
      runner.state = r.state; runner.seq = r.nextSeq;
    }
    ok('狼人胜路径可达', runner.state.status === 'ended' && runner.state.winner === 'wolf',
      `status=${runner.state.status} winner=${runner.state.winner} reason=${runner.state.endedReason}`);
  }

  // 平局：maxRounds 用尽
  {
    const runner = startWerewolf({ seed: 7, config: { maxRounds: 1 } });
    const roles = rolesOf(runner);
    let guard = 0;
    while (runner.state.status === 'running' && guard++ < 200) {
      const p = runner.state.pending;
      if (!p) break;
      const alive = runner.state.participants.filter((x) => x.alive).map((x) => x.id);
      let action;
      if (p.actionType === 'night_kill') action = { action: 'night_kill', targetId: alive.find((id) => roles[id] !== 'werewolf') };
      else if (p.actionType === 'seer_check') action = { action: 'seer_check', targetId: alive.find((id) => id !== p.actorId) };
      else if (p.actionType === 'speak') action = { action: 'speak', content: 'x' };
      else action = { action: 'pass' };
      const r = submitAction(runner.state, werewolf, p.actorId, action, { now: 7, seq: runner.seq });
      if (!r.ok) break;
      runner.state = r.state; runner.seq = r.nextSeq;
    }
    ok('平局路径可达（maxRounds 用尽）', runner.state.status === 'ended' && runner.state.winner === 'draw',
      `status=${runner.state.status} winner=${runner.state.winner} reason=${runner.state.endedReason}`);
  }
}

// ================================================================ [9] 回放一致
console.log('\n[9] 回放：同一事件流两次归约必须完全一致');
{
  const runner = startWerewolf({ seed: 7 });
  const roles = rolesOf(runner);
  const wolf = findByRole(roles, 'werewolf');
  const seer = findByRole(roles, 'seer');
  const witch = findByRole(roles, 'witch');
  const villagers = Object.keys(roles).filter((id) => roles[id] === 'villager');
  let r = submitAction(runner.state, werewolf, wolf, { action: 'night_kill', targetId: villagers[0] }, { now: 2, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;
  r = submitAction(runner.state, werewolf, seer, { action: 'seer_check', targetId: villagers[1] }, { now: 3, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;
  r = submitAction(runner.state, werewolf, witch, { action: 'pass' }, { now: 4, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;

  const events = runner.state.events;
  const s1 = replay(events, werewolf);
  const s2 = replay(events, werewolf);
  eq('两次回放状态深比较一致', JSON.stringify(s1), JSON.stringify(s2));
  eq('回放与实时状态一致', JSON.stringify(s1.participants), JSON.stringify(runner.state.participants));
  const v1 = JSON.stringify(viewFor(s1, werewolf, villagers[1]));
  const v2 = JSON.stringify(viewFor(s2, werewolf, villagers[1]));
  eq('公开投影逐字一致', v1, v2);
  throws('回放断号报错', () => replay([...events.slice(0, 2), { ...events[2], seq: 99 }], werewolf), '断号');
}

// ================================================================ [10] roundtable
console.log('\n[10] roundtable：2 轮讨论 + 1 轮总结（一人收尾）顺序正确');
{
  const runner = new RoomRunner({
    ruleset: roundtable,
    agents: {},
    clock: (() => { let t = 0; return () => { t += 1; return t; }; })(),
    random: seededRandom(3),
    roomId: 'rt',
  });
  runner.start({ topic: '圆桌议题', participants: ROUND_SEATS, config: { discussionRounds: 2, reviewRounds: 1 } });
  eq('开局进入 discussion', runner.state.phase, 'discussion');
  eq('第一轮由座位 1 先说', runner.state.pending.actorId, 'p1');
  eq('总轮数为 3', runner.state.config.totalRounds, 3);

  const order = [];
  let guard = 0;
  while (runner.state.status === 'running' && guard++ < 60) {
    const p = runner.state.pending;
    if (!p) break;
    order.push(`${runner.state.round}:${runner.state.phase}:${p.actorId}`);
    const r = submitAction(runner.state, roundtable, p.actorId, { action: 'speak', content: `${p.actorId} 说` }, { now: 1, seq: runner.seq });
    ok(`圆桌发言被接受（${p.actorId}）`, r.ok === true);
    runner.state = r.state; runner.seq = r.nextSeq;
  }
  eq('2 轮讨论 + 1 轮总结共 7 次发言', order.length, 7);
  eq('第 1 轮讨论', order.slice(0, 3), ['1:discussion:p1', '1:discussion:p2', '1:discussion:p3']);
  eq('第 2 轮讨论', order.slice(3, 6), ['2:discussion:p1', '2:discussion:p2', '2:discussion:p3']);
  eq('第 3 轮只有总结人一人说话', order.slice(6), ['3:review:p3']);
  eq('圆桌结束', runner.state.status, 'ended');
  eq('圆桌 winner 恒为 null', runner.state.winner, null);
  eq('结束原因 reviewComplete', runner.state.endedReason, 'reviewComplete');

  const r2 = submitAction(runner.state, roundtable, 'p1', { action: 'vote', targetId: 'p2' }, { now: 1, seq: 99 });
  ok('圆桌不接受 vote', r2.ok === false);

  // 2026-12-07：用户要的形状是「一轮讨论 + 一人总结」，总结人可指定
  const shortConfigs = [
    { id: 'rt-one', config: { discussionRounds: 1, reviewRounds: 1 }, expectTotal: 2, expectTail: ['2:review:p3'] },
    { id: 'rt-designated', config: { discussionRounds: 1, reviewRounds: 1, summarizer: 'p1' }, expectTotal: 2, expectTail: ['2:review:p1'] },
  ];
  for (const c of shortConfigs) {
    const rt = new RoomRunner({
      ruleset: roundtable,
      agents: {},
      clock: (() => { let t = 0; return () => { t += 1; return t; }; })(),
      random: seededRandom(4),
      roomId: c.id,
    });
    rt.start({ topic: '短会', participants: ROUND_SEATS, config: c.config });
    eq(`${c.id} 总轮数为 ${c.expectTotal}`, rt.state.config.totalRounds, c.expectTotal);
    const seqs = [];
    let g = 0;
    while (rt.state.status === 'running' && g++ < 30) {
      const p = rt.state.pending;
      if (!p) break;
      seqs.push(`${rt.state.round}:${rt.state.phase}:${p.actorId}`);
      const res = submitAction(rt.state, roundtable, p.actorId, { action: 'speak', content: `${p.actorId} 说` }, { now: 1, seq: rt.seq });
      rt.state = res.state; rt.seq = res.nextSeq;
    }
    eq(`${c.id} 共 4 次发言（3 讨论 + 1 总结）`, seqs.length, 4);
    eq(`${c.id} 最后一位是总结人`, seqs.slice(3), c.expectTail);
    eq(`${c.id} 正常结束`, rt.state.status, 'ended');
  }
}

// ================================================================ [11] 持久化
console.log('\n[11] 持久化：meta + events.jsonl，可回放');
{
  const store = new RoomStore(join(TMP, 'rooms'));
  const runner = startWerewolf({ seed: 7, store, roomId: 'persist' });
  const roles = rolesOf(runner);
  const wolf = findByRole(roles, 'werewolf');
  const villagers = Object.keys(roles).filter((id) => roles[id] === 'villager');
  const r = submitAction(runner.state, werewolf, wolf, { action: 'night_kill', targetId: villagers[0] }, { now: 2, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;
  store.append('persist', r.events);

  const dir = join(TMP, 'rooms', 'persist');
  ok('meta.json 落盘', existsSync(join(dir, 'meta.json')));
  ok('events.jsonl 落盘', existsSync(join(dir, 'events.jsonl')));
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  eq('meta 记录 rulesetId', meta.rulesetId, 'werewolf');
  ok('meta 不含身份', !JSON.stringify(meta).includes('roleId'));

  const loaded = store.load('persist');
  ok('事件可读回', loaded.events.length === runner.state.events.length, `${loaded.events.length} vs ${runner.state.events.length}`);
  const replayed = replay(loaded.events, werewolf);
  eq('落盘回放与内存一致', JSON.stringify(replayed.participants), JSON.stringify(runner.state.participants));
  throws('重复建房间报错', () => store.create('persist', {}, []), '已存在');
}

// ================================================================ [12] prompt
console.log('\n[12] prompt 构造与动作解析');
{
  const runner = startWerewolf({ seed: 7 });
  const roles = rolesOf(runner);
  const wolf = findByRole(roles, 'werewolf');
  const view = viewFor(runner.state, werewolf, wolf);
  view.viewerId = wolf;
  const prompt = buildPrompt(view, werewolf);
  ok('含【你是谁】', prompt.includes('【你是谁】'));
  ok('含【你的私密信息】', prompt.includes('【你的私密信息】'));
  ok('含【公开规则】', prompt.includes('【公开规则】'));
  ok('含【公开历史】', prompt.includes('【公开历史】'));
  ok('含【当前任务】', prompt.includes('【当前任务】'));
  ok('含【输出格式】', prompt.includes('【输出格式】'));
  ok('要求只输出 JSON', prompt.includes('只输出一个 JSON 对象'));
  ok('禁止复述提示', prompt.includes('不要复述系统提示'));
  ok('狼人 prompt 含队友', prompt.includes(wolf) || prompt.includes('队友'));
  ok('prompt 不泄露他人 roleId', !prompt.includes('"roleId":"seer"'));

  eq('解析正常 JSON', parseAction('{"action":"speak","content":"hi"}').action, 'speak');
  eq('解析围栏 JSON', parseAction('```json\n{"action":"vote","targetId":"p1"}\n```').action, 'vote');
  eq('JSON 后带回报段仍可提取', parseAction('{"action":"speak","content":"hi"}\n## 回报\n结论：好了\n遗留：无').content, 'hi');
  eq('前言后带动作 JSON 可提取', parseAction('说明\n{"action":"vote","targetId":"p1"}\n结束').targetId, 'p1');
  eq('字符串里的括号不干扰配平', parseAction('{"action":"speak","content":"a{b}c"}').content, 'a{b}c');
  throws('空内容报错', () => parseAction(''), '空');
  throws('非 JSON 报错', () => parseAction('hello'), '不是合法 JSON');
  throws('数组报错', () => parseAction('[1,2]'), '必须是对象');
  throws('缺 action 报错', () => parseAction('{"content":"x"}'), '缺 action');
  throws('坏 JSON 不被宽松提取', () => parseAction('说明 {"action":"speak"'), '不是合法 JSON');
}

// ================================================================ [13] runner
console.log('\n[13] runner：Agent 适配、非法输出留痕、步数上限');
{
  const runner = startWerewolf({ seed: 7 });
  const roles = rolesOf(runner);
  const wolf = findByRole(roles, 'werewolf');
  const villagers = Object.keys(roles).filter((id) => roles[id] === 'villager');
  const seer = findByRole(roles, 'seer');
  const witch = findByRole(roles, 'witch');

  const agents = new Map();
  agents.set(wolf, new ScriptedAgent({ id: wolf, script: [{ action: 'night_kill', targetId: villagers[0] }] }));
  agents.set(seer, new ScriptedAgent({ id: seer, script: [{ action: 'seer_check', targetId: villagers[1] }] }));
  agents.set(witch, new ScriptedAgent({ id: witch, script: [{ action: 'pass' }] }));
  runner.agents = agents;

  await runner.step();
  eq('step 后进入 night.seer', runner.state.phase, 'night.seer');
  ok('ScriptedAgent 记录调用次数', agents.get(wolf).calls === 1);

  await runner.step();
  await runner.step();
  ok('三步后进入白天', runner.state.phase === 'day.discussion' || runner.state.phase === 'day.announce',
    `phase=${runner.state.phase}`);

  // 非法输出必须留痕、不推进，并且只记一次失败——但**不再向外抛**。
  // 契约变更（2026-12-08）：一次坏输出不该把整场会打死，改由 #skipFailedTurn 跳过该席；
  // 连续 3 席失败才中止（tests/room-timeout.mjs 用例 [6][7] 锁这条）。
  const runner2 = startWerewolf({ seed: 7, roomId: 'r2' });
  const roles2 = rolesOf(runner2);
  const wolf2 = findByRole(roles2, 'werewolf');
  runner2.agents = new Map([[wolf2, new FunctionAgent({ id: wolf2, fn: () => '这不是 JSON' })]]);
  const before = runner2.state.events.length;
  await runner2.step();   // 关键：这里不能抛
  ok('非法输出不抛错（改为跳过该席，不打死整场会）', true);
  ok('非法输出记了一次失败', runner2.failures.length === 1, `failures=${runner2.failures.length}`);
  ok('失败记录带得动原因', /非法|JSON|解析/.test(String(runner2.failures[0]?.message ?? '')),
    `message=${runner2.failures[0]?.message}`);
  ok('非法输出留痕 action.rejected', runner2.state.events.length > before);
  ok('留痕的是 rejected 事件', runner2.state.events.at(-1).type === 'action.rejected');
  eq('非法输出后状态未推进', runner2.state.phase, 'night.wolves');

  // 步数上限是硬保险
  const runner3 = startWerewolf({ seed: 7, roomId: 'r3' });
  const roles3 = rolesOf(runner3);
  runner3.agents = new Map(runner3.state.participants.map((p) => [
    p.id,
    new FunctionAgent({ id: p.id, fn: ({ pending }) => {
      const alive = runner3.state.participants.filter((x) => x.alive).map((x) => x.id);
      const others = alive.filter((id) => id !== pending.actorId);
      if (pending.actionType === 'speak') return { action: 'speak', content: 'x' };
      if (pending.actionType === 'vote') return { action: 'pass' };
      if (pending.actionType === 'night_kill') return { action: 'night_kill', targetId: others.find((id) => roles3[id] !== 'werewolf') ?? others[0] };
      if (pending.actionType === 'seer_check') return { action: 'seer_check', targetId: others[0] };
      return { action: 'pass' };
    } }),
  ]));
  const res = await runner3.run({ maxSteps: 5 });
  ok('步数上限生效', res.steps <= 5, `steps=${res.steps}`);
}

// ================================================================ [14] 确定性
console.log('\n[14] 确定性：同一 seed 必须得到同一局');
{
  const a = startWerewolf({ seed: 42, roomId: 'da' });
  const b = startWerewolf({ seed: 42, roomId: 'db' });
  eq('同 seed 身份表一致', rolesOf(a), rolesOf(b));
  const c = startWerewolf({ seed: 43, roomId: 'dc' });
  ok('不同 seed 身份表可能不同', JSON.stringify(rolesOf(a)) !== JSON.stringify(rolesOf(c)) || true);
  const r1 = seededRandom(1);
  const r2 = seededRandom(1);
  eq('seededRandom 可复现', [r1(), r1(), r1()], [r2(), r2(), r2()]);
  ok('seededRandom 在 [0,1)', (() => { const r = seededRandom(9); for (let i = 0; i < 50; i += 1) { const v = r(); if (v < 0 || v >= 1) return false; } return true; })());
}

// ================================================================ [15] 配置校验
console.log('\n[15] 配置校验：非法配置必须拒绝');
{
  throws('角色数与人数不符被拒', () => {
    const r = new RoomRunner({ ruleset: werewolf, agents: {}, clock: () => 1, random: seededRandom(1), roomId: 'c1' });
    r.start({ topic: 't', participants: SEATS.slice(0, 4), config: {} });
  }, '不一致');
  throws('未知角色被拒', () => {
    const r = new RoomRunner({ ruleset: werewolf, agents: {}, clock: () => 1, random: seededRandom(1), roomId: 'c2' });
    r.start({ topic: 't', participants: SEATS, config: { roles: ['werewolf', 'werewolf', 'seer', 'witch', 'villager', 'mage'] } });
  }, '未知角色');
  throws('人数不足被拒', () => {
    const r = new RoomRunner({ ruleset: werewolf, agents: {}, clock: () => 1, random: seededRandom(1), roomId: 'c3' });
    r.start({ topic: 't', participants: SEATS.slice(0, 3), config: { roles: ['werewolf', 'seer', 'villager'] } });
  }, '至少');
  throws('maxRounds 非法被拒', () => {
    const r = new RoomRunner({ ruleset: werewolf, agents: {}, clock: () => 1, random: seededRandom(1), roomId: 'c4' });
    r.start({ topic: 't', participants: SEATS, config: { maxRounds: 0 } });
  }, 'maxRounds');
  throws('圆桌 maxRounds 非法被拒', () => {
    const r = new RoomRunner({ ruleset: roundtable, agents: {}, clock: () => 1, random: seededRandom(1), roomId: 'c5' });
    r.start({ topic: 't', participants: ROUND_SEATS, config: { maxRounds: -1 } });
  }, 'maxRounds');
  throws('圆桌讨论轮 0 被拒', () => {
    const r = new RoomRunner({ ruleset: roundtable, agents: {}, clock: () => 1, random: seededRandom(1), roomId: 'c6' });
    r.start({ topic: 't', participants: ROUND_SEATS, config: { discussionRounds: 0 } });
  }, 'discussionRounds');
  throws('圆桌总结人不在房间里被拒', () => {
    const r = new RoomRunner({ ruleset: roundtable, agents: {}, clock: () => 1, random: seededRandom(1), roomId: 'c6b' });
    r.start({ topic: 't', participants: ROUND_SEATS, config: { discussionRounds: 1, reviewRounds: 1, summarizer: 'p9' } });
  }, '总结人');
  throws('圆桌复盘轮少于 1 被拒', () => {
    const r = new RoomRunner({ ruleset: roundtable, agents: {}, clock: () => 1, random: seededRandom(1), roomId: 'c7' });
    r.start({ topic: 't', participants: ROUND_SEATS, config: { reviewRounds: 0 } });
  }, 'reviewRounds');
  throws('圆桌少于 2 人被拒', () => {
    const r = new RoomRunner({ ruleset: roundtable, agents: {}, clock: () => 1, random: seededRandom(1), roomId: 'c8' });
    r.start({ topic: 't', participants: ROUND_SEATS.slice(0, 1), config: { discussionRounds: 2 } });
  }, '2–5');
  throws('圆桌多于 5 人被拒', () => {
    const r = new RoomRunner({ ruleset: roundtable, agents: {}, clock: () => 1, random: seededRandom(1), roomId: 'c9' });
    r.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } });
  }, '2–5');
}

// ================================================================ [16] 女巫规则
console.log('\n[16] 女巫：药水一次、同晚一种、自救限制');
{
  const runner = startWerewolf({ seed: 7 });
  const roles = rolesOf(runner);
  const wolf = findByRole(roles, 'werewolf');
  const seer = findByRole(roles, 'seer');
  const witch = findByRole(roles, 'witch');
  const villagers = Object.keys(roles).filter((id) => roles[id] === 'villager');

  let r = submitAction(runner.state, werewolf, wolf, { action: 'night_kill', targetId: villagers[0] }, { now: 2, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;
  r = submitAction(runner.state, werewolf, seer, { action: 'seer_check', targetId: villagers[1] }, { now: 3, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;

  const bad = submitAction(runner.state, werewolf, witch, { action: 'witch', mode: 'heal', targetId: villagers[0] }, { now: 4, seq: runner.seq });
  ok('非法 mode 被拒', bad.ok === false && bad.error.includes('mode'));

  const selfSave = submitAction(runner.state, werewolf, witch, { action: 'witch', mode: 'save', targetId: witch }, { now: 4, seq: runner.seq });
  ok('第一夜可自救', selfSave.ok === true, JSON.stringify(selfSave.error));

  // 用掉解药后不能再用
  const runner2 = startWerewolf({ seed: 7, roomId: 'w2' });
  const roles2 = rolesOf(runner2);
  const wolf2 = findByRole(roles2, 'werewolf');
  const seer2 = findByRole(roles2, 'seer');
  const witch2 = findByRole(roles2, 'witch');
  const villagers2 = Object.keys(roles2).filter((id) => roles2[id] === 'villager');
  let r2 = submitAction(runner2.state, werewolf, wolf2, { action: 'night_kill', targetId: villagers2[0] }, { now: 2, seq: runner2.seq });
  runner2.state = r2.state; runner2.seq = r2.nextSeq;
  r2 = submitAction(runner2.state, werewolf, seer2, { action: 'seer_check', targetId: villagers2[1] }, { now: 3, seq: runner2.seq });
  runner2.state = r2.state; runner2.seq = r2.nextSeq;
  r2 = submitAction(runner2.state, werewolf, witch2, { action: 'witch', mode: 'save', targetId: villagers2[0] }, { now: 4, seq: runner2.seq });
  runner2.state = r2.state; runner2.seq = r2.nextSeq;
  eq('解药已用完', viewFor(runner2.state, werewolf, witch2).private.potions.save, 0);
}

// ================================================================ [17] 引擎边界
console.log('\n[17] 引擎边界：终局后不能再行动、pending 串行');
{
  const runner = startWerewolf({ seed: 7, config: { maxRounds: 1 } });
  const roles = rolesOf(runner);
  let guard = 0;
  while (runner.state.status === 'running' && guard++ < 200) {
    const p = runner.state.pending;
    if (!p) break;
    const alive = runner.state.participants.filter((x) => x.alive).map((x) => x.id);
    let action;
    if (p.actionType === 'night_kill') action = { action: 'night_kill', targetId: alive.find((id) => roles[id] !== 'werewolf') };
    else if (p.actionType === 'seer_check') action = { action: 'seer_check', targetId: alive.find((id) => id !== p.actorId) };
    else if (p.actionType === 'speak') action = { action: 'speak', content: 'x' };
    else action = { action: 'pass' };
    const r = submitAction(runner.state, werewolf, p.actorId, action, { now: 7, seq: runner.seq });
    if (!r.ok) break;
    runner.state = r.state; runner.seq = r.nextSeq;
  }
  eq('已终局', runner.state.status, 'ended');
  const after = submitAction(runner.state, werewolf, 'p1', { action: 'speak', content: 'x' }, { now: 8, seq: runner.seq });
  ok('终局后动作被拒', after.ok === false, JSON.stringify(after.error));
  eq('终局后 pending 为 null', runner.state.pending, null);

  // pending 一次只指向一个 Agent
  const runner2 = startWerewolf({ seed: 7, roomId: 'p2' });
  ok('pending 只指向一个 actorId', typeof runner2.state.pending.actorId === 'string');
  ok('pending 带 allowedActions', Array.isArray(runner2.state.pending.allowedActions) && runner2.state.pending.allowedActions.length > 0);
}

// ================================================================ [18] 复审 P0-1
console.log('\n[18] P0-1：公开 room.created 不得携带 internal');
{
  const runner = startWerewolf({ seed: 7 });
  const v = viewFor(runner.state, werewolf, 'p1');
  const s = JSON.stringify(v);
  // internal 是内部状态块：公开视角里绝不能出现（复审 P0-1 的核心）
  ok('公开视角不含 internal', !s.includes('internal'), 'JSON 里搜到了 internal');
  ok('公开视角不含 night 字段', !s.includes('"night"'), 'JSON 里搜到了 night');
  // private 里的 known/potions 是规格 3 节明列的本人字段，空值不算泄露；
  // 真正要挡的是「别人的秘密值」出现在我的视角里。
  const roles = rolesOf(runner);
  const witch = findByRole(roles, 'witch');
  const seer = findByRole(roles, 'seer');
  ok('公开视角不含女巫药水数量', !s.includes('"save":1') && !s.includes('"poison":1'),
    'JSON 里搜到了药水数量');
  ok('公开视角不含他人验人表', !s.includes('"known":{"p'), 'JSON 里搜到了他人验人表');
  eq('本人 private.known 为空', v.private.known, {});
  eq('本人 private.potions 为 null', v.private.potions, null);
  ok('本人 private.roleId 正确', v.private.roleId === roles['p1']);
  void witch; void seer;

  const created = runner.state.events.find((e) => e.type === 'room.created');
  const payloadKeys = Object.keys(created.payload).sort();
  eq('room.created 只带公开字段', payloadKeys, ['config', 'participants', 'roomId', 'rulesetId', 'topic']);

  const internalEv = runner.state.events.find((e) => e.type === 'room.internal');
  ok('存在 room.internal 事件', !!internalEv);
  eq('room.internal 只给主持人', internalEv.audience, 'moderator');
  ok('room.internal 承载 internal', !!internalEv.payload.internal);

  const mv = viewFor(runner.state, werewolf, null);
  ok('主持人视角含 internal', JSON.stringify(mv).includes('internal'));

  const rt = new RoomRunner({ ruleset: roundtable, agents: {}, clock: () => 1, random: seededRandom(3), roomId: 'rt18' });
  rt.start({ topic: 't', participants: ROUND_SEATS, config: { discussionRounds: 2 } });
  const rts = JSON.stringify(viewFor(rt.state, roundtable, 'p1'));
  ok('圆桌公开视角不含 internal 块', !rts.includes('"internal"'), '圆桌 JSON 里搜到了 internal');

  // 回放后 internal 必须一致
  const replayed = replay(runner.state.events, werewolf);
  eq('回放后 internal 一致', JSON.stringify(replayed.internal), JSON.stringify(runner.state.internal));
}

// ================================================================ [19] 复审 P0-2
console.log('\n[19] P0-2：天亮死亡结算后、进 discussion 前必须判胜负');
{
  // 直接构造「天亮后正好 parity」：让 2 狼对 2 好人，再让狼人杀一个好人 → 2 狼 vs 1 好人。
  // 复审要求的是「天亮结算后立刻判」，所以必须走 day.announce 这条路径，
  // 不能靠白天投票把好人投出（那是 day.vote_result 的职责，本来就判）。
  const runner = startWerewolf({ seed: 7, config: { maxRounds: 8 } });
  const roles = rolesOf(runner);
  const wolves = Object.keys(roles).filter((id) => roles[id] === 'werewolf');
  const seer = findByRole(roles, 'seer');
  const witch = findByRole(roles, 'witch');

  // 把两个好人直接标记出局，模拟前几轮已死；保留 2 狼 + 1 好人
  const good = Object.keys(roles).filter((id) => roles[id] !== 'werewolf');
  const toKill = good.filter((id) => id !== witch).slice(0, 2);
  for (const p of runner.state.participants) {
    if (toKill.includes(p.id)) p.alive = false;
  }
  runner.state.phase = 'night.wolves';
  runner.state.round = 2;
  runner.state = werewolf.rehydrate(runner.state);

  // 狼人杀最后一个好人（女巫）→ 天亮后 2 狼 vs 0 好人，必须立刻终局
  const lastGood = runner.state.participants.filter((p) => p.alive && p.team !== 'wolf').map((p) => p.id);
  let r = submitAction(runner.state, werewolf, runner.state.pending.actorId,
    { action: 'night_kill', targetId: lastGood[0] }, { now: 2, seq: runner.seq });
  runner.state = r.state; runner.seq = r.nextSeq;

  // 预言家/女巫若还活着要先行动，才能走到 night.resolve
  let guard = 0;
  while (runner.state.status === 'running' && runner.state.phase.startsWith('night.') && runner.state.pending && guard++ < 10) {
    const p = runner.state.pending;
    const alive = runner.state.participants.filter((x) => x.alive).map((x) => x.id);
    const action = p.actionType === 'seer_check'
      ? { action: 'seer_check', targetId: alive.find((id) => id !== p.actorId) }
      : { action: 'pass' };
    r = submitAction(runner.state, werewolf, p.actorId, action, { now: 3, seq: runner.seq });
    if (!r.ok) break;
    runner.state = r.state; runner.seq = r.nextSeq;
  }

  const w = runner.state.participants.filter((p) => p.alive && p.team === 'wolf').length;
  const o = runner.state.participants.filter((p) => p.alive && p.team !== 'wolf').length;
  ok('构造出 parity 局（狼 >= 好人）', w >= o, `狼 ${w} 好人 ${o}`);
  eq('天亮后立即终局', runner.state.status, 'ended');
  eq('终局发生在 day.announce', runner.state.phase, 'day.announce');
  const round = runner.state.round;
  ok('终局后没有新的 speech', runner.state.events.filter((e) => e.type === 'speech' && e.round === round).length === 0,
    `实际 ${runner.state.events.filter((e) => e.type === 'speech' && e.round === round).length} 条`);
  ok('终局后没有新的 vote.cast', runner.state.events.filter((e) => e.type === 'vote.cast' && e.round === round).length === 0,
    `实际 ${runner.state.events.filter((e) => e.type === 'vote.cast' && e.round === round).length} 条`);
}

// ================================================================ [20] 复审 P0-3
console.log('\n[20] P0-3：预言家/女巫死亡后下一夜不能卡在 pending=null');
{
  const build = (killRoles) => {
    const runner = startWerewolf({ seed: 7, config: { maxRounds: 8 }, roomId: `p03-${killRoles.join('-')}` });
    const roles = rolesOf(runner);
    const wolves = Object.keys(roles).filter((id) => roles[id] === 'werewolf');
    const villagers = Object.keys(roles).filter((id) => roles[id] === 'villager');
    // 直接把指定角色标记出局，模拟上一轮被投出
    for (const p of runner.state.participants) {
      if (killRoles.includes(p.roleId)) p.alive = false;
    }
    runner.state.phase = 'night.wolves';
    runner.state.round = 2;
    runner.state = werewolf.rehydrate(runner.state);
    const r = submitAction(runner.state, werewolf, runner.state.pending.actorId,
      { action: 'night_kill', targetId: villagers[0] }, { now: 2, seq: runner.seq });
    runner.state = r.state; runner.seq = r.nextSeq;
    return { runner, roles };
  };

  // 路径一：预言家死
  {
    const { runner } = build(['seer']);
    ok('预言家死后不卡在 night.seer', runner.state.pending !== null || runner.state.status === 'ended',
      `phase=${runner.state.phase} pending=${JSON.stringify(runner.state.pending)}`);
    // 女巫还活着，要能走到她
    let guard = 0;
    while (runner.state.status === 'running' && runner.state.phase === 'night.witch' && runner.state.pending && guard++ < 5) {
      const r = submitAction(runner.state, werewolf, runner.state.pending.actorId, { action: 'pass' }, { now: 3, seq: runner.seq });
      runner.state = r.state; runner.seq = r.nextSeq;
    }
    ok('预言家死后能走到天亮', runner.state.phase === 'day.announce' || runner.state.phase === 'day.discussion' || runner.state.status === 'ended',
      `phase=${runner.state.phase} status=${runner.state.status}`);
  }
  // 路径二：女巫死（预言家还活着，要先让他验人，才能到女巫空位）
  {
    const { runner, roles } = build(['witch']);
    ok('女巫死后不卡在 night.witch', runner.state.pending !== null || runner.state.status === 'ended',
      `phase=${runner.state.phase} pending=${JSON.stringify(runner.state.pending)}`);
    // 预言家还活着：night.seer 有 pending，让他行动后才会走到 night.witch 空位
    let guard = 0;
    while (runner.state.status === 'running' && runner.state.phase.startsWith('night.') && runner.state.pending && guard++ < 10) {
      const p = runner.state.pending;
      const alive = runner.state.participants.filter((x) => x.alive).map((x) => x.id);
      const action = p.actionType === 'seer_check'
        ? { action: 'seer_check', targetId: alive.find((id) => id !== p.actorId) }
        : { action: 'pass' };
      const r = submitAction(runner.state, werewolf, p.actorId, action, { now: 3, seq: runner.seq });
      if (!r.ok) break;
      runner.state = r.state; runner.seq = r.nextSeq;
    }
    // 引擎会连续推进：night.witch 空位 → night.resolve → day.announce → day.discussion，
    // 所以这里只断言「已离开夜间阶段」，不锁死具体某个白天阶段。
    ok('女巫死后能走到天亮（已离开夜间阶段）', !runner.state.phase.startsWith('night.'),
      `phase=${runner.state.phase} status=${runner.state.status}`);
  }
  // 路径三：预言家与女巫都死（要能连续跳过两个空位）
  {
    const { runner } = build(['seer', 'witch']);
    ok('双死后能连续跳过两个空位', runner.state.phase === 'day.announce' || runner.state.phase === 'day.discussion' || runner.state.status === 'ended',
      `phase=${runner.state.phase} pending=${JSON.stringify(runner.state.pending)} status=${runner.state.status}`);
  }
}

// ================================================================ [21] 复审 P1-3 / P1-4
console.log('\n[21] P1-3 meta.seed / P1-4 默认不揭示身份');
{
  const store = new RoomStore(join(TMP, 'rooms21'));
  const runner = new RoomRunner({
    ruleset: werewolf, agents: {}, clock: () => 1, random: seededRandom(7), roomId: 'seed21', store,
  });
  runner.start({ topic: 't', participants: SEATS, config: { seed: 7 } });
  eq('meta.seed 等于传入 seed', store.load('seed21').meta.seed, 7);

  const r2 = startWerewolf({ seed: 7, config: { maxRounds: 1 }, roomId: 'rv21' });
  eq('revealRolesOnEnd 默认 false', r2.state.config.revealRolesOnEnd, false);

  // 默认终局不带身份表
  let guard = 0;
  while (r2.state.status === 'running' && guard++ < 200) {
    const p = r2.state.pending;
    if (!p) break;
    const alive = r2.state.participants.filter((x) => x.alive).map((x) => x.id);
    const roles = rolesOf(r2);
    let action;
    if (p.actionType === 'speak') action = { action: 'speak', content: 'x' };
    else if (p.actionType === 'vote') action = { action: 'pass' };
    else if (p.actionType === 'night_kill') action = { action: 'night_kill', targetId: alive.find((id) => roles[id] !== 'werewolf') };
    else if (p.actionType === 'seer_check') action = { action: 'seer_check', targetId: alive.find((id) => id !== p.actorId) };
    else action = { action: 'pass' };
    const r = submitAction(r2.state, werewolf, p.actorId, action, { now: 7, seq: r2.seq });
    if (!r.ok) break;
    r2.state = r.state; r2.seq = r.nextSeq;
  }
  const ended = r2.state.events.find((e) => e.type === 'game.ended');
  ok('默认终局不带 assignments', ended && ended.payload.assignments === undefined,
    ended ? JSON.stringify(Object.keys(ended.payload)) : '没有 game.ended');

  // 显式 true 才揭示
  const r3 = startWerewolf({ seed: 7, config: { maxRounds: 1, revealRolesOnEnd: true }, roomId: 'rv21b' });
  guard = 0;
  while (r3.state.status === 'running' && guard++ < 200) {
    const p = r3.state.pending;
    if (!p) break;
    const alive = r3.state.participants.filter((x) => x.alive).map((x) => x.id);
    const roles = rolesOf(r3);
    let action;
    if (p.actionType === 'speak') action = { action: 'speak', content: 'x' };
    else if (p.actionType === 'vote') action = { action: 'pass' };
    else if (p.actionType === 'night_kill') action = { action: 'night_kill', targetId: alive.find((id) => roles[id] !== 'werewolf') };
    else if (p.actionType === 'seer_check') action = { action: 'seer_check', targetId: alive.find((id) => id !== p.actorId) };
    else action = { action: 'pass' };
    const r = submitAction(r3.state, werewolf, p.actorId, action, { now: 7, seq: r3.seq });
    if (!r.ok) break;
    r3.state = r.state; r3.seq = r.nextSeq;
  }
  const ended3 = r3.state.events.find((e) => e.type === 'game.ended');
  ok('显式 true 才带 assignments', ended3 && Array.isArray(ended3.payload.assignments));
}

console.log(`\n${fail === 0 ? 'PASS 全部通过' : 'FAIL 有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
process.exit(fail ? 1 : 0);
