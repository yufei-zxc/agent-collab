#!/usr/bin/env node
/**
 * 核心一定向验证测试（含通用 resourceKey 窗口分锁与共享锁排队）：
 *  1. resolveResourceKey 通用规则（零厂商硬编码）与 ResourceLockManager（idle / locked / unknown、三种确定性恢复）；
 *  2. MCP ask_agents + get_task_status 端到端闭环：
 *     - 异步立即返回 taskId；
 *     - 2 个延迟 800ms 的中立非 GUI Agent（agent1 / agent2）真并发（总耗时接近单任务）；
 *     - 缺省 outputPath 自动生成并真实落盘；
 *     - 失败隔离 & 超时隔离；
 *     - 求助深度限制（depth >= 1 与 parentTaskId 嵌套拦截）；
 *  3. 通用资源锁并发放行验证：
 *     - 2 个不同 GUI 窗口成员（gui-win-1 / gui-win-2，各延迟 600ms）按默认 window:<id> 分锁真并发；
 *     - 2 个显式共享 resourceKey='desktop:global' 的成员自动排队串行（并发度恒 <= 1）且均成功；
 *     - 某窗口超时未确认停止 -> 仅该窗口锁转 unknown（绝不放锁），不影响另一窗口并发；
 *     - GET /api/formation/engine/locks 与 POST /api/formation/engine/locks/reset（probe / manual）确定性恢复。
 *
 * 跑法：node tests/mcp-ask-agents.mjs
 */
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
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
import { TaskEngine } from '../src/formation/task-engine.mjs';
import { LOCK_STATE, ResourceLockManager, resolveResourceKey, invokeAgent } from '../src/core/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = join(HERE, '..', 'src', 'mcp', 'mcp-server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}${detail ? ` (${detail})` : ''}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

class SimulatedWindowDriver extends MemberBase {
  constructor(id, { kind = 'doubao', latencyMs = 600, resourceKey, sharedTracker = null, hangMode = false } = {}) {
    super({ id, kind, capabilities: ['file-write'] });
    this.latencyMs = latencyMs;
    if (resourceKey !== undefined) this.resourceKey = resourceKey;
    this.sharedTracker = sharedTracker;
    this.hangMode = hangMode;
    this.working = false;
  }

  async health() {
    return { ok: true, detail: `${this.id} ready`, meta: { working: this.working } };
  }

  async assign(task) {
    if (this.sharedTracker) {
      this.sharedTracker.active += 1;
      this.sharedTracker.maxActive = Math.max(this.sharedTracker.maxActive, this.sharedTracker.active);
    }
    const handle = { handleId: `${this.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, assignedAt: Date.now() };
    this._jobs.set(handle.handleId, {
      task,
      doneAt: Date.now() + this.latencyMs,
      settled: false,
      aborted: false,
    });
    return handle;
  }

  async readResult(handle) {
    const job = this._jobs.get(handle?.handleId);
    if (!job) return { status: 'failed', message: 'unknown handle' };
    if (job.aborted) return { status: 'failed', message: 'aborted' };
    if (this.hangMode) return { status: 'running' };
    if (Date.now() < job.doneAt) return { status: 'running' };
    if (!job.settled) {
      job.settled = true;
      mkdirSync(dirname(job.task.outputPath), { recursive: true });
      writeFileSync(job.task.outputPath, `# ${job.task.title}\n\nby ${this.id}\n`, 'utf8');
      if (this.sharedTracker) this.sharedTracker.active = Math.max(0, this.sharedTracker.active - 1);
    }
    return { status: 'done', artifactPath: job.task.outputPath, message: `done by ${this.id}` };
  }

