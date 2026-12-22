#!/usr/bin/env node
/**
 * 派单 brief 精简验收（2026-12-14）。
 *
 * 用户原话：狼人杀文字描述太多且都没啥意义，工作台派任务要更明确一点。
 * 这里锁住四件事：
 *  - 每轮只讲本阶段规则，不再把整局规则全文复读；
 *  - 直接给出「可选目标 id」和「本回合唯一形状」，不让 Agent 自己推；
 *  - 历史只留最近 10 条，结构性事件不占篇幅；
 *  - 派单标题说人话（第几轮 + 中文阶段 + 谁），brief 里只出现合法动作。
 */
import { buildPrompt } from '../src/room/index.mjs';
import { werewolf, roundtable, direct } from '../src/room/index.mjs';
import { WorkbenchTaskAgent } from '../src/room/taskAgent.mjs';
import { makeEvent } from '../src/room/events.mjs';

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

const SEATS = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((id, i) => ({
  id, name: `玩家${i + 1}`, seat: i + 1, persona: '', alive: true,
}));

function viewOf({ phase, actorId, actionType, allowedActions, privateInfo, history = [] }) {
  return {
    room: { id: 'r1', topic: '测试议题', rulesetId: 'werewolf', status: 'running', round: 2, phase, winner: null, endedReason: null, config: {} },
    participants: SEATS,
    history,
    private: privateInfo,
    pending: { actorId, actionType, allowedActions },
  };
}

// ================================================================ [1] 狼人刀：只给非狼目标
console.log('\n[1] 夜间狼人刀 brief');
{
  const view = viewOf({
    phase: 'night.wolves', actorId: 'p1', actionType: 'night_kill', allowedActions: ['night_kill'],
    privateInfo: { roleId: 'werewolf', team: 'wolf', notes: '', teammates: ['p5'], known: {}, potions: null, nightKill: null },
  });
  const p = buildPrompt(view, werewolf);
  ok('标题是中文阶段', p.includes('夜间·狼人刀'), '没有 夜间·狼人刀');
  ok('给出可选目标', p.includes('可选目标：p2、p3、p4、p6'), '目标清单不对');
  ok('排除狼队友 p5', !p.includes('可选目标：p2、p3、p4、p5'), 'p5 混进目标');
  ok('排除自己 p1', !p.includes('p3、p4、p5、p6'), '自己混进目标');
  ok('只给 night_kill 形状', p.includes('"action":"night_kill"') && !p.includes('"action":"vote"'));
  ok('角色写中文', p.includes('角色：狼人（狼队）'), '没有中文角色名');
  ok('规则只讲本阶段一句', p.includes('狼队每夜共同杀一名非狼存活者') && !p.includes('白天按座位顺序'));
  ok('含隐藏身份私密段', p.includes('【你的私密信息】') && p.includes('你的狼队友：p5'));
  ok('议题在 prompt 里', p.includes('议题：测试议题'), '议题丢了');
  ok('prompt 不超过 900 字', p.length < 900, `实际 ${p.length} 字`);
}

// ================================================================ [2] 女巫：知道今晚谁被刀
console.log('\n[2] 女巫 brief');
{
  const view = viewOf({
    phase: 'night.witch', actorId: 'p3', actionType: 'witch', allowedActions: ['witch', 'pass'],
    privateInfo: { roleId: 'witch', team: 'village', notes: '', teammates: [], known: {}, potions: { save: 1, poison: 1 }, nightKill: 'p4' },
  });
  const p = buildPrompt(view, werewolf);
  ok('私密段写明今晚被刀', p.includes('今晚被刀：p4'));
  ok('规则说明解药只能救被刀者', p.includes('解药只能救今晚被刀的人'));
  ok('给出救人形状', p.includes('"mode":"save","targetId":"p4"'), '没有 save 形状');
  ok('给出毒人形状与可选目标', p.includes('"mode":"poison"') && p.includes('可选 p1、p2、p5、p6'));
  ok('给出不用药形状', p.includes('{"action":"pass"}'));
  ok('私密段也写今晚被刀', p.includes('今晚被刀：p4'));
}

// ================================================================ [3] 白天投票：目标 + 弃票
console.log('\n[3] 白天投票 brief');
{
  const view = viewOf({
    phase: 'day.vote', actorId: 'p3', actionType: 'vote', allowedActions: ['vote', 'pass'],
    privateInfo: { roleId: 'villager', team: 'village', notes: '', teammates: [], known: {}, potions: null, nightKill: null },
  });
  const p = buildPrompt(view, werewolf);
  ok('标题是白天投票', p.includes('白天投票'));
  ok('可选目标不含自己', p.includes('可选目标：p1、p2、p4、p5、p6'));
  ok('投票与弃票两个形状都在', p.includes('"action":"vote"') && p.includes('"action":"pass"'));
  ok('投票规则只一句', p.includes('所有存活者各一票') && !p.includes('女巫解药'));
  ok('不再出现整局六条规则', !p.includes('狼人全部出局') && !p.includes('死亡玩家不能发言'));
}

