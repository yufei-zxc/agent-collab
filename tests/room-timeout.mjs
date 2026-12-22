#!/usr/bin/env node
/**
 * 会议不能无声挂死（2026-12-08 复盘会 r2 事故）。
 *
 * 事故现场：`sessions/20261208024906551-room-208104728487-r2/ledger.jsonl` 只写到
 * `task.assigned`，之后连一次 poll 都没有，房间 16 分钟停在 `phase.changed r2 review`。
 * 结论是某个 HTTP 请求挂住不回包——轮次总超时的检查点在 poll 循环之间，永远走不到。
 *
 * 两道墙各测一半：
 *  - 请求层：单次 fetch 卡死必须变成可重试的 request_timeout，不能无限等；
 *  - 编排层：Act 超过单轮上限必须记一笔、用占位发言跳过、把房间推到终局。
 */
import { WorkbenchHttpClient, DEFAULT_REQUEST_TIMEOUT_MS } from '../src/room/workbenchClient.mjs';
import { RoomRunner, TURN_TIMEOUT_PLACEHOLDER, TURN_FAILED_PLACEHOLDER } from '../src/room/runner.mjs';
import { roundtable } from '../src/room/rulesets/roundtable.mjs';
import { createRoom } from '../src/room/engine.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\n[1] 客户端：单次请求卡死 → request_timeout（可重试），不是无限等');
{
  let aborted = false;
  // 假 fetch：永不 resolve，但必须响应 abort，否则这次测试只能等真实超时
  const hangFetch = (url, init) => new Promise((_, reject) => {
    const signal = init?.signal;
    if (!signal) return; // 没给信号就是「无超时」分支，下面单独测
    const onAbort = () => {
      aborted = true;
      const e = new Error('aborted');
      e.name = 'AbortError';
      reject(e);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const client = new WorkbenchHttpClient({ fetchImpl: hangFetch, requestTimeoutMs: 40, turnTimeoutMs: 5_000 });
  const t0 = Date.now();
  let err = null;
  try {
    await client.listDrivers();
  } catch (error) {
    err = error;
  }
  const spent = Date.now() - t0;
  ok('抛出了错误而不是一直挂着', Boolean(err));
  ok('错误码是 request_timeout', err?.code === 'request_timeout', String(err?.code));
  ok('被标成可重试（才能走下一轮 attempt）', err?.retryable === true, String(err?.retryable));
  ok('确实触发了 abort', aborted);
  ok('在 2s 内返回（远小于轮次超时 5s）', spent < 2_000, `${spent}ms`);
  ok('默认单请求上限是 30s，不是 0/无限', DEFAULT_REQUEST_TIMEOUT_MS === 30_000, String(DEFAULT_REQUEST_TIMEOUT_MS));
}

console.log('\n[2] 客户端：requestTimeoutMs=0 时不传 signal（退化成旧行为）');
{
  let gotSignal = 'unset';
  const fakeFetch = async (url, init) => {
    gotSignal = init?.signal ? 'has' : 'none';
    return { status: 200, text: async () => JSON.stringify({ drivers: [] }), headers: new Map() };
  };
  const client = new WorkbenchHttpClient({ fetchImpl: fakeFetch, requestTimeoutMs: 0 });
  await client.listDrivers();
  ok('没有塞 signal', gotSignal === 'none', gotSignal);
}

console.log('\n[3] 编排：Act 超时 → 占位发言 + 轮次推进 + 记一笔');
{
  const participants = [
    { id: 'p1', name: '甲', seat: 1, title: '' },
    { id: 'p2', name: '乙', seat: 2, title: '' },
  ];
  const beats = [];
  const runner = new RoomRunner({
    ruleset: roundtable,
    clock: (() => { let t = 0; return () => (t += 1000); })(),
    stepTimeoutMs: 60,
    onHeartbeat: (b) => beats.push(b),
  });
  runner.start({ topic: 't', participants, config: { discussionRounds: 1, reviewRounds: 1 } });

  // p1 秒回，p2 永不响应
  runner.agents.set('p1', { act: async () => ({ action: 'speak', content: '我同意' }) });
  runner.agents.set('p2', { act: () => new Promise(() => {}) });

  const t0 = Date.now();
  const result = await runner.run({ maxSteps: 20 });
  const spent = Date.now() - t0;

  ok('run 有返回（没挂死）', Boolean(result));
  ok('房间到了终局', result.status === 'ended', String(result.status));
  ok('在超时上限附近就推进（< 3s）', spent < 3_000, `${spent}ms`);
  ok('p2 每次轮到都超时（讨论轮 + 总结轮各一次）',
    result.timeouts.length === 2 && result.timeouts.every((t) => t.actorId === 'p2'),
    JSON.stringify(result.timeouts));

  const speeches = result.timeouts.length
    ? runner.state.events.filter((e) => e.type === 'speech')
    : [];
  const placeholder = speeches.find((e) => e.payload?.content === TURN_TIMEOUT_PLACEHOLDER);
  ok('公开历史里有一条占位发言', Boolean(placeholder), `${speeches.length} 条发言`);
  ok('占位发言记在 p2 名下', placeholder?.actorId === 'p2', String(placeholder?.actorId));
  ok('占位发言用的是圆括号提示，不是伪造内容', TURN_TIMEOUT_PLACEHOLDER.includes('超时'));

  const timeoutBeat = beats.find((b) => b.kind === 'turn.timeout');
  ok('发了 turn.timeout 心跳（界面能知道）', Boolean(timeoutBeat), JSON.stringify(beats.slice(0, 3)));
}

console.log('\n[4] 编排：没超时就不该有占位、不该记超时');
{
  const participants = [
    { id: 'p1', name: '甲', seat: 1, title: '' },
    { id: 'p2', name: '乙', seat: 2, title: '' },
  ];
  const runner = new RoomRunner({
    ruleset: roundtable,
    clock: (() => { let t = 0; return () => (t += 1000); })(),
    stepTimeoutMs: 5_000,
  });
  runner.start({ topic: 't', participants, config: { discussionRounds: 1, reviewRounds: 1 } });
  runner.agents.set('p1', { act: async () => ({ action: 'speak', content: 'a' }) });
  runner.agents.set('p2', { act: async () => ({ action: 'speak', content: 'b' }) });
  const result = await runner.run({ maxSteps: 20 });
  ok('正常跑完', result.status === 'ended', String(result.status));
  ok('没有超时记录', result.timeouts.length === 0, JSON.stringify(result.timeouts));
  const bogus = runner.state.events.filter((e) => e.payload?.content === TURN_TIMEOUT_PLACEHOLDER);
  ok('没有占位发言混进历史', bogus.length === 0, `${bogus.length} 条`);
}

console.log('\n[6] 编排：派单失败（CDP 超时之类）不能让整场会停在 running');
{
  const participants = [
    { id: 'p1', name: '甲', seat: 1, title: '' },
    { id: 'p2', name: '乙', seat: 2, title: '' },
  ];
  const beats = [];
  const runner = new RoomRunner({
    ruleset: roundtable,
    clock: (() => { let t = 0; return () => (t += 1000); })(),
    stepTimeoutMs: 5_000,
    onHeartbeat: (b) => beats.push(b),
  });
  runner.start({ topic: 't', participants, config: { discussionRounds: 1, reviewRounds: 1 } });
  runner.agents.set('p1', { act: async () => ({ action: 'speak', content: 'a' }) });
  // 复现 2026-12-08 r3：UI 驱动 insertText 超时，抛的是不可重试的普通错误
  runner.agents.set('p2', {
    act: async () => {
      const e = new Error('任务失败：无详情');
      e.code = 'task_failed';
      e.retryable = false;
      throw e;
    },
  });
  const result = await runner.run({ maxSteps: 20 });
  ok('run 返回了（没有抛错中断）', Boolean(result));
  ok('房间到了终局', result.status === 'ended', String(result.status));
  ok('记下了失败原因，不再只有一句「无详情」',
    result.failures.length === 2 && result.failures.every((f) => f.code === 'task_failed'),
    JSON.stringify(result.failures));
  const failedSpeech = runner.state.events.filter((e) => e.type === 'speech' && e.payload?.content === TURN_FAILED_PLACEHOLDER);
  ok('失败的那一席留下占位发言，公开历史里看得见', failedSpeech.length === 2, `${failedSpeech.length} 条`);
  ok('发了 turn.failed 心跳', beats.some((b) => b.kind === 'turn.failed'));
}

console.log('\n[7] 编排：连续失败 3 席才中止（偶发失败不该判死整场）');
{
  const participants = [
    { id: 'p1', name: '甲', seat: 1, title: '' },
    { id: 'p2', name: '乙', seat: 2, title: '' },
  ];
  const runner = new RoomRunner({
    ruleset: roundtable,
    clock: (() => { let t = 0; return () => (t += 1000); })(),
    stepTimeoutMs: 5_000,
  });
  runner.start({ topic: 't', participants, config: { discussionRounds: 2, reviewRounds: 1 } });
  const boom = { act: async () => { const e = new Error('boom'); e.code = 'task_failed'; throw e; } };
  runner.agents.set('p1', boom);
  runner.agents.set('p2', boom);
  let thrown = null;
  try {
    await runner.run({ maxSteps: 20 });
  } catch (error) {
    thrown = error;
  }
  ok('连续 3 席失败后抛错中止', Boolean(thrown), String(thrown?.message));
  ok('中止时已经推进了 3 手（不是原地卡死）', runner.consecutiveFailures >= 3, String(runner.consecutiveFailures));
}

{
  let sawSignal = 'unset';
  const fakeFetch = async (url, init) => {
    sawSignal = init?.signal ? 'has' : 'none';
    return { status: 200, text: async () => JSON.stringify({ drivers: [] }), headers: new Map() };
  };
  const client = new WorkbenchHttpClient({ fetchImpl: fakeFetch, requestTimeoutMs: 0 });
  await client.listDrivers();
  const runner = new RoomRunner({ ruleset: roundtable, clock: () => 1, stepTimeoutMs: 0 });
  const participants = [
    { id: 'p1', name: '甲', seat: 1, title: '' },
    { id: 'p2', name: '乙', seat: 2, title: '' },
  ];
  runner.start({ topic: 't', participants, config: { discussionRounds: 1, reviewRounds: 1 } });
  runner.agents.set('p1', { act: async () => ({ action: 'speak', content: 'a' }) });
  runner.agents.set('p2', { act: async () => ({ action: 'speak', content: 'b' }) });
  const result = await runner.run({ maxSteps: 20 });
  ok('请求层没有塞 signal', sawSignal === 'none', sawSignal);
  ok('不设上限时正常跑完、无超时记录', result.status === 'ended' && result.timeouts.length === 0);
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 通过 / ${fail} 失败`);
if (fail) {
  console.log('失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}

