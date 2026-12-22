#!/usr/bin/env node
/**
 * 快聊快通道验收（quick + QuickAgent + inline-capture + lastActionObject）。
 *
 * 只测会真出错的地方：
 *  - quick 规则集轮转与直聊一致，结束原因 quickComplete；
 *  - quick 形式已注册、可面板建房；
 *  - 精简 prompt 不含身份套话/空私密段/整段规则；
 *  - lastActionObject 取最后一个动作 JSON（跳过提示词回显里的示例）；
 *  - QuickAgent 走 inline-capture：不建任务、无产物、抓回复落账；
 *  - 抓不到/只回显示例占位/形状不对 → 抛错让 runner 跳过；
 *  - 整场 quick 房间能跑到 quickComplete；
 *  - 假驱动绝不打真实网络/GUI。
 */
import {
  RoomRunner, WorkbenchTaskAgent, QuickAgent, quick, direct,
  ROOM_FORMATS, getRoomFormat, creatableFormats,
  buildPrompt, parseAction, lastActionObject, viewFor, seededRandom,
} from '../src/room/index.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)} ≠ 期望 ${JSON.stringify(expected)}`);
}

const SEATS = [
  { id: 'p1', name: '甲', seat: 1, driverId: 'fake-a' },
  { id: 'p2', name: '乙', seat: 2, driverId: 'fake-b' },
  { id: 'p3', name: '丙', seat: 3, driverId: 'fake-c' },
];

// 假驱动：inlineCapture 返回「提示词回显 + 助手回复」的新增文本
function fakeDriver(replyBySeat, { mode = 'ok' } = {}) {
  return {
    id: 'fake',
    calls: [],
    async inlineCapture({ prompt, conversationRef }) {
      this.calls.push({ prompt, conversationRef });
      if (mode === 'fail') return { ok: false, reason: 'CDP 超时' };
      if (mode === 'throw') throw new Error('连接断了');
      const seat = /座位 (\d)/.exec(prompt)?.[1] ?? '1';
      const reply = replyBySeat[seat] ?? '{"action":"speak","content":"默认发言"}';
      // 模拟页面新增文本：先回显提示词（含示例形状），再附助手真实回复
      const text = `${prompt}\n---\n${reply}`;
      return { ok: true, text, elapsedMs: 1234 };
    },
  };
}

console.log('\n[1] quick 形式注册与可建房');
{
  const f = getRoomFormat('quick');
  ok('quick 形式存在', Boolean(f));
  eq('名称', f.name, '快聊');
  ok('可面板建房', f.panelCreate === true);
  ok('在可建房列表里', creatableFormats().some((x) => x.id === 'quick'));
  ok('ROOM_FORMATS 含 quick', ROOM_FORMATS.some((x) => x.id === 'quick'));
  eq('人数下限', f.minPlayers, 2);
  eq('人数上限', f.maxPlayers, 6);
}

console.log('\n[2] quick 规则集轮转（复用 direct）→ quickComplete');
{
  const runner = new RoomRunner({ ruleset: quick, agents: new Map(), clock: () => 1, random: seededRandom(7), roomId: 'q1' });
  runner.start({ topic: '快聊议题', participants: SEATS, config: { passes: 1 } });
  eq('首个 pending 是 p1', runner.state.pending.actorId, 'p1');
  eq('规则集 id', quick.id, 'quick');
  // 三人各说一句
  for (const id of ['p1', 'p2', 'p3']) {
    runner.submit({ action: 'speak', content: `${id} 的发言`, actorId: id });
  }
  eq('状态 ended', runner.state.status, 'ended');
  eq('结束原因 quickComplete', runner.state.endedReason, 'quickComplete');
  eq('room.created rulesetId=quick', runner.state.events.find((e) => e.type === 'room.created').payload.rulesetId, 'quick');
}

console.log('\n[3] quick 精简 prompt：无身份套话/空私密段/整段规则');
{
  const runner = new RoomRunner({ ruleset: quick, agents: new Map(), clock: () => 1, random: seededRandom(7), roomId: 'q2' });
  runner.start({ topic: '精简议题', participants: SEATS, config: { passes: 1 } });
  const view = viewFor(runner.state, quick, 'p1');
  view.viewerId = 'p1';
  const prompt = buildPrompt(view, quick);
  ok('含议题', prompt.includes('议题：精简议题'));
  ok('含身份座位', prompt.includes('座位 1'));
  ok('含 speak 形状', prompt.includes('"action":"speak"'));
  ok('不含【你是谁】', !prompt.includes('【你是谁】'));
  ok('不含【你的私密信息】', !prompt.includes('【你的私密信息】'));
  ok('不含【公开规则】', !prompt.includes('【公开规则】'));
  ok('含快聊规则', prompt.includes('快聊'));
  ok('prompt 精简（<400字）', prompt.length < 400, `len=${prompt.length}`);
}

console.log('\n[4] lastActionObject 取最后一个动作 JSON（跳过提示词示例）');
{
  const text = '形状：{"action":"speak","content":"你的发言"}\n---\n{"action":"speak","content":"真实回复"}';
  const r = lastActionObject(text);
  ok('命中', r.ok);
  eq('取真实回复而非示例', r.action.content, '真实回复');
  // 只有示例时取到示例（QuickAgent 另有占位守卫）
  const only = lastActionObject('{"action":"speak","content":"你的发言"}');
  eq('只有示例时取示例', only.action.content, '你的发言');
  eq('无 JSON 返回 not ok', lastActionObject('没有对象').ok, false);
  eq('非字符串 not ok', lastActionObject(null).ok, false);
}

