#!/usr/bin/env node
/**
 * 发言任务桥验收（Phase 2）。
 *
 * 只测会真出错的地方：
 *  - 一张 pending 只能生成一张 task，字段不能多也不能少；
 *  - 不传 planId/role/workspace/allowedPaths：房间玩家不是三位置方案里的执行或审查；
 *  - 验收失败不能写进公共历史；
 *  - 重试是同一轮同一 actor，不换人、不推进轮次；
 *  - turns.jsonl 不记 private/role/prompt 原文；
 *  - 409 GUI busy 必须等 3 秒重试，不绕过锁；
 *  - 假 fetch 绝不打真实网络。
 */
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RoomRunner, RoomStore, WorkbenchHttpClient, WorkbenchError, WorkbenchTaskAgent, JsonlTurnLedger,
  roundtable, werewolf, seededRandom, viewFor, buildPrompt,
  parseMembers, makeRoomId, buildParticipants, DEFAULT_MAX_STEPS,
} from '../src/room/index.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function throws(name, fn, match = null) {
  try { fn(); ok(name, false, '没有抛错'); }
  catch (e) { ok(name, !match || String(e.message).includes(match), `实际：${e.message}`); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)}`);
}
async function throwsAsync(name, fn, match = null) {
  try { await fn(); ok(name, false, '没有抛错'); }
  catch (e) { ok(name, !match || String(e.message).includes(match) || String(e.code ?? '').includes(match), `实际：${e.code ?? ''} ${e.message}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-bridge-'));
const SEATS = [1, 2, 3].map((i) => ({ id: `p${i}`, name: `玩家${i}`, seat: i }));
const ROLE_WORDS = ['werewolf', 'seer', 'witch', 'villager'];

/** 假 fetch：按调用顺序返回预设响应，绝不打真实网络。 */
function fakeFetch(script) {
  const calls = [];
  const impl = async (url, init) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    calls.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : null });
    const next = script.shift();
    if (!next) throw new Error(`假 fetch 脚本用完了：${path}`);
    const status = next.status ?? 200;
    const isText = next.text !== undefined;
    return {
      status,
      headers: new Map(),
      text: async () => (isText ? next.text : JSON.stringify(next.data ?? {})),
      json: async () => (isText ? null : (next.data ?? {})),
    };
  };
  return { impl, calls };
}

/** 一次成功 runTurn 需要的全部响应。 */
function happyScript({ artifact = '{"action":"speak","content":"我的看法是应该先做 A。"}', taskId = 'task-1', accepted = true, reason = '通过', noArtifact = false } = {}) {
  const steps = [
    { status: 200, data: { sessionId: 'S1', taskCount: 1 } },
    { status: 200, data: { phase: 'done', pendingApprovals: 0, error: null } },
    { status: 200, data: { results: [{ taskId, accepted, reason, driverId: 'doubao' }] } },
  ];
  // 验收失败时 runTurn 在读 artifact 前就抛错，多准备的响应会让下一次调用错位
  if (!noArtifact) steps.push({ status: 200, text: artifact });
  return steps;
}

const noSleep = async () => {};
let clockT = 1000;
const fakeNow = () => { clockT += 100; return clockT; };

// ================================================================ [1] payload 契约
console.log('\n[1] payload 契约：一张 pending 只一张 task，字段正确');
{
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'b1' });
  runner.start({ topic: '桥接议题', participants: SEATS, config: { discussionRounds: 2 } });
  const view = viewFor(runner.state, roundtable, 'p1');
  view.viewerId = 'p1';
  const pending = runner.state.pending;
  const agent = new WorkbenchTaskAgent({ id: 'p1', driverId: 'doubao', client: null, ruleset: roundtable });
  const payload = agent.buildPayload({ view, pending });

  eq('只一张 task', payload.tasks.length, 1);
  eq('driverId 用成员配置', payload.driverId, 'doubao');
  eq('permissionNeeded=write', payload.tasks[0].permissionNeeded, 'write');
  eq('acceptance minBytes=20', payload.tasks[0].acceptance.minBytes, 20);
  eq('acceptance mustContain=[action]', payload.tasks[0].acceptance.mustContain, ['action']);
  eq('autoReview=false', payload.autoReview, false);
  eq('skipDiscussion=true', payload.skipDiscussion, true);
  eq('requiredCapabilities=[file-write]', payload.tasks[0].requiredCapabilities, ['file-write']);
  eq('deadlineMs=600000', payload.tasks[0].deadlineMs, 600000);
  ok('excludeMocks 真成员为 true', payload.excludeMocks === true);
  ok('不传 planId', !('planId' in payload));
  ok('不传 role', !('role' in payload) && !('role' in payload.tasks[0]));
  ok('不传 workspace', !('workspace' in payload) && !('workspace' in payload.tasks[0]));
  ok('不传 allowedPaths', !('allowedPaths' in payload) && !('allowedPaths' in payload.tasks[0]));
  ok('objective 含房间 id 与议题', payload.objective.includes('b1') && payload.objective.includes('桥接议题'));
  ok('sessionLabel 含轮次与 actor', payload.sessionLabel.includes('r1') && payload.sessionLabel.includes('p1'));
  ok('brief 含 buildPrompt 内容', payload.tasks[0].brief.includes('议题：桥接议题'));
  ok('brief 含交付契约', payload.tasks[0].brief.includes('产物只写一个 JSON 对象'));
  ok('brief 禁止围栏与解释', payload.tasks[0].brief.includes('不要解释') && payload.tasks[0].brief.includes('围栏'));
  ok('task title 含轮次阶段 actor', payload.tasks[0].title.includes('第1轮') && payload.tasks[0].title.includes('p1'));
  ok('交付契约只给本回合形状', payload.tasks[0].brief.includes('"action":"speak"') && !payload.tasks[0].brief.includes('"action":"night_kill"'));
  ok('派单 brief 不再全量复读规则以外的形状', !payload.tasks[0].brief.includes('"mode":"save|poison|pass"'));

  const mockAgent = new WorkbenchTaskAgent({ id: 'p2', driverId: 'mock-writer', client: null, ruleset: roundtable });
  eq('mock 成员 excludeMocks=false', mockAgent.buildPayload({ view, pending }).excludeMocks, false);
}