// ================================================================ [4] 历史只留最近 10 条
console.log('\n[4] 历史压缩');
{
  const history = Array.from({ length: 14 }, (_, i) => makeEvent({
    seq: i + 1,
    at: 1000 + i,
    type: 'speech',
    actorId: `p${(i % 6) + 1}`,
    audience: 'all',
    round: 1,
    phase: 'day.discussion',
    payload: { content: `第${i + 1}条发言——` + '附'.repeat(120) },
  }));
  // 再塞一条结构性事件：它不该出现在历史里
  history.splice(7, 0, makeEvent({ seq: 99, at: 2000, type: 'phase.changed', audience: 'all', round: 1, phase: 'day.vote', payload: { round: 1, phase: 'day.vote' } }));
  const view = viewOf({
    phase: 'day.vote', actorId: 'p3', actionType: 'vote', allowedActions: ['vote', 'pass'],
    privateInfo: { roleId: 'villager', team: 'village', notes: '', teammates: [], known: {}, potions: null, nightKill: null },
    history,
  });
  const p = buildPrompt(view, werewolf);
  ok('提示前略条数', p.includes('（更早 6 条略）'), '没有省略提示');
  ok('保留最新一条', p.includes('第14条发言'));
  ok('丢掉最早一条', !p.includes('第1条发言'));
  ok('结构性事件不进历史', !p.includes('day.vote') || !p.includes('阶段'), '阶段事件混进历史');
  ok('长发言被截断', p.includes('…') && !p.includes('附'.repeat(120)));
}

// ================================================================ [5] 直聊 / 圆桌不自称 participant
console.log('\n[5] 直聊与圆桌 privateBrief');
{
  const directView = {
    room: { id: 'd1', topic: '直聊议题', rulesetId: 'direct', status: 'running', round: 1, phase: 'talk', winner: null, endedReason: null, config: { passes: 2, speakHintChars: 240 } },
    participants: SEATS.slice(0, 3),
    history: [],
    private: { roleId: 'participant', team: 'neutral', notes: '', teammates: [], known: {}, potions: null },
    pending: { actorId: 'p1', actionType: 'speak', allowedActions: ['speak'] },
  };
  const dp = buildPrompt(directView, direct);
  ok('直聊提到遍数', dp.includes('共 2 遍'));
  ok('直聊给 speak 形状', dp.includes('"action":"speak"'));
  ok('直聊不假装有隐藏身份', !dp.includes('【你的私密信息】') && !dp.includes('participant'));
  ok('直聊议题在', dp.includes('议题：直聊议题'));
  ok('直聊精简：无整段规则与身份套话', !dp.includes('【公开规则】') && !dp.includes('你只扮演这一个角色'));

  const rtView = {
    room: { id: 't1', topic: '圆桌议题', rulesetId: 'roundtable', status: 'running', round: 1, phase: 'discussion', winner: null, endedReason: null, config: {} },
    participants: SEATS.slice(0, 3),
    history: [],
    private: { roleId: 'participant', team: 'neutral', notes: '', teammates: [], known: {}, potions: null },
    pending: { actorId: 'p2', actionType: 'speak', allowedActions: ['speak'] },
  };
  const rp = buildPrompt(rtView, roundtable);
  ok('圆桌不给假身份', !rp.includes('participant'));
  ok('圆桌给发言长度约束', rp.includes('不超过 400 字'));
}

// ================================================================ [6] 派单标题与契约
console.log('\n[6] 派单标题与交付契约');
{
  const view = viewOf({
    phase: 'day.vote', actorId: 'p3', actionType: 'vote', allowedActions: ['vote', 'pass'],
    privateInfo: { roleId: 'villager', team: 'village', notes: '', teammates: [], known: {}, potions: null, nightKill: null },
  });
  const agent = new WorkbenchTaskAgent({ id: 'p3', driverId: 'doubao', client: null, ruleset: werewolf });
  const payload = agent.buildPayload({ view, pending: view.pending });
  const task = payload.tasks[0];
  ok('标题人话', task.title === '会议厅 第2轮 白天投票｜p3', `实际 ${task.title}`);
  ok('契约只列合法动作名', task.brief.includes('本回合动作只能是：vote / pass'), '契约动作不对');
  ok('契约不列夜间动作', !task.brief.includes('night_kill'));
  ok('brief 不超过 1200 字', task.brief.length < 1200, `实际 ${task.brief.length} 字`);
  eq('验收仍是机器可判', task.acceptance, { minBytes: 20, mustContain: ['action'] });
}

console.log('');
if (fail) {
  console.log(`FAIL 有失败：${pass} 项通过，${fail} 项失败`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
} else {
  console.log(`PASS 全部通过：${pass} 项通过，0 项失败`);
}