console.log('\n[5] QuickAgent 走 inline-capture：不建任务、抓回复落账');
{
  const runner = new RoomRunner({ ruleset: quick, agents: new Map(), clock: () => 1, random: seededRandom(7), roomId: 'q3' });
  runner.start({ topic: '快通道议题', participants: SEATS, config: { passes: 1 } });
  const view = viewFor(runner.state, quick, 'p1');
  view.viewerId = 'p1';
  const pending = runner.state.pending;
  const prompt = buildPrompt(view, quick);
  const driver = fakeDriver({ 1: '{"action":"speak","content":"甲的真实发言"}' });
  const agent = new QuickAgent({ id: 'p1', driverId: 'fake-a', driver, ruleset: quick, conversationRef: { driverId: 'fake-a', accountKey: 'acct', conversationId: 'conv' } });
  const action = await agent.act({ prompt, view, pending });
  eq('返回 speak', action.action, 'speak');
  eq('内容是真实回复', action.content, '甲的真实发言');
  eq('驱动被调用一次', driver.calls.length, 1);
  eq('透传 conversationRef', driver.calls[0].conversationRef.conversationId, 'conv');
  ok('QuickAgent 不持有 workbench client', !('client' in agent));
}

console.log('\n[6] QuickAgent 抓不到回复 → 抛 agent_failed');
{
  const runner = new RoomRunner({ ruleset: quick, agents: new Map(), clock: () => 1, random: seededRandom(7), roomId: 'q4' });
  runner.start({ topic: 'x', participants: SEATS, config: { passes: 1 } });
  const view = viewFor(runner.state, quick, 'p1'); view.viewerId = 'p1';
  const pending = runner.state.pending;
  const prompt = buildPrompt(view, quick);
  const driver = fakeDriver({}, { mode: 'fail' });
  const agent = new QuickAgent({ id: 'p1', driverId: 'fake-a', driver, ruleset: quick, maxAttempts: 1 });
  let code = null;
  try { await agent.act({ prompt, view, pending }); } catch (e) { code = e.code; }
  eq('失败码 agent_failed', code, 'agent_failed');
}

console.log('\n[7] QuickAgent 只回显示例占位 → 抛 parse_failed');
{
  const runner = new RoomRunner({ ruleset: quick, agents: new Map(), clock: () => 1, random: seededRandom(7), roomId: 'q5' });
  runner.start({ topic: 'x', participants: SEATS, config: { passes: 1 } });
  const view = viewFor(runner.state, quick, 'p1'); view.viewerId = 'p1';
  const pending = runner.state.pending;
  const prompt = buildPrompt(view, quick);
  // 助手只回显了示例占位，没真说话
  const driver = fakeDriver({ 1: '{"action":"speak","content":"你的发言"}' });
  const agent = new QuickAgent({ id: 'p1', driverId: 'fake-a', driver, ruleset: quick, maxAttempts: 1 });
  let code = null;
  try { await agent.act({ prompt, view, pending }); } catch (e) { code = e.code; }
  eq('占位守卫 parse_failed', code, 'parse_failed');
}

console.log('\n[8] QuickAgent 不支持 inline-capture 的驱动 → 抛 agent_failed');
{
  const runner = new RoomRunner({ ruleset: quick, agents: new Map(), clock: () => 1, random: seededRandom(7), roomId: 'q6' });
  runner.start({ topic: 'x', participants: SEATS, config: { passes: 1 } });
  const view = viewFor(runner.state, quick, 'p1'); view.viewerId = 'p1';
  const pending = runner.state.pending;
  const agent = new QuickAgent({ id: 'p1', driverId: 'fake-a', driver: { id: 'fake' }, ruleset: quick });
  let code = null;
  try { await agent.act({ prompt: 'p', view, pending }); } catch (e) { code = e.code; }
  eq('不支持快通道 agent_failed', code, 'agent_failed');
}

console.log('\n[9] 整场 quick 房间（假驱动）跑到 quickComplete，无产物文件');
{
  const replies = { 1: '{"action":"speak","content":"甲说"}', 2: '{"action":"speak","content":"乙说"}', 3: '{"action":"speak","content":"丙说"}' };
  const runner = new RoomRunner({ ruleset: quick, agents: new Map(), clock: () => 1, random: seededRandom(7), roomId: 'q7' });
  runner.start({ topic: '整场快聊', participants: SEATS, config: { passes: 1 } });
  for (const p of SEATS) {
    const driver = fakeDriver(replies);
    runner.agents.set(p.id, new QuickAgent({ id: p.id, driverId: p.driverId, driver, ruleset: quick }));
  }
  const result = await runner.run({ maxSteps: 50 });
  eq('状态 ended', result.status, 'ended');
  eq('原因 quickComplete', result.reason, 'quickComplete');
  eq('无超时', result.timeouts.length, 0);
  eq('无失败', result.failures.length, 0);
  const speeches = runner.state.events.filter((e) => e.type === 'speech');
  eq('三条发言', speeches.length, 3);
  eq('发言内容落账', speeches.map((e) => e.payload.content), ['甲说', '乙说', '丙说']);
}

console.log('\n[10] quick 无隐藏角色（隔离不受影响）');
{
  const runner = new RoomRunner({ ruleset: quick, agents: new Map(), clock: () => 1, random: seededRandom(7), roomId: 'q8' });
  runner.start({ topic: 'x', participants: SEATS, config: { passes: 1 } });
  const view = viewFor(runner.state, quick, 'p1');
  const priv = quick.privateOf(runner.state, 'p1');
  eq('角色 participant', priv.roleId, 'participant');
  eq('阵营 neutral', priv.team, 'neutral');
  ok('无私密笔记', !priv.notes || priv.notes === '');
}

console.log(`\n${fail === 0 ? 'PASS 全部通过' : 'FAIL 有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
process.exit(fail ? 1 : 0);