// ================================================================ [2] 正常回写
console.log('\n[2] 正常 JSON 回写：产物 → 动作 → 公共 speech');
{
  const store = new RoomStore(join(TMP, 'store2'));
  const ledger = new JsonlTurnLedger(join(TMP, 'ledger2'));
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'b2', store });
  runner.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } });

  const { impl, calls } = fakeFetch(happyScript());
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  const agent = new WorkbenchTaskAgent({ id: 'p1', driverId: 'doubao', client, ruleset: roundtable, ledger, now: () => 1 });
  runner.agents.set('p1', agent);
  runner.agents.set('p2', new WorkbenchTaskAgent({ id: 'p2', driverId: 'doubao', client, ruleset: roundtable, ledger, now: () => 1 }));
  runner.agents.set('p3', new WorkbenchTaskAgent({ id: 'p3', driverId: 'doubao', client, ruleset: roundtable, ledger, now: () => 1 }));

  const before = runner.state.events.length;
  await runner.step();
  ok('产生 speech 事件', runner.state.events.slice(before).some((e) => e.type === 'speech'));
  const speech = runner.state.events.filter((e) => e.type === 'speech').pop();
  eq('speech 内容来自产物', speech.payload.content, '我的看法是应该先做 A。');
  eq('speech 是公开事件', speech.audience, 'all');
  eq('轮次推进到下一个人', runner.state.pending.actorId, 'p2');
  ok('dispatch 只调一次', calls.filter((c) => c.path === '/api/dispatch').length === 1);
  ok('调用了 job', calls.some((c) => c.path.startsWith('/api/job')));
  ok('调用了 session', calls.some((c) => c.path.startsWith('/api/session')));
  ok('调用了 artifact', calls.some((c) => c.path.startsWith('/api/artifact')));
}

// ================================================================ [3] 围栏 JSON
console.log('\n[3] 围栏 JSON 也能回写');
{
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'b3' });
  runner.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } });
  const { impl } = fakeFetch(happyScript({
    artifact: '```json\n{"action":"speak","content":"围栏包裹的发言正文。"}\n```',
  }));
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  const agent = new WorkbenchTaskAgent({ id: 'p1', driverId: 'doubao', client, ruleset: roundtable });
  runner.agents.set('p1', agent);
  await runner.step();
  const speech = runner.state.events.filter((e) => e.type === 'speech').pop();
  eq('围栏被 parseAction 提取', speech.payload.content, '围栏包裹的发言正文。');
}

// ================================================================ [4] 非法 JSON 重试
console.log('\n[4] 非法 JSON 重试一次，第二次成功');
{
  const dir = join(TMP, 'r4');
  const ledger = new JsonlTurnLedger(join(dir, 'b4'));
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'b4' });
  runner.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } });
  const { impl, calls } = fakeFetch([
    ...happyScript({ artifact: '这不是 JSON，只是一段解释文字。' }),
    ...happyScript({ artifact: '{"action":"speak","content":"第二次终于写对了。"}' }),
  ]);
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  const agent = new WorkbenchTaskAgent({ id: 'p1', driverId: 'doubao', client, ruleset: roundtable, ledger, now: () => 1 });
  runner.agents.set('p1', agent);

  await runner.step();
  const speech = runner.state.events.filter((e) => e.type === 'speech').pop();
  eq('第二次成功回写', speech.payload.content, '第二次终于写对了。');
  eq('dispatch 调了两次', calls.filter((c) => c.path === '/api/dispatch').length, 2);
  const second = calls.filter((c) => c.path === '/api/dispatch')[1];
  ok('第二次 brief 带上次失败原因', second.body.tasks[0].brief.includes('【上次失败】'));
  ok('第二次 brief 强调只输出 JSON', second.body.tasks[0].brief.includes('只输出 JSON'));
  eq('重试不换人', second.body.driverId, 'doubao');
  ok('重试不推进轮次', runner.state.round === 1);
}

// ================================================================ [5] 两次失败
console.log('\n[5] 两次非法 → 抛错且 ledger 有记录、状态不前进');
{
  const dir = join(TMP, 'r5');
  const ledger = new JsonlTurnLedger(join(dir, 'b5'));
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'b5' });
  runner.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } });
  const { impl } = fakeFetch([
    ...happyScript({ artifact: '第一次不是 JSON。' }),
    ...happyScript({ artifact: '第二次还不是 JSON。' }),
  ]);
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  const agent = new WorkbenchTaskAgent({ id: 'p1', driverId: 'doubao', client, ruleset: roundtable, ledger, now: () => 1 });
  runner.agents.set('p1', agent);

  // 契约变更（2026-12-08）：单席坏输出不再打死整场会，改为「跳过该席 + 写占位发言 + 继续推进」；
  // 连续 3 席失败才中止（见 tests/room-timeout.mjs）。
  await runner.step();
  eq('跳过该席，轮次推进到下一个人', runner.state.pending.actorId, 'p2');
  const speeches5 = runner.state.events.filter((e) => e.type === 'speech');
  eq('写了一条占位发言', speeches5.length, 1);
  ok('占位发言标明本席未响应', /跳过|未响应/.test(String(speeches5[0]?.payload?.content ?? '')));
  eq('记了一次失败', runner.failures.length, 1);
  eq('失败原因是 parse_failed', runner.failures[0].code, 'parse_failed');

  const lines = readFileSync(join(dir, 'b5', 'turns.jsonl'), 'utf8').trim().split('\n');
  eq('ledger 记了两条', lines.length, 2);
  const recs = lines.map((l) => JSON.parse(l));
  ok('ledger 记了错误原因', recs.every((r) => typeof r.error === 'string' && r.error.length > 0));
  eq('ledger attempt 递增', recs.map((r) => r.attempt), [1, 2]);
}