  async abort(handle) {
    const job = this._jobs.get(handle?.handleId);
    if (job && !job.settled) {
      job.aborted = true;
      job.settled = true;
      if (this.sharedTracker) this.sharedTracker.active = Math.max(0, this.sharedTracker.active - 1);
    }
    return { ok: true, detail: '已停止跟踪（客户端侧任务可能仍在运行，需人工确认）' };
  }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-core1-'));

console.log('\n[1] resolveResourceKey 通用规则 & ResourceLockManager 状态机验证');
{
  ok('非 GUI 成员默认 resourceKey 为 null（无锁并发）', resolveResourceKey({ id: 'api-1', kind: 'openai-compatible' }) === null);
  ok('GUI 窗口成员默认按 window:<id> 分锁', resolveResourceKey({ id: 'win-alpha', kind: 'doubao' }) === 'window:win-alpha');
  ok('显式 spec.resourceKey 覆盖默认（可按需共享 desktop:global）', resolveResourceKey({ id: 'win-alpha', kind: 'doubao' }, { spec: { resourceKey: 'desktop:global' } }) === 'desktop:global');
  ok('显式 spec.resourceKey=none / null 放行无锁', resolveResourceKey({ id: 'win-alpha', kind: 'doubao' }, { spec: { resourceKey: 'none' } }) === null && resolveResourceKey({ id: 'win-alpha', kind: 'doubao' }, { spec: { resourceKey: null } }) === null);

  const locks = new ResourceLockManager({ pid: process.pid });
  const a1 = locks.acquire('window:a', { ownerId: 't1', driverId: 'd1' });
  const a2 = locks.acquire('window:b', { ownerId: 't2', driverId: 'd2' });
  const a1Busy = locks.acquire('window:a', { ownerId: 't3', driverId: 'd1' });
  ok('不同 resourceKey 可独立加锁，同 key 互斥返回 RESOURCE_LOCK_BUSY', a1.ok && a2.ok && !a1Busy.ok && a1Busy.code === 'RESOURCE_LOCK_BUSY');
  locks.release('window:a', { ownerId: 't1', confirmed: true });
  locks.release('window:b', { ownerId: 't2', confirmed: true });
  ok('确认停止后释放回 idle', locks.get('window:a').state === LOCK_STATE.IDLE && locks.get('window:b').state === LOCK_STATE.IDLE);

  // GUI 超时且 abort 未确认停止 -> 锁进入 unknown，绝不放锁
  const gui = new SimulatedWindowDriver('sim-gui', { hangMode: true });
  const invRes = await invokeAgent(
    gui,
    { agentId: gui.id, taskId: 'gui-t1', prompt: '超时未确认停止验证', timeoutMs: 120 },
    { sessionsRoot: join(TMP, 'unit-sessions'), resourceKey: 'desktop:global', locks, pollIntervalMs: 30 },
  );
  ok('GUI 超时且未确认停止 -> invoke 返回 status=unknown & abortConfirmed=false', invRes.status === 'unknown' && invRes.abortConfirmed === false, `status=${invRes.status}`);
  ok('资源锁进入 unknown（不自动放锁）', locks.get('desktop:global').state === LOCK_STATE.UNKNOWN);
  const blocked = locks.acquire('desktop:global', { ownerId: 'gui-t2', driverId: gui.id });
  ok('unknown 状态下后续同 resourceKey 请求被拦截（RESOURCE_LOCK_UNKNOWN）', !blocked.ok && blocked.code === 'RESOURCE_LOCK_UNKNOWN', blocked.code);

  // 三种确定性恢复路径
  const probeBusy = await locks.recoverByHealthProbe('desktop:global', async () => ({ idle: false, detail: 'still working' }));
  ok('探活未确认空闲时维持 unknown', probeBusy.recovered === false && locks.get('desktop:global').state === LOCK_STATE.UNKNOWN);
  const probeIdle = await locks.recoverByHealthProbe('desktop:global', async () => ({ idle: true, detail: 'idle' }));
  ok('探活确认空闲后复位 idle 且可再次加锁', probeIdle.recovered === true && locks.get('desktop:global').state === LOCK_STATE.IDLE && locks.acquire('desktop:global', { ownerId: 'gui-t3' }).ok);

  locks.release('desktop:global', { ownerId: 'gui-t3', confirmed: false, reason: 'manual-test' });
  locks.forceReset('desktop:global', { by: 'operator', reason: 'confirmed-idle' });
  ok('forceReset 人工显式解锁复位 idle', locks.get('desktop:global').state === LOCK_STATE.IDLE);

  locks.acquire('desktop:global', { ownerId: 'stale-owner', pid: 999999 });
  const cleared = locks.clearStalePid('desktop:global', { isPidAlive: () => false });
  ok('clearStalePid 清理死进程残留复位 idle', cleared.cleared === true && locks.get('desktop:global').state === LOCK_STATE.IDLE);

  const defaultEngine = new TaskEngine({ path: join(TMP, 'default-eng', 'tasks.json') });
  ok('TaskEngine 全局默认 concurrency 保持为 1', defaultEngine.concurrency === 1, `concurrency=${defaultEngine.concurrency}`);
  defaultEngine.close();
}

console.log('\n[2] MCP ask_agents + get_task_status：非 GUI 真并发 / 窗口分锁并发 / 共享锁排队 / 深度拦截 / 锁恢复');
let panel = null;
let mcpProc = null;
try {
  const sharedTracker = { active: 0, maxActive: 0 };
  const guiHang = new SimulatedWindowDriver('gui-hang', { kind: 'doubao', latencyMs: 120, hangMode: true });
  const drivers = [
    new MockDriver({ id: 'agent1', latencyMs: 800, persona: '中立成员1' }),
    new MockDriver({ id: 'agent2', latencyMs: 800, persona: '中立成员2' }),
    new MockDriver({ id: 'agent-fast', latencyMs: 120, persona: '快速成员' }),
    new MockDriver({ id: 'agent-fail', latencyMs: 100, faultMode: 'fail', persona: '故障成员' }),
    new MockDriver({ id: 'agent-slow', latencyMs: 3000, persona: '慢速成员' }),
    new SimulatedWindowDriver('gui-win-1', { kind: 'doubao', latencyMs: 600 }),
    new SimulatedWindowDriver('gui-win-2', { kind: 'workbuddy', latencyMs: 600 }),
    new SimulatedWindowDriver('shared-a', { kind: 'doubao', latencyMs: 260, resourceKey: 'desktop:global', sharedTracker }),
    new SimulatedWindowDriver('shared-b', { kind: 'workbuddy', latencyMs: 260, resourceKey: 'desktop:global', sharedTracker }),
    guiHang,
  ];
  const driverSpecs = drivers.map((d) => ({
    id: d.id,
    kind: d.kind,
    enabled: true,
    ...(d.resourceKey !== undefined ? { resourceKey: d.resourceKey } : {}),
  }));
  const controller = new CollabController({
    drivers,
    sessionsRoot: join(TMP, 'sessions'),
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  panel = createPanelServer({
    controller,
    driverSpecs,
    sessionsRoot: join(TMP, 'sessions'),
    configDir: join(TMP, 'config'),
    engineTimeoutMs: 10000,
    dynamicTickIntervalMs: 0,
  });
  const srv = await panel.listen(0);
  const api = async (method, path, body) => {
    const res = await fetch(srv.url + path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  mcpProc = spawn(process.execPath, [MCP_SERVER], {
    env: {
      ...process.env,
      AGENT_COLLAB_PANEL_URL: srv.url,
      AGENT_COLLAB_SESSIONS: join(TMP, 'sessions'),
      AGENT_COLLAB_MCP_AUDIT_LOG: join(TMP, 'mcp-audit.jsonl'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: mcpProc.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    try {
      const m = JSON.parse(line);
      if (m.id !== undefined && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    } catch { /* ignore */ }
  });
  let seq = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    seq += 1;
    const id = seq;
    const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 15000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const callTool = async (name, args) => {
    const m = await rpc('tools/call', { name, arguments: args });
    const text = m?.result?.content?.[0]?.text ?? '';
    let data = null;
    try { data = JSON.parse(text); } catch { /* ignore */ }
    return { isError: Boolean(m?.result?.isError), data, text };
  };
  const pollBatchDone = async (taskId, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = (await callTool('get_task_status', { taskId })).data;
      if (last?.done) return last;
      await sleep(35);
    }
    return last;
  };

  await rpc('initialize', { protocolVersion: '2025-03-26' });
  const listRes = await rpc('tools/list', {});
  const toolNames = (listRes.result?.tools ?? []).map((t) => t.name);
  ok('tools/list 已注册 ask_agents 与 get_task_status', toolNames.includes('ask_agents') && toolNames.includes('get_task_status'));

  // 2a. 非 GUI 真并发（2 个 800ms 任务）+ 异步立即返回 + 自动补 outputPath
  const tStart = Date.now();
  const dispatched = await callTool('ask_agents', {
    tasks: [
      { agentId: 'agent1', title: '并发任务1', prompt: '请 agent1 输出并行测试结论 A' },
      { agentId: 'agent2', title: '并发任务2', prompt: '请 agent2 输出并行测试结论 B' },
    ],
  });
  const callReturnMs = Date.now() - tStart;
  ok('ask_agents 立即异步返回 taskId（不阻塞等待 800ms）', !dispatched.isError && Boolean(dispatched.data?.taskId) && callReturnMs < 400, `returnMs=${callReturnMs}ms taskId=${dispatched.data?.taskId}`);
  ok('初始返回含 2 个子任务且携带 depth=1', dispatched.data?.subtasks?.length === 2 && dispatched.data.subtasks.every((s) => s.depth === 1));

  const polled = await pollBatchDone(dispatched.data.taskId);
  const totalConcurrentMs = Date.now() - tStart;
  ok('非 GUI 真并发：2 个 800ms 任务总耗时接近单任务而非叠加（<1450ms）', polled?.done === true && totalConcurrentMs >= 750 && totalConcurrentMs < 1450, `totalMs=${totalConcurrentMs}ms`);
  const s1 = polled?.subtasks?.find((s) => s.agentId === 'agent1');
  const s2 = polled?.subtasks?.find((s) => s.agentId === 'agent2');
  ok('两个子任务均 succeeded 且返回两份独立输出', s1?.status === 'succeeded' && s2?.status === 'succeeded' && String(s1?.output).includes('并发任务1') && String(s2?.output).includes('并发任务2'));
  ok('缺省 outputPath 自动生成且真实产物文件可读', Boolean(s1?.outputPath && s2?.outputPath) && existsSync(s1.outputPath) && existsSync(s2.outputPath) && readFileSync(s1.outputPath, 'utf8').includes('并发任务1'));

  // 2b. 失败隔离 & 超时隔离
  const failBatch = await callTool('ask_agents', {
    tasks: [
      { agentId: 'agent-fast', title: '正常任务', prompt: '正常执行' },
      { agentId: 'agent-fail', title: '必败任务', prompt: '模拟失败' },
    ],
  });
  const failPolled = await pollBatchDone(failBatch.data.taskId);
  const fOk = failPolled?.subtasks?.find((s) => s.agentId === 'agent-fast');
  const fBad = failPolled?.subtasks?.find((s) => s.agentId === 'agent-fail');
  ok('故障隔离：agent-fail 失败不影响 agent-fast 成功', failPolled?.status === 'partial' && fOk?.status === 'succeeded' && fBad?.status === 'failed');

  const timeoutBatch = await callTool('ask_agents', {
    tasks: [
      { agentId: 'agent-fast', title: '快任务', prompt: '快速完成', timeoutMs: 3000 },
      { agentId: 'agent-slow', title: '超时任务', prompt: '慢任务触发超时', timeoutMs: 250 },
    ],
  });
  const timeoutPolled = await pollBatchDone(timeoutBatch.data.taskId);
  const tOk = timeoutPolled?.subtasks?.find((s) => s.agentId === 'agent-fast');
  const tOut = timeoutPolled?.subtasks?.find((s) => s.agentId === 'agent-slow');
  ok('超时隔离：agent-slow 超时不影响 agent-fast 成功', timeoutPolled?.status === 'partial' && tOk?.status === 'succeeded' && tOut?.status === 'timeout');

  // 2c. 求助深度限制拦截
  const depthBlocked = await callTool('ask_agents', {
    depth: 1,
    tasks: [{ agentId: 'agent1', prompt: '嵌套求助应被拒' }],
  });
  ok('depth=1 再次调用 ask_agents 直接拦截（HELP_DEPTH_EXCEEDED）', depthBlocked.isError === true && depthBlocked.data?.code === 'HELP_DEPTH_EXCEEDED');

  const parentBlocked = await callTool('ask_agents', {
    parentTaskId: s1.subtaskId,
    tasks: [{ agentId: 'agent2', prompt: '通过 parentTaskId 嵌套求助应被拒' }],
  });
  ok('携带子任务 parentTaskId 再次调用 ask_agents 被服务端拦截', parentBlocked.isError === true && parentBlocked.data?.code === 'HELP_DEPTH_EXCEEDED');

  // 2d. 通用窗口分锁放行 GUI 并发（gui-win-1 & gui-win-2 各 600ms，不同 window:<id> 锁真并发）
  const winT0 = Date.now();
  const winBatch = await callTool('ask_agents', {
    tasks: [
      { agentId: 'gui-win-1', title: '窗口1任务', prompt: '在窗口1执行' },
      { agentId: 'gui-win-2', title: '窗口2任务', prompt: '在窗口2执行' },
    ],
  });
  const winPolled = await pollBatchDone(winBatch.data.taskId);
  const winElapsed = Date.now() - winT0;
  const w1 = winPolled?.subtasks?.find((s) => s.agentId === 'gui-win-1');
  const w2 = winPolled?.subtasks?.find((s) => s.agentId === 'gui-win-2');
  ok('不同 GUI 窗口自动分配独立 window:<id> 锁并真并发（2×600ms < 1100ms）', winPolled?.status === 'succeeded' && w1?.resourceKey === 'window:gui-win-1' && w2?.resourceKey === 'window:gui-win-2' && winElapsed >= 550 && winElapsed < 1100, `elapsed=${winElapsed}ms, keys=${w1?.resourceKey}/${w2?.resourceKey}`);

  // 2e. 显式共享 resourceKey='desktop:global' 自动排队串行，不重叠、双成功
  const shT0 = Date.now();
  const shBatch = await callTool('ask_agents', {
    tasks: [
      { agentId: 'shared-a', title: '共享桌面A', prompt: '排队任务A' },
      { agentId: 'shared-b', title: '共享桌面B', prompt: '排队任务B' },
    ],
  });
  const shPolled = await pollBatchDone(shBatch.data.taskId);
  const shElapsed = Date.now() - shT0;
  ok('共享同一 resourceKey 的成员自动排队串行（maxActive=1）且均 succeeded', shPolled?.status === 'succeeded' && sharedTracker.maxActive === 1 && shElapsed >= 480, `maxActive=${sharedTracker.maxActive}, elapsed=${shElapsed}ms`);

  // 2f. 单窗口超时未确认停止 -> 仅该窗口锁转 unknown，不影响另一独立窗口；经 probe / manual API 确定性恢复
  guiHang.working = true;
  const unkBatch = await callTool('ask_agents', {
    tasks: [
      { agentId: 'gui-hang', title: '超时窗口任务', prompt: '会超时的窗口', timeoutMs: 220 },
      { agentId: 'gui-win-2', title: '正常窗口任务', prompt: '独立窗口应不受影响', timeoutMs: 3000 },
    ],
  });
  const unkPolled = await pollBatchDone(unkBatch.data.taskId);
  const uHang = unkPolled?.subtasks?.find((s) => s.agentId === 'gui-hang');
  const uWin2 = unkPolled?.subtasks?.find((s) => s.agentId === 'gui-win-2');
  ok('单窗口超时未确认停止不影响其他独立窗口完成', unkPolled?.status === 'partial' && uWin2?.status === 'succeeded' && uHang?.status !== 'succeeded', `hang=${uHang?.status}, win2=${uWin2?.status}`);

  const lockSnap = await api('GET', '/api/formation/engine/locks');
  ok('GET /api/formation/engine/locks 如实报告 window:gui-hang 为 unknown', lockSnap.status === 200 && lockSnap.data?.locks?.['window:gui-hang']?.state === LOCK_STATE.UNKNOWN);

  // 未恢复前再次派发给 gui-hang 必被 RESOURCE_LOCK_UNKNOWN 挡住
  const blockedBatch = await callTool('ask_agents', {
    tasks: [{ agentId: 'gui-hang', title: '被锁挡住的任务', prompt: '不应执行' }],
  });
  const blockedPolled = await pollBatchDone(blockedBatch.data.taskId);
  ok('unknown 窗口锁挡住后续同窗口派发（RESOURCE_LOCK_UNKNOWN）', blockedPolled?.subtasks?.[0]?.error?.code === 'RESOURCE_LOCK_UNKNOWN', blockedPolled?.subtasks?.[0]?.error?.code);

  // probe 探活：working=true 时拒绝恢复，working=false 后确定性恢复为 idle
  const probeBusyRes = await api('POST', '/api/formation/engine/locks/reset', { resourceKey: 'window:gui-hang', mode: 'probe' });
  ok('POST /api/formation/engine/locks/reset(probe) 在成员仍 working 时保持 unknown', probeBusyRes.status === 409 && probeBusyRes.data?.state === LOCK_STATE.UNKNOWN);

  guiHang.working = false;
  guiHang.hangMode = false;
  const probeOkRes = await api('POST', '/api/formation/engine/locks/reset', { resourceKey: 'window:gui-hang', mode: 'probe' });
  ok('POST /api/formation/engine/locks/reset(probe) 探活空闲后复位 idle', probeOkRes.status === 200 && probeOkRes.data?.recovered === true && probeOkRes.data?.state === LOCK_STATE.IDLE);

  // 恢复后再次派单给 gui-hang 成功完成
  const recoveredBatch = await callTool('ask_agents', {
    tasks: [{ agentId: 'gui-hang', title: '恢复后重派任务', prompt: '恢复正常执行' }],
  });
  const recoveredPolled = await pollBatchDone(recoveredBatch.data.taskId);
  ok('窗口锁恢复后重新派发成功完成', recoveredPolled?.status === 'succeeded' && recoveredPolled?.subtasks?.[0]?.status === 'succeeded');

  // 验证 manual 解锁接口同样可用
  const manualRes = await api('POST', '/api/formation/engine/locks/reset', { resourceKey: 'window:gui-hang', mode: 'manual', reason: 'test-manual-reset' });
  ok('POST /api/formation/engine/locks/reset(manual) 返回 idle', manualRes.status === 200 && manualRes.data?.state === LOCK_STATE.IDLE);
} finally {
  if (mcpProc) {
    try { mcpProc.kill(); } catch { /* ignore */ }
    await sleep(100);
  }
  if (panel) await panel.close();
  for (let i = 0; i < 15; i += 1) {
    try { rmSync(TMP, { recursive: true, force: true }); break; } catch { await sleep(100); }
  }
}

console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
