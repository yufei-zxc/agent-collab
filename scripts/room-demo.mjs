#!/usr/bin/env node
/**
 * 会议厅演示：用确定性 ScriptedAgent 跑通一局狼人杀或「2 轮讨论 + 1 轮复盘」圆桌。
 *
 * 只验证「引擎能把一局跑完并落盘」，不接真实 driver——
 * 真实 GUI 成员一个单要几十秒，且会抢桌面。
 *
 * 用法：
 *   node scripts/room-demo.mjs --ruleset werewolf --seed 7
 *   node scripts/room-demo.mjs --ruleset roundtable --seed 3 --rounds 2
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RoomRunner, ScriptedAgent, RoomStore,
  roundtable, werewolf, seededRandom, viewFor,
} from '../src/room/index.mjs';

function parseArgs(argv) {
  const out = { ruleset: 'werewolf', seed: 7, rounds: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--ruleset') out.ruleset = argv[++i];
    else if (a === '--seed') out.seed = Number(argv[++i]);
    else if (a === '--rounds') out.rounds = Number(argv[++i]);
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('用法：node scripts/room-demo.mjs [--ruleset werewolf|roundtable] [--seed N] [--rounds N]');
  process.exit(0);
}

const RULESETS = { werewolf, roundtable };
const ruleset = RULESETS[args.ruleset];
if (!ruleset) {
  console.error(`未知规则集：${args.ruleset}（可选 werewolf / roundtable）`);
  process.exit(1);
}

const ROUND_SEAT_COUNT = ruleset.id === 'roundtable' ? 3 : 6;
const SEATS = Array.from({ length: ROUND_SEAT_COUNT }, (_, i) => ({
  id: `p${i + 1}`,
  name: `玩家${i + 1}`,
  seat: i + 1,
  persona: `第 ${i + 1} 号位`,
}));

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-room-demo-'));
const store = new RoomStore(join(TMP, 'rooms'));
const roomId = `demo-${args.ruleset}-${args.seed}`;

let clockT = 1_700_000_000_000;
const clock = () => { clockT += 1000; return clockT; };

console.log(`\n=== 会议厅演示：${ruleset.name}（seed ${args.seed}） ===`);

const runner = new RoomRunner({
  ruleset,
  store,
  agents: new Map(),
  clock,
  random: seededRandom(args.seed),
  roomId,
});

// 事件流：公开的标 [公开]，只给特定人的标 [私密]
runner.onEvent = (e) => {
  const tag = e.audience === 'all' ? '[公开]' : (e.audience === 'moderator' ? '[主持]' : `[私密→${e.audience.join(',')}]`);
  const who = e.actorId ? ` ${e.actorId}` : '';
  let body = '';
  switch (e.type) {
    case 'room.created': body = `房间 ${e.payload.roomId}，议题「${e.payload.topic}」`; break;
    case 'role.assigned': body = `身份分配`; break;
    case 'teammates.revealed': body = `狼队互认`; break;
    case 'room.started': body = `第 ${e.payload.round} 轮开始`; break;
    case 'phase.changed': body = `→ ${e.payload.phase}`; break;
    case 'speech': body = `「${e.payload.content}」`; break;
    case 'vote.cast': body = `投给 ${e.payload.targetId ?? '弃票'}`; break;
    case 'vote.resolved': body = `票数 ${JSON.stringify(e.payload.tally)}，出局 ${e.payload.exiled ?? '无人'}${e.payload.tie ? '（平票）' : ''}`; break;
    case 'night.action': body = `${e.payload.kind} → ${e.payload.targetId ?? '-'}`; break;
    case 'night.result': body = `死亡：${(e.payload.deaths ?? []).join('、') || '无人'}`; break;
    case 'player.died': body = `${e.payload.id} 出局（${e.payload.cause}）`; break;
    case 'role.revealed': body = `${(e.payload.assignments ?? []).map((a) => `${a.id}=${a.roleId}`).join('、')}`; break;
    case 'game.ended': body = `胜方 ${e.payload.winner ?? '无'}，原因 ${e.payload.reason}`; break;
    case 'action.rejected': body = `被拒：${e.payload.reason}`; break;
    default: body = '';
  }
  console.log(`  ${tag} #${String(e.seq).padStart(2, '0')} ${e.type.padEnd(18)}${who}${body ? ' ' + body : ''}`);
};

const config = { seed: args.seed };
if (args.rounds != null) {
  if (ruleset.id === 'roundtable') config.discussionRounds = args.rounds;
  else config.maxRounds = args.rounds;
}
runner.start({ topic: `${ruleset.name}演示议题`, participants: SEATS, config });

const roles = Object.fromEntries(runner.state.participants.map((p) => [p.id, p.roleId]));
console.log('\n--- 身份表（主持人视角，公开视角看不到） ---');
for (const p of runner.state.participants) {
  console.log(`  ${p.id}（${p.name}，座位 ${p.seat}）= ${p.roleId}`);
}

// 给每个 Agent 装一个确定性策略：按规则集不同，但同一 seed 结果必然一致
const strategies = new Map();
for (const p of runner.state.participants) {
  strategies.set(p.id, new ScriptedAgent({
    id: p.id,
    // 脚本用完后的兜底策略：按座位与角色做确定性选择
    fallback: ({ view, pending, id }) => {
      const alive = view.participants.filter((x) => x.alive).map((x) => x.id);
      const others = alive.filter((x) => x !== id);
      const me = view.private ?? {};
      switch (pending.actionType) {
        case 'speak':
          // 公开发言绝不能带角色词：这是公开历史，带了就像引擎泄密
          return { action: 'speak', content: `我是 ${id}，我认为是 ${others[0] ?? '无人'}。` };
        case 'vote': {
          // 狼人投非狼，非狼投第一个非自己的存活者；平票与否由座位决定
          // 狼人投非狼：原实现 find 条件写反，选中的正是队友
          const target = me.team === 'wolf'
            ? others.find((x) => !view.private.teammates?.includes(x)) ?? others[0]
            : others[0];
          return target ? { action: 'vote', targetId: target } : { action: 'pass' };
        }
        case 'night_kill': {
          const nonWolf = others.find((x) => !view.private.teammates?.includes(x));
          return { action: 'night_kill', targetId: nonWolf ?? others[0] };
        }
        case 'seer_check':
          return { action: 'seer_check', targetId: others[0] };
        case 'witch':
          return { action: 'pass' };
        default:
          return { action: 'pass' };
      }
    },
  }));
}
runner.agents = strategies;

const result = await runner.run({ maxSteps: 400 });

console.log('\n--- 终局 ---');
console.log(`  状态：${result.status}　步数：${result.steps}`);
console.log(`  胜方：${result.winner ?? '无'}　原因：${result.reason ?? '-'}`);
console.log(`  轮次：${runner.state.round}`);

const { meta, events } = store.load(roomId);
console.log('\n--- 落盘 ---');
console.log(`  房间目录：${store.dirOf(roomId)}`);
console.log(`  meta：rulesetId=${meta.rulesetId}，seed=${meta.seed}，参与者 ${meta.participants.length} 人`);
console.log(`  events.jsonl：${events.length} 条，seq ${events[0]?.seq}–${events.at(-1)?.seq}`);

// 终局后 game.ended 会按配置公开身份表（规格 3.5 的显式选择），
// 所以自检要分两种配置各跑一次，否则「泄露」与「按配置揭示」分不清。
function leakCheck(configOverride, label) {
  const r = new RoomRunner({
    ruleset, agents: new Map(), clock, random: seededRandom(args.seed), roomId: `${roomId}-${label}`,
  });
  r.onEvent = () => {};
  r.start({ topic: '自检', participants: SEATS, config: configOverride });
  const rs = Object.fromEntries(r.state.participants.map((p) => [p.id, p.roleId]));
  const agents = new Map();
  for (const p of r.state.participants) {
    agents.set(p.id, new ScriptedAgent({ id: p.id, fallback: strategies.get(p.id).fallback }));
  }
  r.agents = agents;
  return r.run({ maxSteps: 400 }).then(() => {
    const v = viewFor(r.state, ruleset, SEATS[0].id);
    // 同角色无法靠字符串区分是谁的（两个村民都是 villager），
    // 所以按事件查：任何一条 role.assigned / role.revealed 只要带别人的 id 就是泄露。
    const others = new Set(Object.keys(rs).filter((id) => id !== SEATS[0].id));
    const leakEvents = v.history.filter((e) => (e.type === 'role.assigned' || e.type === 'role.revealed')
      && (e.payload.assignments ?? []).some((a) => others.has(a.id)));
    // 另查 private：只该有自己的身份。圆桌无身份（roleId 恒为 participant），跳过。
    const privLeak = ruleset.id === 'werewolf' && v.private && v.private.roleId !== rs[SEATS[0].id];
    console.log(`  [${label}] 终局揭示=${configOverride.revealRolesOnEnd === true ? '开' : '关'} → 泄露他人身份事件：${leakEvents.length} 条${privLeak ? '；private 异常' : ''}`);
    return leakEvents.length + (privLeak ? 1 : 0);
  });
}

// P1-1 自检：公开发言不得出现角色词（除非本轮配置明确公开）。
// 演示 Agent 自己把 roleId 拼进发言，会让用户误以为是引擎泄密。
const ROLE_WORDS = ['werewolf', 'seer', 'witch', 'villager'];
const speeches = runner.state.events.filter((e) => e.type === 'speech' && e.audience === 'all');
const dirty = speeches.filter((e) => ROLE_WORDS.some((w) => String(e.payload.content ?? '').includes(w)));
console.log('\n--- 公开发言自检 ---');
console.log(`  公开 speech 共 ${speeches.length} 条，含角色词：${dirty.length} 条`);
if (dirty.length) console.log(`  !!! ${dirty.map((e) => e.payload.content).join(' | ')}`);

// P1-2 自检：狼人投票不得投队友
const wolfIds = runner.state.participants.filter((p) => p.team === 'wolf').map((p) => p.id);
const wolfVotes = runner.state.events.filter((e) => e.type === 'vote.cast' && wolfIds.includes(e.actorId));
const badVotes = wolfVotes.filter((e) => wolfIds.includes(e.payload.targetId));
console.log(`  狼人投票共 ${wolfVotes.length} 次，投给队友：${badVotes.length} 次`);

console.log('\n--- 公开视角自检 ---');
const publicView = viewFor(runner.state, ruleset, SEATS[0].id);
console.log(`  ${SEATS[0].id} 的公开视角共 ${publicView.history.length} 条可见事件（总 ${runner.state.events.length} 条）`);
console.log(`  participants 字段：${Object.keys(publicView.participants[0]).join(', ')}`);
await leakCheck({}, '默认');
await leakCheck({ revealRolesOnEnd: true }, '显式揭示');


console.log('\n演示结束。\n');
process.exit(0);