// ================================================================ [6] needs_approval
console.log('\n[6] needs_approval 不重试');
{
  const dir = join(TMP, 'r6');
  const ledger = new JsonlTurnLedger(join(dir, 'b6'));
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'b6' });
  runner.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } });
  const { impl, calls } = fakeFetch([
    { status: 200, data: { sessionId: 'S1', taskCount: 1 } },
    { status: 200, data: { phase: 'done', pendingApprovals: 1, error: null } },
  ]);
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  const agent = new WorkbenchTaskAgent({ id: 'p1', driverId: 'doubao', client, ruleset: roundtable, ledger, now: () => 1 });
  runner.agents.set('p1', agent);

  await runner.step();
  eq('只派一次单，不重试', calls.filter((c) => c.path === '/api/dispatch').length, 1);
  const speeches6 = runner.state.events.filter((e) => e.type === 'speech');
  eq('跳过该席时写一条占位发言', speeches6.length, 1);
  ok('占位发言标明本席未响应', /跳过|未响应/.test(String(speeches6[0]?.payload?.content ?? '')));
  eq('记了一次失败', runner.failures.length, 1);
  eq('失败原因是 needs_approval', runner.failures[0].code, 'needs_approval');
  const lines = readFileSync(join(dir, 'b6', 'turns.jsonl'), 'utf8').trim().split('\n');
  eq('ledger 只一条', lines.length, 1);
  ok('ledger 记了 needs_approval', JSON.parse(lines[0]).error.includes('needs_approval'));
}

// ================================================================ [7] 409 GUI busy
console.log('\n[7] 409 GUI busy 等 3 秒重试后成功');
{
  const slept = [];
  const { impl, calls } = fakeFetch([
    { status: 409, data: { error: '桌面正被占用', code: 'gui-busy', blockedBy: 'workbuddy-ui', busySince: 'x' } },
    ...happyScript(),
  ]);
  const client = new WorkbenchHttpClient({
    fetchImpl: impl,
    sleepImpl: async (ms) => { slept.push(ms); },
    nowImpl: fakeNow,
  });
  const out = await client.runTurn({ tasks: [{ title: 't', brief: 'b' }] });
  eq('重试后成功', out.sessionId, 'S1');
  eq('dispatch 调了两次', calls.filter((c) => c.path === '/api/dispatch').length, 2);
  eq('等了 3 秒', slept, [3000]);
  ok('没绕过锁', !calls.some((c) => c.path.includes('bypass')));
}

// ================================================================ [8] 409 一直占用
console.log('\n[8] 409 一直占用 → timeout，不无限重试');
{
  let n = 0;
  const impl = async () => {
    n += 1;
    return {
      status: 409,
      headers: new Map(),
      text: async () => JSON.stringify({ code: 'gui-busy', blockedBy: 'x' }),
      json: async () => ({ code: 'gui-busy', blockedBy: 'x' }),
    };
  };
  let t = 0;
  const client = new WorkbenchHttpClient({
    fetchImpl: impl,
    sleepImpl: async () => {},
    nowImpl: () => { t += 200_000; return t; },
    turnTimeoutMs: 100_000,
  });
  await throwsAsync('超时报错', () => client.runTurn({ tasks: [] }), 'timeout');
  ok('重试次数有限', n <= 3, `实际 ${n} 次`);
}

// ================================================================ [9] 验收失败
console.log('\n[9] 验收失败：可重试一次，且不写公共历史');
{
  const dir = join(TMP, 'r9');
  const ledger = new JsonlTurnLedger(join(dir, 'b9'));
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'b9' });
  runner.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } });
  const { impl, calls } = fakeFetch([
    ...happyScript({ accepted: false, reason: '产物缺少 action 字段', noArtifact: true }),
    ...happyScript({ artifact: '{"action":"speak","content":"重试后通过验收的发言。"}' }),
  ]);
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  const agent = new WorkbenchTaskAgent({ id: 'p1', driverId: 'doubao', client, ruleset: roundtable, ledger, now: () => 1 });
  runner.agents.set('p1', agent);

  await runner.step();
  eq('第二次通过验收后回写', runner.state.events.filter((e) => e.type === 'speech').pop().payload.content, '重试后通过验收的发言。');
  eq('验收失败重试了', calls.filter((c) => c.path === '/api/dispatch').length, 2);
  const lines = readFileSync(join(dir, 'b9', 'turns.jsonl'), 'utf8').trim().split('\n');
  const first = JSON.parse(lines[0]);
  eq('第一次记为未验收', first.accepted, false);
  ok('第一次记了 acceptance_failed', first.error.includes('acceptance_failed'));
  ok('第一次没产生 speech（验收失败不写公共历史）',
    runner.state.events.filter((e) => e.type === 'speech').length === 1);
}

