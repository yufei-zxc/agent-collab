#!/usr/bin/env node
/**
 * V2 阶段 3 测试：任务引擎（TaskEngine）+ 面板引擎 API + MCP stdio 工具转发。
 * 隔离测试：临时目录 + MockDriver + 临时端口面板 + 拉起子进程 mcp-server。
 * 跑法：node tests/formation-engine.mjs
 */
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';
import { TaskEngine, EngineError, ENGINE_STATUS } from '../src/formation/task-engine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = join(HERE, '..', 'src', 'mcp', 'mcp-server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

class DownDriver extends MemberBase {
  constructor(id) { super({ id, kind: 'cli', capabilities: { 'file-write': 0.9 } }); }
  async health() { return { ok: false, detail: '连接被拒绝（模拟离线）' }; }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-engine-'));
let engineDirSeq = 0;
const freshEngineDir = () => { engineDirSeq += 1; return join(TMP, `eng${engineDirSeq}`); };

console.log('\n[1] TaskEngine 单元：幂等、队列串行、状态机');
{
  const calls = [];
  const engine = new TaskEngine({
    path: join(freshEngineDir(), 'tasks.json'),
    pollIntervalMs: 15,
    dispatcher: async (task) => {
      calls.push(task.taskId);
      await sleep(40);
      return { output: `完成：${task.title} / ${task.prompt}`, artifacts: ['/tmp/a.md'] };
    },
  });
  const r1 = engine.ask({ idempotencyKey: 'k1', targetMemberId: 'm1', title: '任务A', prompt: '做A', requesterId: 'doubao' });
  ok('ask 入队返回 taskId 与 queued/已开始', Boolean(r1.task.taskId) && r1.deduplicated === false);
  const dup = engine.ask({ idempotencyKey: 'k1', targetMemberId: 'm1', title: '任务A', prompt: '做A' });
  ok('同幂等键重复调用：返回同一任务且 deduplicated=true', dup.deduplicated === true && dup.task.taskId === r1.task.taskId);
  await sleep(10);
  const r2 = engine.ask({ idempotencyKey: 'k2', targetMemberId: 'm1', title: '任务B', prompt: '做B' });
  const r3 = engine.ask({ idempotencyKey: 'k3', targetMemberId: 'm2', title: '任务C', prompt: '做C' });
  const [t1, t2, t3] = await Promise.all([engine.waitFor(r1.task.taskId), engine.waitFor(r2.task.taskId), engine.waitFor(r3.task.taskId)]);
  ok('三任务全部 succeeded', [t1, t2, t3].every((t) => t.status === 'succeeded'), JSON.stringify([t1.status, t2.status, t3.status]));
  ok('同一成员任务串行（m1 的 A 在 B 之前开始）', t1.startedAt <= t2.startedAt);
  ok('幂等去重后只派发 3 次（A、B、C；重复键没新增一次执行）', calls.length === 3 && new Set(calls).size === 3, `calls=${calls.length}`);
  const res = engine.getResult(r1.task.taskId);
  ok('结果含摘要/正文/产物/全文长度', res.output.includes('完成：任务A') && res.summary.length > 0 && res.artifacts.includes('/tmp/a.md') && res.total > 0);
  const page1 = engine.getResult(r1.task.taskId, { offset: 0, limit: 3 });
  ok('getResult 支持分页 offset/limit 与 nextOffset', page1.output.length === 3 && page1.truncated === true && page1.nextOffset === 3);
  const page2 = engine.getResult(r1.task.taskId, { offset: page1.nextOffset, limit: 1000 });
  ok('第二页拼接后与第一页首尾相接', page2.output.startsWith('：任') || page2.output.startsWith('任') || page1.output + page2.output === res.output.slice(0, page1.output.length + page2.output.length));
  ok('审计日志落盘', existsSync(engine.auditPath) && readFileSync(engine.auditPath, 'utf8').includes('"action":"ask"'));
  engine.close();
}

console.log('\n[2] TaskEngine：超时、取消、重试、失败、重启恢复');
{
  const dir = freshEngineDir();
  let mode = 'fail';
  const engine = new TaskEngine({
    path: join(dir, 'tasks.json'), pollIntervalMs: 15,
    dispatcher: async (task) => {
      if (task.prompt === 'slow') { await sleep(500); return 'slow done'; }
      if (task.prompt === 'fail') { if (mode === 'fail') throw new EngineError('模拟失败', { code: 'MOCK_FAIL' }); return 'retry ok'; }
      if (task.prompt === 'hang') { await new Promise((r) => setTimeout(r, 100000).unref?.()); return 'never'; }
      return 'done';
    },
  });
  const slow = engine.ask({ idempotencyKey: 'slow', targetMemberId: 'm1', prompt: 'slow', timeoutMs: 60 });
  const tSlow = await engine.waitFor(slow.task.taskId);
  ok('超过 timeoutMs → status=timeout 且 error.code=TIMEOUT', tSlow.status === 'timeout' && tSlow.error?.code === 'TIMEOUT', JSON.stringify(tSlow.error));

  const failT = engine.ask({ idempotencyKey: 'fail', targetMemberId: 'm1', prompt: 'fail' });
  const tFail = await engine.waitFor(failT.task.taskId);
  ok('dispatcher 抛错 → status=failed，保留错误码', tFail.status === 'failed' && tFail.error?.code === 'MOCK_FAIL');
  mode = 'ok';
  let sideErr = null; try { engine.retry(failT.task.taskId, { by: 'test' }); } catch (e) { sideErr = e; }
  ok('已派发过的失败任务重试未确认副作用 → 409 RETRY_SIDE_EFFECT_RISK', sideErr instanceof EngineError && sideErr.status === 409 && sideErr.code === 'RETRY_SIDE_EFFECT_RISK', JSON.stringify(sideErr?.code));
  const retried = engine.retry(failT.task.taskId, { by: 'test', allowSideEffects: true });
  const tRetry = await engine.waitFor(failT.task.taskId);
  ok('retry 后重新执行 → succeeded，attempts=2', retried.ok !== false && tRetry.status === 'succeeded' && tRetry.attempts === 2);
  let againErr = null; try { engine.retry(failT.task.taskId); } catch (e) { againErr = e; }
  ok('成功任务不能重试 → 409 NOT_RETRYABLE', againErr instanceof EngineError && againErr.status === 409 && againErr.code === 'NOT_RETRYABLE');

  // 取消排队中：占住 m1 一个慢任务，另一个同成员任务只能排队
  const hang = engine.ask({ idempotencyKey: 'hang', targetMemberId: 'm1', prompt: 'hang', timeoutMs: 5000 });
  await sleep(20);
  const queued = engine.ask({ idempotencyKey: 'queued', targetMemberId: 'm1', prompt: 'ok-but-queued' });
  ok('同成员前一个在跑时后一个保持 queued', engine.get(queued.task.taskId).status === 'queued');
  const c1 = engine.cancel(queued.task.taskId, { by: 'doubao' });
  ok('取消排队中任务 → cancelled', c1.changed === true && c1.task.status === 'cancelled');
  let termErr = null; try { engine.cancel(failT.task.taskId); } catch (e) { termErr = e; }
  ok('取消已终态任务 → 409 ALREADY_TERMINAL', termErr?.code === 'ALREADY_TERMINAL');
  const c2 = engine.cancel(hang.task.taskId, { by: 'doubao' });
  const tHang = await engine.waitFor(hang.task.taskId, { timeoutMs: 2000 });
  ok('取消执行中任务 → 最终 cancelled', c2.changed === true && tHang.status === 'cancelled', tHang.status);

  // 重启恢复：正在跑的标 failed(ENGINE_RESTARTED)
  const dir2 = freshEngineDir();
  const path2 = join(dir2, 'tasks.json');
  const e2 = new TaskEngine({ path: path2, dispatcher: null });
  // 手工构造一个 running 的任务落盘
  e2.tasks.set('ft-running', {
    taskId: 'ft-running', idempotencyKey: 'r', requesterId: 'x', targetMemberId: 'm1', title: 'running', prompt: 'p',
    status: 'running', attempts: 1, maxAttempts: 3, timeoutMs: 1000, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    startedAt: new Date().toISOString(), finishedAt: null, error: null, result: null, history: [],
  });
  e2['constructor'];
  // 落盘：通过 ask 一个 queued 再手动把 running 写进去不现实，直接写文件
  const fs = await import('node:fs');
  fs.mkdirSync(dir2, { recursive: true });
  fs.writeFileSync(path2, JSON.stringify({ version: 1, queue: [], tasks: [...e2.tasks.values(), {
    taskId: 'ft-q', idempotencyKey: 'q', requesterId: 'x', targetMemberId: 'm1', title: 'q', prompt: 'p', status: 'queued', attempts: 0, maxAttempts: 3, timeoutMs: 1000, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), startedAt: null, finishedAt: null, error: null, result: null, history: [],
  }] }, null, 2));
  const e3 = new TaskEngine({ path: path2, dispatcher: async () => 'recovered-ok', pollIntervalMs: 15 });
  ok('重启后 running 任务标 failed 且错误码 ENGINE_RESTARTED', e3.get('ft-running').status === 'failed' && e3.get('ft-running').error?.code === 'ENGINE_RESTARTED');
  ok('重启后 queued 任务仍在存储里', e3.get('ft-q').status === 'queued');
  const badAsk = (() => { try { e3.ask({ targetMemberId: 'm1', prompt: 'x' }); return null; } catch (e) { return e; } })();
  ok('缺 idempotencyKey → 400 EngineError', badAsk instanceof EngineError && badAsk.field === 'idempotencyKey');
  e3.close(); engine.close();
}

