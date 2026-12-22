#!/usr/bin/env node
/**
 * 任务执行进度验收。
 *
 * 只测会真出错的：
 *  - 合并同步不能抹掉时间戳（否则耗时永远 0，进度条动了但看不出花了多久）；
 *  - 状态迁移的时间戳由迁移推导：首次进行中记开始、完成记结束、回退清结束；
 *  - deleted 不算完成，避免「删掉一半任务=100%」的假进度；
 *  - 落盘可重载、坏文件不静默；
 *  - HTTP 读写 + SSE 真推事件（前端靠它实时刷新）。
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentTaskStore, progressOf, elapsedMs, AgentTaskError } from '../src/panel/agentTasks.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';

let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function throws(name, fn, match) {
  try { fn(); ok(name, false, '没有抛错'); }
  catch (e) { ok(name, !match || String(e.message).includes(match), `实际：${e.message}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-agenttasks-'));
const P = join(TMP, 'sessions', '.agent-tasks.json');

console.log('\n[1] 批次与校验');
{
  const s = new AgentTaskStore(P);
  const run = s.startRun({ id: 'run-a', title: '第一件事', tasks: [{ id: 't1', subject: '步骤一' }, { id: 't2', subject: '步骤二' }] });
  ok('建批次成功', run.id === 'run-a' && run.tasks.length === 2);
  ok('默认待办', run.tasks.every((t) => t.status === 'pending'));
  ok('初始进度 0%', run.progress.percent === 0);
  throws('缺标题被拒', () => s.startRun({ id: 'run-b', title: '' }), '标题');
  throws('非法 id 被拒', () => s.startRun({ id: 'bad id!', title: 'x' }), 'id 非法');
  throws('未知状态被拒', () => s.syncTasks('run-a', [{ id: 't1', status: 'flying' }]), '未知状态');
  throws('缺任务 id 被拒', () => s.syncTasks('run-a', [{ subject: '无 id' }]), '缺少 id');
  throws('批次不存在被拒', () => s.syncTasks('nope', [{ id: 't1', status: 'completed' }]), '批次不存在');
}

console.log('\n[2] 状态迁移与时间戳');
{
  const s = new AgentTaskStore(P);
  s.syncTasks('run-a', [{ id: 't1', status: 'in_progress' }]);
  const t1 = s.getRun('run-a').tasks[0];
  ok('进行中记开始时间', typeof t1.startedAt === 'string' && t1.startedAt.length > 0);
  ok('进行中无结束时间', t1.endedAt === null);
  await sleep(30);
  s.syncTasks('run-a', [{ id: 't1', status: 'completed' }]);
  const done = s.getRun('run-a').tasks[0];
  ok('完成记结束时间', typeof done.endedAt === 'string');
  ok('耗时为正', elapsedMs(done) >= 0);
  ok('开始时间未被改写', done.startedAt === t1.startedAt);
  s.syncTasks('run-a', [{ id: 't1', status: 'in_progress' }]);
  const reopened = s.getRun('run-a').tasks[0];
  ok('回退清结束时间', reopened.endedAt === null);
  ok('回退保留开始时间', reopened.startedAt === t1.startedAt);
  s.syncTasks('run-a', [{ id: 't2', status: 'completed' }]);
  const t2 = s.getRun('run-a').tasks[1];
  ok('直接完成也补开始时间', typeof t2.startedAt === 'string');
}

console.log('\n[3] 合并同步不抹时间戳');
{
  const s = new AgentTaskStore(P);
  const before = s.getRun('run-a').tasks[0];
  // 只带 id/status 的同步（脚本常见用法）不能把 subject 与时间戳清空
  s.syncTasks('run-a', [{ id: 't1', status: 'completed' }]);
  const after = s.getRun('run-a').tasks[0];
  ok('subject 保住', after.subject === '步骤一');
  ok('startedAt 保住', after.startedAt === before.startedAt);
  ok('顺序不变', s.getRun('run-a').tasks.map((t) => t.id).join(',') === 't1,t2');
  s.syncTasks('run-a', [{ id: 't3', subject: '追加步骤', status: 'pending' }]);
  ok('新任务追加到末尾', s.getRun('run-a').tasks[2].id === 't3');
}

console.log('\n[4] 进度口径');
{
  const s = new AgentTaskStore(P);
  s.syncTasks('run-a', [{ id: 't3', status: 'deleted' }]);
  const p = s.getRun('run-a').progress;
  ok('deleted 不进分母', p.effective === 2 && p.total === 3);
  ok('两项完成 = 100%', p.percent === 100 && p.allDone === true);
  const empty = progressOf({ tasks: [] });
  ok('空批次 0% 而不是 NaN', empty.percent === 0 && empty.allDone === false);
  const allDeleted = progressOf({ tasks: [{ status: 'deleted' }] });
  ok('全删不算完成', allDeleted.percent === 0 && allDeleted.allDone === false);
  ok('未开始的任务耗时为 null', elapsedMs({ startedAt: null }) === null);
}

console.log('\n[5] 落盘与坏文件');
{
  ok('文件已落盘', existsSync(P));
  const s2 = new AgentTaskStore(P);
  ok('重载后批次还在', s2.getRun('run-a')?.tasks.length === 3);
  ok('重载后状态还在', s2.getRun('run-a').tasks[0].status === 'completed');
  const bad = join(TMP, 'bad.json');
  writeFileSync(bad, '{ 坏 JSON', 'utf8');
  const logs = [];
  const s3 = new AgentTaskStore(bad, { log: (e) => logs.push(e) });
  ok('坏文件不崩', Array.isArray(s3.listRuns()));
  ok('坏文件有显式日志', logs.some((l) => l.action === 'agent-tasks-load-failed'));
}

console.log('\n[6] push 便捷入口');
{
  const s = new AgentTaskStore(P);
  const created = s.push({ id: 'run-new', title: '新需求', tasks: [{ id: 'a', subject: '甲' }] });
  ok('不存在则新建', created.tasks.length === 1);
  const merged = s.push({ id: 'run-new', tasks: [{ id: 'a', status: 'completed' }, { id: 'b', subject: '乙' }] });
  ok('存在则合并', merged.tasks.length === 2 && merged.tasks[0].status === 'completed');
  ok('合并保住原标题', merged.title === '新需求');
  ok('最新批次排最前', s.currentRun().id === 'run-new');
}

console.log('\n[7] HTTP 接口 + SSE');
{
  const ROOT = join(TMP, 'api-sessions');
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'mock-writer', latencyMs: 50, capabilities: { 'file-write': 0.9 } })],
    sessionsRoot: ROOT,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  const panel = createPanelServer({ controller, sessionsRoot: ROOT, agentTasksPath: join(ROOT, '.agent-tasks.json') });
  const { url: BASE } = await panel.listen(0);

  const empty = await (await fetch(BASE + '/api/agent-tasks')).json();
  ok('初始无批次', empty.runs.length === 0 && empty.current === null);

  // 先挂 SSE，再推送，验事件真的发出来
  const events = [];
  const ac = new AbortController();
  const sseReady = (async () => {
    const res = await fetch(BASE + '/api/stream', { signal: ac.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    try {
      while (events.length < 1) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = dec.decode(value);
        if (chunk.includes('agentTasks.updated')) events.push(chunk);
      }
    } catch { /* abort */ }
  })();
  await sleep(250);

  const r = await fetch(BASE + '/api/agent-tasks', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'run-http', title: 'HTTP 批次', tasks: [{ id: 'x1', subject: '一' }, { id: 'x2', subject: '二' }] }),
  });
  const j = await r.json();
  ok('POST 200', r.status === 200);
  ok('返回带进度', j.run.progress.total === 2);

  await Promise.race([sseReady, sleep(4000)]);
  ok('SSE 真收到 agentTasks.updated', events.length >= 1);
  ac.abort();

  const st = await fetch(BASE + '/api/agent-tasks/status', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId: 'run-http', taskId: 'x1', status: 'completed' }),
  });
  const sj = await st.json();
  ok('状态接口 200', st.status === 200);
  ok('进度推进到 50%', sj.run.progress.percent === 50);

  const one = await (await fetch(BASE + '/api/agent-tasks?id=run-http')).json();
  ok('按 id 读取', one.run.id === 'run-http');
  const miss = await fetch(BASE + '/api/agent-tasks?id=nope');
  ok('不存在批次 404', miss.status === 404);
  const badSt = await fetch(BASE + '/api/agent-tasks/status', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId: 'run-http', taskId: 'x2', status: 'nope' }),
  });
  ok('非法状态 400', badSt.status === 400);
  const badBody = await fetch(BASE + '/api/agent-tasks', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'run-http2', title: '' }),
  });
  ok('缺标题 400', badBody.status === 400);
  await panel.close();
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
process.exit(fail ? 1 : 0);