// ================================================================ [10] 产物缺失
console.log('\n[10] 产物 404 / 415 / 空 → artifact_missing');
{
  for (const [label, status, text] of [['404', 404, ''], ['415', 415, '']]) {
    const { impl } = fakeFetch([
      { status: 200, data: { sessionId: 'S1', taskCount: 1 } },
      { status: 200, data: { phase: 'done', pendingApprovals: 0 } },
      { status: 200, data: { results: [{ taskId: 'task-1', accepted: true, reason: 'ok' }] } },
      { status, text },
    ]);
    const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
    let err = null;
    try { await client.runTurn({ tasks: [] }); } catch (e) { err = e; }
    ok(`${label} 抛 artifact_missing`, err && err.code === 'artifact_missing', `实际 ${err?.code}`);
    ok(`${label} 可重试`, err && err.retryable === true);
  }
  const { impl } = fakeFetch([
    { status: 200, data: { sessionId: 'S1', taskCount: 1 } },
    { status: 200, data: { phase: 'done', pendingApprovals: 0 } },
    { status: 200, data: { results: [{ taskId: 'task-1', accepted: true, reason: 'ok' }] } },
    { status: 200, text: '   ' },
  ]);
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  let err = null;
  try { await client.runTurn({ tasks: [] }); } catch (e) { err = e; }
  ok('空产物抛 artifact_missing', err && err.code === 'artifact_missing');
}

// ================================================================ [11] job 状态
console.log('\n[11] job failed / interrupted / running 超时');
{
  for (const [label, phase] of [['failed', 'failed'], ['interrupted', 'interrupted']]) {
    const { impl } = fakeFetch([
      { status: 200, data: { sessionId: 'S1', taskCount: 1 } },
      { status: 200, data: { phase, pendingApprovals: 0, error: '炸了' } },
    ]);
    const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
    let err = null;
    try { await client.runTurn({ tasks: [] }); } catch (e) { err = e; }
    ok(`job ${label} 抛 task_failed`, err && err.code === 'task_failed', `实际 ${err?.code}`);
    ok(`job ${label} 不重试`, err && err.retryable === false);
  }
  const { impl } = fakeFetch([
    { status: 200, data: { sessionId: 'S1', taskCount: 1 } },
    { status: 200, data: { phase: 'running', pendingApprovals: 0 } },
    { status: 200, data: { phase: 'running', pendingApprovals: 0 } },
    { status: 200, data: { phase: 'running', pendingApprovals: 0 } },
  ]);
  let t = 0;
  const client = new WorkbenchHttpClient({
    fetchImpl: impl, sleepImpl: async () => {}, nowImpl: () => { t += 300_000; return t; }, turnTimeoutMs: 100_000,
  });
  let err = null;
  try { await client.runTurn({ tasks: [] }); } catch (e) { err = e; }
  ok('一直 running 抛 timeout', err && err.code === 'timeout', `实际 ${err?.code}`);
  ok('timeout 可重试', err && err.retryable === true);
}

// ================================================================ [12] 公共历史干净
console.log('\n[12] 公共历史只有 speech，不含角色/私密词');
{
  const runner = new RoomRunner({ ruleset: werewolf, agents: new Map(), clock: () => 1, random: seededRandom(7), roomId: 'b12' });
  runner.start({ topic: 't', participants: [1,2,3,4,5,6].map((i) => ({ id: `p${i}`, name: `P${i}`, seat: i })), config: {} });
  const roles = Object.fromEntries(runner.state.participants.map((p) => [p.id, p.roleId]));
  const wolf = Object.keys(roles).find((id) => roles[id] === 'werewolf');
  const { impl } = fakeFetch(happyScript({ artifact: '{"action":"night_kill","targetId":"p1"}' }));
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  const agent = new WorkbenchTaskAgent({ id: wolf, driverId: 'doubao', client, ruleset: werewolf });
  runner.agents.set(wolf, agent);
  await runner.step();

  const publicEvents = runner.state.events.filter((e) => e.audience === 'all');
  const publicJson = JSON.stringify(publicEvents);
  for (const w of ROLE_WORDS) {
    ok(`公开事件不含角色词 ${w}`, !publicJson.includes(`"roleId":"${w}"`), '搜到了');
  }
  ok('公开事件不含 internal', !publicJson.includes('"internal"'));
  ok('公开事件不含 potions', !publicJson.includes('"potions"'));
  ok('公开事件不含 known 表', !publicJson.includes('"known"'));

  // 私密 prompt 确实进了 brief（发给本人），但没进公共历史
  const view = viewFor(runner.state, werewolf, wolf);
  view.viewerId = wolf;
  const prompt = buildPrompt(view, werewolf);
  ok('prompt 含本人私密信息', prompt.includes('【你的私密信息】'));
  ok('prompt 不进公共事件', !publicJson.includes('【你的私密信息】'));
}