console.log('\n[3] 面板引擎 API + 真实派发 MockDriver');
let panelUrl = '';
let panel = null;
let mcpProc = null;
{
  const SPECS = [
    { id: 'mock-w', kind: 'mock', enabled: true, capabilities: { 'file-write': 0.9, 'local-exec': 0.9 } },
    { id: 'mock-offline', kind: 'cli', enabled: true, capabilities: { 'file-write': 0.9 } },
    { id: 'mock-disabled', kind: 'mock', enabled: false, capabilities: { text: 0.5 } },
  ];
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'mock-w', latencyMs: 25, capabilities: SPECS[0].capabilities }), new DownDriver('mock-offline')],
    sessionsRoot: join(TMP, 'sessions'), notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  panel = createPanelServer({ controller, sessionsRoot: join(TMP, 'sessions'), configDir: join(TMP, 'config'), driverSpecs: SPECS, engineTimeoutMs: 5000 });
  const srv = await panel.listen(0);
  panelUrl = srv.url;
  const call = async (method, path, body) => {
    const res = await fetch(panelUrl + path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch { /* */ }
    return { status: res.status, data };
  };
  const ask = await call('POST', '/api/formation/engine/ask', { idempotencyKey: 'panel-1', targetMemberId: 'mock-w', prompt: '写一段测试结论', title: '引擎闭环', sessionId: 'task-9', requesterId: 'doubao', waitMs: 4000 });
  ok('POST ask（waitMs）→ 200 且成功', ask.status === 200 && ask.data?.task?.status === 'succeeded', `${ask.status} ${JSON.stringify(ask.data).slice(0, 200)}`);
  ok('结果正文含成员产出 + 产物路径', String(ask.data?.result?.output || '').includes('引擎闭环') && Array.isArray(ask.data?.task?.result?.artifacts));
  const contractRes = await call('GET', `/api/formation/engine/result?id=${ask.data.task.taskId}`);
  ok('P2-06：ask(waitMs) 内嵌 result 与 GET result 契约一致且带外层 ok', ask.data?.result?.ok === true && contractRes.data?.ok === true && JSON.stringify(ask.data.result) === JSON.stringify(contractRes.data), JSON.stringify({ askOk: ask.data?.result?.ok, getOk: contractRes.data?.ok }));
  const dup = await call('POST', '/api/formation/engine/ask', { idempotencyKey: 'panel-1', targetMemberId: 'mock-w', prompt: '写一段测试结论', title: '引擎闭环', sessionId: 'task-9', waitMs: 1000 });
  ok('重复幂等键 → deduplicated=true 且同一 taskId', dup.data?.deduplicated === true && dup.data?.task?.taskId === ask.data.task.taskId);
  ok('mock-w 的 assign 调用次数仍为 1（没有重复执行）', controller.drivers[0].calls.assign === 1, `calls=${controller.drivers[0].calls.assign}`);

  const off = await call('POST', '/api/formation/engine/ask', { idempotencyKey: 'panel-2', targetMemberId: 'mock-offline', prompt: 'x', waitMs: 3000 });
  ok('成员离线 → 任务 failed，错误码 MEMBER_OFFLINE', off.data?.task?.status === 'failed' && off.data?.task?.error?.code === 'MEMBER_OFFLINE', JSON.stringify(off.data?.task?.error));
  const dis = await call('POST', '/api/formation/engine/ask', { idempotencyKey: 'panel-3', targetMemberId: 'mock-disabled', prompt: 'x', waitMs: 3000 });
  ok('成员被禁用 → failed MEMBER_OFFLINE，错误信息写明已禁用', dis.data?.task?.status === 'failed' && dis.data?.task?.error?.code === 'MEMBER_OFFLINE' && /禁用/.test(dis.data?.task?.error?.message || ''), JSON.stringify(dis.data?.task?.error));
  const unknown = await call('POST', '/api/formation/engine/ask', { idempotencyKey: 'panel-4', targetMemberId: 'ghost', prompt: 'x', waitMs: 3000 });
  ok('不存在的成员 → failed MEMBER_OFFLINE', unknown.data?.task?.status === 'failed' && unknown.data?.task?.error?.code === 'MEMBER_OFFLINE');

  const bad = await call('POST', '/api/formation/engine/ask', { targetMemberId: 'mock-w', prompt: 'x' });
  ok('缺 idempotencyKey → 400', bad.status === 400 && bad.data?.code === 'MISSING_IDEMPOTENCY_KEY', `${bad.status} ${JSON.stringify(bad.data)}`);
  const res1 = await call('GET', `/api/formation/engine/result?id=${ask.data.task.taskId}&offset=0&limit=20`);
  ok('GET result 分页返回 nextOffset/outputLength', res1.status === 200 && res1.data?.data === undefined && res1.data?.output?.length === 20 && typeof res1.data?.total === 'number' && res1.data?.nextOffset > 0, JSON.stringify(res1.data).slice(0, 160));
  const list = await call('GET', '/api/formation/engine/tasks?sessionId=task-9');
  ok('GET tasks 按会话过滤有结果', list.data?.tasks?.length === 1 && list.data.tasks[0].taskId === ask.data.task.taskId);
  const roster = await call('GET', '/api/formation/engine/roster');
  ok('GET roster 返回真实成员状态（mock-w connected / mock-offline error / mock-disabled disabled）', roster.data?.agents?.find((a) => a.id === 'mock-w')?.status === 'connected' && roster.data?.agents?.find((a) => a.id === 'mock-offline')?.status === 'error' && roster.data?.agents?.find((a) => a.id === 'mock-disabled')?.status === 'disabled');
}