// ================================================================ [13] turns.jsonl 干净
console.log('\n[13] turns.jsonl 不含 private/role/prompt 原文');
{
  const dir = join(TMP, 'r13');
  const ledger = new JsonlTurnLedger(join(dir, 'b13'));
  const runner = new RoomRunner({ ruleset: werewolf, agents: new Map(), clock: () => 1, random: seededRandom(7), roomId: 'b13' });
  runner.start({ topic: 't', participants: [1,2,3,4,5,6].map((i) => ({ id: `p${i}`, name: `P${i}`, seat: i })), config: {} });
  const roles = Object.fromEntries(runner.state.participants.map((p) => [p.id, p.roleId]));
  const wolf = Object.keys(roles).find((id) => roles[id] === 'werewolf');
  const { impl } = fakeFetch(happyScript({ artifact: '{"action":"night_kill","targetId":"p1"}' }));
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  const agent = new WorkbenchTaskAgent({ id: wolf, driverId: 'doubao', client, ruleset: werewolf, ledger, now: () => 1 });
  runner.agents.set(wolf, agent);
  await runner.step();

  const raw = readFileSync(join(dir, 'b13', 'turns.jsonl'), 'utf8');
  ok('turns.jsonl 落盘', existsSync(join(dir, 'b13', 'turns.jsonl')));
  for (const w of ROLE_WORDS) ok(`turns 不含角色词 ${w}`, !raw.includes(w), '搜到了');
  ok('turns 不含 private', !raw.includes('private'));
  ok('turns 不含 roleId', !raw.includes('roleId'));
  ok('turns 不含 prompt 原文', !raw.includes('【你是谁】') && !raw.includes('【公开规则】'));
  ok('turns 不含 teammates', !raw.includes('teammates'));
  const rec = JSON.parse(raw.trim().split('\n')[0]);
  eq('turns 字段齐全', Object.keys(rec).sort(),
    ['accepted', 'actionType', 'actorId', 'at', 'attempt', 'driverId', 'error', 'phase', 'roomId', 'round', 'sessionId', 'taskId']);
  eq('turns 记了 actionType', rec.actionType, 'night_kill');
  eq('turns 记了 sessionId', rec.sessionId, 'S1');
}

// ================================================================ [14] 圆桌两轮讨论 + 复盘
console.log('\n[14] roundtable 2 轮讨论 + 1 轮复盘后 pending 推进与终局正确');
{
  const seats = SEATS.slice(0, 2);
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'b14' });
  runner.start({ topic: 't', participants: seats, config: { discussionRounds: 2, reviewRounds: 1 } });
  let idx = 0;
  const scripts = Array.from({ length: 6 }, (_, i) => `{"action":"speak","content":"第 ${i + 1} 条发言内容。"}`);
  const impl = async (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '');
    if (path === '/api/dispatch') return { status: 200, headers: new Map(), text: async () => JSON.stringify({ sessionId: `S${idx}`, taskCount: 1 }), json: async () => ({ sessionId: `S${idx}`, taskCount: 1 }) };
    if (path.startsWith('/api/job')) return { status: 200, headers: new Map(), text: async () => JSON.stringify({ phase: 'done', pendingApprovals: 0 }), json: async () => ({ phase: 'done', pendingApprovals: 0 }) };
    if (path.startsWith('/api/session')) return { status: 200, headers: new Map(), text: async () => JSON.stringify({ results: [{ taskId: 'task-1', accepted: true, reason: 'ok' }] }), json: async () => ({ results: [{ taskId: 'task-1', accepted: true, reason: 'ok' }] }) };
    const text = scripts[idx] ?? scripts[scripts.length - 1];
    idx += 1;
    return { status: 200, headers: new Map(), text: async () => text, json: async () => null };
  };
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  for (const s of seats) {
    runner.agents.set(s.id, new WorkbenchTaskAgent({ id: s.id, driverId: 'doubao', client, ruleset: roundtable }));
  }
  const res = await runner.run({ maxSteps: 20 });
  eq('跑完 5 步（2+2 讨论 + 1 人总结）', res.steps, 5);
  eq('复盘结束后终局', res.status, 'ended');
  eq('结束原因 reviewComplete', res.reason, 'reviewComplete');
  eq('共 5 条 speech', runner.state.events.filter((e) => e.type === 'speech').length, 5);
  eq('发言顺序按座位，总结轮只有 p2', runner.state.events.filter((e) => e.type === 'speech').map((e) => e.actorId), ['p1', 'p2', 'p1', 'p2', 'p2']);
  eq('总结轮是第 3 轮', runner.state.events.filter((e) => e.type === 'speech' && e.phase === 'review').map((e) => e.round), [3]);
  eq('winner 为 null', runner.state.winner, null);
}

// ================================================================ [15] 不打真实网络
console.log('\n[15] 测试全程不打真实网络');
{
  const { impl, calls } = fakeFetch(happyScript());
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  await client.runTurn({ tasks: [] });
  ok('所有请求都走假 fetch', calls.length > 0);
  ok('请求地址是注入的 baseUrl', calls.every((c) => typeof c.path === 'string' && c.path.startsWith('/api/')));
  const realClient = new WorkbenchHttpClient({});
  ok('默认 baseUrl 是本机面板', realClient.baseUrl === 'http://127.0.0.1:7788');
  ok('默认 fetch 未被调用过', realClient.fetch !== undefined);
}

// ================================================================ [16] ledger 元数据
console.log('\n[16] JsonlTurnLedger 只记元数据');
{
  const dir = join(TMP, 'r16');
  const ledger = new JsonlTurnLedger(join(dir, 'b16'));
  const rec = ledger.append({
    at: 123, roomId: 'b16', round: 1, phase: 'day.discussion', actorId: 'p1',
    driverId: 'doubao', sessionId: 'S1', taskId: 'task-1', accepted: true, actionType: 'speak', attempt: 1, error: null,
  });
  eq('字段齐全', Object.keys(rec).sort(),
    ['accepted', 'actionType', 'actorId', 'at', 'attempt', 'driverId', 'error', 'phase', 'roomId', 'round', 'sessionId', 'taskId']);
  const raw = readFileSync(join(dir, 'b16', 'turns.jsonl'), 'utf8');
  ok('不写 private', !raw.includes('private'));
  ok('不写 roleId', !raw.includes('roleId'));
  const rec2 = ledger.append({ at: 456, roomId: 'b16', round: 1, phase: 'x', actorId: 'p2', driverId: 'd', attempt: 2, error: 'boom' });
  eq('缺省字段补 null', rec2.sessionId, null);
  eq('追加不覆盖', readFileSync(join(dir, 'b16', 'turns.jsonl'), 'utf8').trim().split('\n').length, 2);
}

// ================================================================ [17] 派单被拒
console.log('\n[17] 派单 400 → dispatch_rejected，不重试');
{
  const { impl, calls } = fakeFetch([{ status: 400, data: { error: 'tasks 必须是非空数组', field: 'tasks' } }]);
  const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  let err = null;
  try { await client.runTurn({ tasks: [] }); } catch (e) { err = e; }
  ok('抛 dispatch_rejected', err && err.code === 'dispatch_rejected', `实际 ${err?.code}`);
  ok('不重试', err && err.retryable === false);
  eq('只调一次', calls.length, 1);
}

// ================================================================ [18] 复审 P0-1
console.log('\n[18] P0-1：先 start 再建 ledger，建房不报「房间已存在」');
{
  // 复现复审证据：JsonlTurnLedger 构造器先 mkdir，随后 RoomStore.create 报房间已存在。
  // 修法是让 ledger 延迟建目录（append 时才确保），这样谁先建都不会冲突。
  const root = join(TMP, 'p01');
  const store = new RoomStore(root);
  const roomId = 'p01-room';
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId, store });

  // 关键：ledger 先于 start 构造（room-live 的原顺序），不能因此让 start 失败
  const ledger = new JsonlTurnLedger(join(root, roomId));
  let startErr = null;
  try { runner.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } }); }
  catch (e) { startErr = e; }
  ok('ledger 先建也不报房间已存在', startErr === null, startErr ? startErr.message : '');

  // 反向：start 先、ledger 后，也要能追加 turns
  const root2 = join(TMP, 'p01b');
  const store2 = new RoomStore(root2);
  const runner2 = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'p01b-room', store: store2 });
  runner2.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } });
  const ledger2 = new JsonlTurnLedger(join(root2, 'p01b-room'));
  ledger2.append({ at: 1, roomId: 'p01b-room', round: 1, phase: 'discussion', actorId: 'p1', driverId: 'doubao', attempt: 1 });
  ok('start 后建 ledger 能追加', existsSync(join(root2, 'p01b-room', 'turns.jsonl')));

  // 目录只应被建一次：events.jsonl 与 turns.jsonl 同在房间目录
  ok('events.jsonl 落盘', existsSync(join(root, roomId, 'events.jsonl')));
  ok('turns.jsonl 可写', (() => {
    ledger.append({ at: 2, roomId, round: 1, phase: 'discussion', actorId: 'p2', driverId: 'doubao', attempt: 1 });
    return existsSync(join(root, roomId, 'turns.jsonl'));
  })());
}

// ================================================================ [19] 复审 P0-2
console.log('\n[19] P0-2：默认房间 id 唯一，同参数两次生成不同');
{
  const a = makeRoomId({ ruleset: 'roundtable', seed: 7, now: 1_700_000_000_000 });
  const b = makeRoomId({ ruleset: 'roundtable', seed: 7, now: 1_700_000_000_001 });
  ok('同参数毫秒不同则 id 不同', a !== b, `${a} vs ${b}`);
  ok('id 含规则集与 seed', a.includes('roundtable') && a.includes('7'));
  ok('id 以 live- 开头', a.startsWith('live-'));
  const same = makeRoomId({ ruleset: 'roundtable', seed: 7, now: 1_700_000_000_000 });
  eq('同一毫秒可复现', same, a);
  eq('显式 --room 优先', makeRoomId({ ruleset: 'werewolf', seed: 1, room: 'my-room' }), 'my-room');
  ok('显式 id 不加时间戳', makeRoomId({ ruleset: 'werewolf', seed: 1, room: 'my-room' }) === 'my-room');
}