console.log('\n[4] MCP stdio：list_agents / ask_agent / get_result / cancel_task');
{
  mcpProc = spawn(process.execPath, [MCP_SERVER], { env: { ...process.env, AGENT_COLLAB_PANEL_URL: panelUrl, AGENT_COLLAB_SESSIONS: join(TMP, 'sessions'), AGENT_COLLAB_MCP_AUDIT_LOG: join(TMP, 'mcp-audit.jsonl') }, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: mcpProc.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    try { const m = JSON.parse(line); if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch { /* ignore */ }
  });
  let seq = 0;
  const rpc = (method, params) => new Promise((resolve) => {
    seq += 1; const id = seq; pending.set(id, resolve);
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const tool = async (name, args) => {
    const m = await rpc('tools/call', { name, arguments: args });
    const text = m?.result?.content?.[0]?.text ?? '';
    let data = null; try { data = JSON.parse(text); } catch { /* */ }
    return { isError: Boolean(m?.result?.isError), data, text };
  };
  const init = await rpc('initialize', { protocolVersion: '2025-03-26' });
  ok('initialize 返回 serverInfo 0.2.0', init.result?.serverInfo?.version === '0.2.0');
  const toolsList = await rpc('tools/list', {});
  const names = (toolsList.result?.tools ?? []).map((t) => t.name);
  ok('tools/list 含 5 个工具', ['hello_workspace', 'list_agents', 'ask_agent', 'get_result', 'cancel_task'].every((n) => names.includes(n)), names.join(','));

  const la = await tool('list_agents', {});
  ok('list_agents 返回真实名册', la.isError === false && la.data?.agents?.some((a) => a.id === 'mock-w' && a.status === 'connected'));
  const noKey = await tool('ask_agent', { targetMemberId: 'mock-w', prompt: 'x' });
  ok('ask_agent 缺 idempotencyKey → isError', noKey.isError === true);
  const asked = await tool('ask_agent', { idempotencyKey: 'mcp-1', targetMemberId: 'mock-w', prompt: '通过 MCP 发起的求助', title: 'MCP 闭环', sessionId: 'task-mcp', waitMs: 4000 });
  ok('ask_agent（waitMs）→ succeeded', asked.isError === false && asked.data?.task?.status === 'succeeded', asked.text.slice(0, 200));
  const askedContract = await tool('get_result', { taskId: asked.data.task.taskId });
  ok('P2-06：MCP ask_agent(waitMs) 内嵌 result 与 get_result 返回一致且带外层 ok', asked.data?.result?.ok === true && askedContract.data?.ok === true && JSON.stringify(asked.data.result) === JSON.stringify(askedContract.data), JSON.stringify({ askOk: asked.data?.result?.ok, getOk: askedContract.data?.ok }));
  const askedDup = await tool('ask_agent', { idempotencyKey: 'mcp-1', targetMemberId: 'mock-w', prompt: '通过 MCP 发起的求助', sessionId: 'task-mcp' });
  ok('ask_agent 重复幂等键 → deduplicated 且同一 taskId', askedDup.data?.deduplicated === true && askedDup.data?.task?.taskId === asked.data?.task?.taskId);
  const got = await tool('get_result', { taskId: asked.data.task.taskId, limit: 50 });
  ok('get_result 返回摘要与分页正文', got.isError === false && typeof got.data?.summary === 'string' && got.data?.output?.length <= 50 && got.data?.nextOffset !== undefined);
  const late = await tool('cancel_task', { taskId: asked.data.task.taskId });
  ok('cancel_task 对已成功任务 → isError（409 终态）', late.isError === true && late.data?.code === 'ALREADY_TERMINAL', late.text.slice(0, 120));
  mcpProc.kill();
  await sleep(100);
  if (panel) await panel.close();
}

// 面板不可达时 MCP 工具明确报错（不假装成功）
{
  mcpProc = spawn(process.execPath, [MCP_SERVER], { env: { ...process.env, AGENT_COLLAB_PANEL_URL: 'http://127.0.0.1:1', AGENT_COLLAB_MCP_AUDIT_LOG: join(TMP, 'mcp-audit.jsonl') }, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: mcpProc.stdout });
  const pending = new Map();
  rl.on('line', (line) => { try { const m = JSON.parse(line); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch { /* */ } });
  let seq = 0;
  const rpc = (method, params) => new Promise((resolve) => { seq += 1; pending.set(seq, resolve); mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: seq, method, params }) + '\n'); });
  const m = await rpc('tools/call', { name: 'list_agents', arguments: {} });
  const data = JSON.parse(m.result.content[0].text);
  ok('面板不可达 → PANEL_UNREACHABLE，isError=true', m.result.isError === true && data.error === 'PANEL_UNREACHABLE');
  mcpProc.kill();
}

for (let i = 0; i < 20; i += 1) {
  try { rmSync(TMP, { recursive: true, force: true }); break; } catch (e) {
    if (i === 19) console.warn('临时目录清理失败（不影响测试结论）：' + e.message);
    else await sleep(150);
  }
}
console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n   - ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);