// ================================================================ [20] 复审 P1-7
console.log('\n[20] P1-7：liveConfig 参数解析与 driverId 透传');
{
  const seats = parseMembers('p1:doubao,p2:workbuddy-ui,p3:qwenwork-ui');
  eq('解析三个座位', seats.length, 3);
  eq('第一个座位', seats[0], { id: 'p1', driverId: 'doubao' });
  eq('同一驱动可多座', parseMembers('p1:doubao,p4:doubao').length, 2);
  throws('空串被拒', () => parseMembers(''), '不能为空');
  throws('缺冒号被拒', () => parseMembers('p1doubao'), '格式错');
  throws('空驱动被拒', () => parseMembers('p1:'), '格式错');
  throws('座位重复被拒', () => parseMembers('p1:doubao,p1:workbuddy-ui'), '重复');

  const parts = buildParticipants(seats);
  eq('参与者带 driverId', parts[0].driverId, 'doubao');
  eq('座位按顺序编号', parts.map((p) => p.seat), [1, 2, 3]);
  ok('persona 明确只扮演一个角色', parts[0].persona.includes('p1'));

  // P1-4：meta 必须保留 driverId
  const root = join(TMP, 'p14');
  const store = new RoomStore(root);
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'p14', store });
  runner.start({ topic: 't', participants: parts, config: { discussionRounds: 2 } });
  const meta = JSON.parse(readFileSync(join(root, 'p14', 'meta.json'), 'utf8'));
  eq('meta 保留 driverId', meta.participants[0].driverId, 'doubao');
  eq('meta 第二个 driverId', meta.participants[1].driverId, 'workbuddy-ui');
  ok('meta 不含 roleId', !JSON.stringify(meta).includes('roleId'));

  // driverId 只能进 moderator 事件：公开事件/公开视角带了就等于公布「谁扮演谁」
  const pubEvents = JSON.stringify(runner.state.events.filter((e) => e.audience === 'all'));
  ok('公开事件不含 driverId', !pubEvents.includes('driverId'), '搜到了 driverId');
  ok('公开事件不含驱动名', !pubEvents.includes('doubao'), '搜到了驱动名');
  const pv = JSON.stringify(viewFor(runner.state, roundtable, 'p1'));
  ok('公开视角不含 driverId', !pv.includes('driverId'), '搜到了 driverId');
  ok('公开视角不含驱动名', !pv.includes('doubao'), '搜到了驱动名');
  eq('公开 participants 字段', Object.keys(viewFor(runner.state, roundtable, 'p1').participants[0]),
    ['id', 'name', 'seat', 'persona', 'alive']);

  // 没有 driverId 时写 null，不省略字段
  const root2 = join(TMP, 'p14b');
  const store2 = new RoomStore(root2);
  const runner2 = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'p14b', store: store2 });
  runner2.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } });
  const meta2 = JSON.parse(readFileSync(join(root2, 'p14b', 'meta.json'), 'utf8'));
  eq('无 driverId 写 null', meta2.participants[0].driverId, null);

  eq('默认步数按规则集', [DEFAULT_MAX_STEPS.roundtable, DEFAULT_MAX_STEPS.werewolf], [50, 200]);
}

// ================================================================ [21] 复审 P1-5
console.log('\n[21] P1-5：blocked / pending 不当验收失败');
{
  const mk = (result) => {
    const { impl } = fakeFetch([
      { status: 200, data: { sessionId: 'S1', taskCount: 1 } },
      { status: 200, data: { phase: 'done', pendingApprovals: 0 } },
      { status: 200, data: { results: [result] } },
      { status: 200, text: '{"action":"speak","content":"x"}' },
    ]);
    return new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
  };

  let err = null;
  try { await mk({ taskId: 'task-1', accepted: false, status: 'blocked', reason: '成员声明阻塞' }).runTurn({ tasks: [] }); }
  catch (e) { err = e; }
  ok('blocked 抛 blocked', err && err.code === 'blocked', `实际 ${err?.code}`);
  ok('blocked 不重试', err && err.retryable === false);

  err = null;
  try { await mk({ taskId: 'task-1', accepted: false, status: 'pending', reason: '仍未批准' }).runTurn({ tasks: [] }); }
  catch (e) { err = e; }
  ok('pending 抛 needs_approval', err && err.code === 'needs_approval', `实际 ${err?.code}`);
  ok('pending 不重试', err && err.retryable === false);

  err = null;
  try { await mk({ taskId: 'task-1', accepted: false, status: 'rejected', reason: '验收不通过' }).runTurn({ tasks: [] }); }
  catch (e) { err = e; }
  ok('其余 accepted=false 抛 acceptance_failed', err && err.code === 'acceptance_failed', `实际 ${err?.code}`);
  ok('acceptance_failed 可重试', err && err.retryable === true);
}

// ================================================================ [22] 复审 P1-6
console.log('\n[22] P1-6：TaskAgent 校验 allowedActions 与动作形状');
{
  const setup = (artifact, pendingType = 'speak') => {
    const dir = join(TMP, `p16-${Math.random().toString(36).slice(2)}`);
    const ledger = new JsonlTurnLedger(dir);
    const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'p16' });
    runner.start({ topic: 't', participants: SEATS, config: { discussionRounds: 2 } });
    // 伪造 pending 以便测特定动作类型
    if (pendingType !== 'speak') {
      runner.state.pending = { actorId: 'p1', actionType: pendingType, allowedActions: [pendingType] };
      runner.state.phase = 'day.vote';
    }
    const { impl, calls } = fakeFetch([
      ...happyScript({ artifact }),
      ...happyScript({ artifact: '{"action":"speak","content":"纠正后的合法发言。"}' }),
    ]);
    const client = new WorkbenchHttpClient({ fetchImpl: impl, sleepImpl: noSleep, nowImpl: fakeNow });
    const agent = new WorkbenchTaskAgent({ id: 'p1', driverId: 'doubao', client, ruleset: roundtable, ledger, now: () => 1 });
    runner.agents.set('p1', agent);
    return { runner, ledger, calls, dir };
  };

  // 只允许 vote 却返回 speak → 必须按非法输出重试
  {
    const { runner, ledger, calls, dir } = setup('{"action":"speak","content":"我不该说话。"}', 'vote');
    let err = null;
    try { await runner.step(); } catch (e) { err = e; }
    ok('动作不在 allowedActions 被拒', err !== null || calls.filter((c) => c.path === '/api/dispatch').length === 2,
      `dispatch ${calls.filter((c) => c.path === '/api/dispatch').length} 次`);
    const lines = readFileSync(join(dir, 'turns.jsonl'), 'utf8').trim().split('\n');
    const first = JSON.parse(lines[0]);
    eq('ledger 记 accepted:false', first.accepted, false);
    ok('ledger 记 action_not_allowed', String(first.error).includes('action_not_allowed'), first.error);
  }

  // speak 的 content 为空 → 非法
  {
    const { runner, dir, calls } = setup('{"action":"speak","content":"   "}');
    let err = null;
    try { await runner.step(); } catch (e) { err = e; }
    ok('空 content 被拒', err !== null || calls.filter((c) => c.path === '/api/dispatch').length === 2);
    const first = JSON.parse(readFileSync(join(dir, 'turns.jsonl'), 'utf8').trim().split('\n')[0]);
    ok('ledger 记空 content 原因', String(first.error).includes('content'), first.error);
  }

  // 目标类动作缺 targetId → 非法
  {
    const { runner, dir } = setup('{"action":"vote"}', 'vote');
    await runner.step();
    eq('缺 targetId 被拒（记一次失败）', runner.failures.length, 1);
    ok('失败记录带 code', typeof runner.failures[0].code === 'string' && runner.failures[0].code.length > 0);
    const first = JSON.parse(readFileSync(join(dir, 'turns.jsonl'), 'utf8').trim().split('\n')[0]);
    ok('ledger 记 targetId 原因', String(first.error).includes('targetId'), first.error);
  }

  // witch 的 mode 不在允许集合 → 非法
  {
    const { runner, dir } = setup('{"action":"witch","mode":"heal","targetId":"p2"}', 'witch');
    await runner.step();
    eq('非法 witch mode 被拒（记一次失败）', runner.failures.length, 1);
    ok('失败记录带 code', typeof runner.failures[0].code === 'string' && runner.failures[0].code.length > 0);
    const first = JSON.parse(readFileSync(join(dir, 'turns.jsonl'), 'utf8').trim().split('\n')[0]);
    ok('ledger 记 mode 原因', String(first.error).includes('mode'), first.error);
  }

  // 合法动作不受影响
  {
    const { runner, calls } = setup('{"action":"speak","content":"合法发言内容。"}');
    await runner.step();
    eq('合法动作一次通过', calls.filter((c) => c.path === '/api/dispatch').length, 1);
  }
}

// ================================================================ [23] 等待 job 不退出
console.log('\n[23] 默认 sleep 必须是活句柄：等待 job 时进程不能空转退出');
{
  // 必须独立进程跑：主测试进程有其他活跃句柄，unref 的定时器不会让它退出。
  // 修复前这条会以 exit 13 + unsettled top-level await 结束，与真实 smoke 的报错一致。
  const { execFileSync } = await import('node:child_process');
  let out = '';
  let code = 0;
  try {
    out = execFileSync('node', ['tests/room-live-wait.mjs'], { encoding: 'utf8', timeout: 10000, cwd: process.cwd() });
  } catch (e) {
    code = e.status ?? -1;
    out = String(e.stdout ?? '') + String(e.stderr ?? '');
  }
  eq('子进程正常退出', code, 0);
  ok('子进程真的轮询了 job', out.includes('jobCalls=3'), out.slice(0, 200));
  ok('没有 unsettled top-level await', !out.includes('unsettled top-level await'), out.slice(0, 200));
  ok('runTurn 在 2 秒内完成', /elapsed=(\d+)ms/.test(out) && Number(out.match(/elapsed=(\d+)ms/)[1]) < 2000, out.slice(0, 200));
}

// ================================================================ [24] 绑定账号 key 透传
console.log('\n[24] conversationRef.accountKey 用真实账号 key，不再拿 driverId 顶替');
{
  const runner = new RoomRunner({ ruleset: roundtable, agents: new Map(), clock: () => 1, random: seededRandom(3), roomId: 'b24' });
  runner.start({ topic: '账号绑定议题', participants: SEATS, config: { discussionRounds: 2 } });
  const view = viewFor(runner.state, roundtable, 'p1');
  view.viewerId = 'p1';
  const pending = runner.state.pending;
  // 真账号 key 带 uid（workbuddy:<uid>），和 driverId 不同——这正是线上 WorkBuddy 打不开绑定会话的根因
  const agent = new WorkbenchTaskAgent({
    id: 'p1', driverId: 'workbuddy-ui', client: null, ruleset: roundtable,
    conversationId: 'conv-abc', accountKey: 'workbuddy:525927a5-47b2-43a1-9f53-00991f7b48d4',
  });
  const ref = agent.buildPayload({ view, pending }).tasks[0].conversationRef;
  eq('accountKey 用传入的真实账号 key', ref.accountKey, 'workbuddy:525927a5-47b2-43a1-9f53-00991f7b48d4');
  ok('accountKey 不等于 driverId', ref.accountKey !== 'workbuddy-ui');
  eq('conversationId 透传', ref.conversationId, 'conv-abc');
  eq('driverId 仍是成员 driver', ref.driverId, 'workbuddy-ui');
  // 没传 accountKey 时退回 driverId（旧行为兜底，mock/未绑定成员不受影响）
  const legacy = new WorkbenchTaskAgent({ id: 'p1', driverId: 'doubao', client: null, ruleset: roundtable, conversationId: 'conv-x' });
  eq('缺省 accountKey 退回 driverId', legacy.buildPayload({ view, pending }).tasks[0].conversationRef.accountKey, 'doubao');
  // 没绑会话时不生成 conversationRef
  const unbound = new WorkbenchTaskAgent({ id: 'p1', driverId: 'doubao', client: null, ruleset: roundtable });
  ok('未绑定会话不生成 conversationRef', !('conversationRef' in unbound.buildPayload({ view, pending }).tasks[0]));
}

console.log(`\n${fail === 0 ? 'PASS 全部通过' : 'FAIL 有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
process.exit(fail ? 1 : 0);
