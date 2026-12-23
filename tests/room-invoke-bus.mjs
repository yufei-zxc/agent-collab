#!/usr/bin/env node
/**
 * 核心二定向验证测试：
 *  1. 复用 direct 规则集 + InvokeRoomAgent(task) + 自动补 outputPath 跑通多 Agent 发言回合；
 *  2. EventBus 收到全量 room.* 事件，严格携带 roomId / round / 单调递增 seq，且 replay 状态一致；
 *  3. 复用 roundtable 规则集 + InvokeRoomAgent(inline) 跑通讨论轮与总结轮；
 *  4. Hook / EventBus 订阅者与 onEvent 回调主动抛错时，会议室正常跑到 ended 不崩溃；
 *  5. ResourceLockManager 接入会议室：超时未确认停止标 unknown 且不放锁，会议不卡死在 running。
 *
 * 跑法：node tests/room-invoke-bus.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';
import { EventBus, LOCK_STATE, ResourceLockManager } from '../src/core/index.mjs';
import {
  RoomRunner,
  RoomStore,
  InvokeRoomAgent,
  direct,
  roundtable,
  replay,
  seededRandom,
} from '../src/room/index.mjs';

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

class JsonSpeechDriver extends MemberBase {
  constructor(id, { delayMs = 20, kind = 'mock' } = {}) {
    super({ id, kind, capabilities: ['text', 'file-write'] });
    this.delayMs = delayMs;
    this.turn = 0;
    this.writtenPaths = [];
  }

  async health() {
    return { ok: true, detail: `${this.id} ready` };
  }

  async assign(task) {
    this.turn += 1;
    const handle = { handleId: `${this.id}-${this.turn}`, assignedAt: Date.now() };
    this._jobs.set(handle.handleId, { task, doneAt: Date.now() + this.delayMs, turn: this.turn });
    return handle;
  }

  async readResult(handle) {
    const job = this._jobs.get(handle?.handleId);
    if (!job) return { status: 'failed', message: 'unknown handle' };
    if (Date.now() < job.doneAt) return { status: 'running' };
    const payload = JSON.stringify({ action: 'speak', content: `${this.id} 第 ${job.turn} 次发言结论` });
    mkdirSync(dirname(job.task.outputPath), { recursive: true });
    writeFileSync(job.task.outputPath, payload, 'utf8');
    this.writtenPaths.push(job.task.outputPath);
    return { status: 'done', artifactPath: job.task.outputPath, message: 'ok' };
  }

  async abort() {
    return { ok: true, confirmed: true, detail: 'aborted' };
  }

  async inlineCapture({ prompt }) {
    this.turn += 1;
    const text = `回显 ${prompt.slice(0, 12)}\n${JSON.stringify({ action: 'speak', content: `${this.id} 快聊发言 #${this.turn}` })}`;
    return { ok: true, text, elapsedMs: 10 };
  }
}

class HangingGuiDriver extends MemberBase {
  constructor(id) {
    super({ id, kind: 'doubao', capabilities: ['text'] });
  }
  async health() { return { ok: true, detail: 'hanging gui ready' }; }
  async assign(task) { return { handleId: `hang-${task.taskId}`, assignedAt: Date.now() }; }
  async readResult() { return { status: 'running' }; }
  async abort() { return { ok: true, detail: '已停止跟踪（客户端侧任务可能仍在运行，需人工确认）' }; }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-core2-'));
const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = join(HERE, '..', 'src', 'mcp', 'mcp-server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  console.log('\n[1] direct 会议室 + InvokeRoomAgent(task) + EventBus 保序信封 + replay 一致性');
  {
    const bus = new EventBus();
    const roomEnvelopes = [];
    const invokeEvents = [];
    const rawEvents = [];
    bus.on('*', (ev) => {
      if (String(ev.type).startsWith('room.')) roomEnvelopes.push(ev);
      if (String(ev.type).startsWith('invoke.')) invokeEvents.push(ev);
    });

    const d1 = new JsonSpeechDriver('agent1');
    const d2 = new JsonSpeechDriver('agent2');
    const locks = new ResourceLockManager({ events: bus });
    const store = new RoomStore(join(TMP, 'rooms'));
    const sessionsRoot = join(TMP, 'sessions');

    const participants = [
      { id: 'agent1', name: '成员一', seat: 1, persona: '' },
      { id: 'agent2', name: '成员二', seat: 2, persona: '' },
    ];
    const agents = new Map([
      ['agent1', new InvokeRoomAgent({ id: 'agent1', driver: d1, ruleset: direct, sessionsRoot, locks, resourceKey: null, eventBus: bus, mode: 'task' })],
      ['agent2', new InvokeRoomAgent({ id: 'agent2', driver: d2, ruleset: direct, sessionsRoot, locks, resourceKey: null, eventBus: bus, mode: 'task' })],
    ]);

    let now = 1000;
    const runner = new RoomRunner({
      store,
      ruleset: direct,
      agents,
      roomId: 'room-core2-direct',
      clock: () => { now += 10; return now; },
      onEvent: (e) => rawEvents.push(e),
      eventBus: bus,
      random: seededRandom(7),
    });
    runner.start({ topic: '核心二直聊验证', participants, config: { passes: 2 } });
    const summary = await runner.run({ maxSteps: 20 });

    ok('direct 会议室完整跑到 ended（2人×2遍=4步）', summary.status === 'ended' && summary.reason === 'directComplete' && summary.steps === 4, `status=${summary.status}, steps=${summary.steps}`);
    ok('自动补 outputPath 均真实落盘可读', d1.writtenPaths.length === 2 && d2.writtenPaths.length === 2 && [...d1.writtenPaths, ...d2.writtenPaths].every((p) => existsSync(p) && readFileSync(p, 'utf8').includes('"action":"speak"')));
    ok('invoke 生命周期事件已发往同一 EventBus', invokeEvents.filter((e) => e.type === 'invoke.started').length === 4 && invokeEvents.filter((e) => e.type === 'invoke.finished').length === 4);

    const seqs = roomEnvelopes.map((e) => e.seq);
    const strictlyInc = seqs.length === rawEvents.length && seqs.every((s, idx) => s === idx + 1);
    const allHaveMeta = roomEnvelopes.every((e) => e.roomId === 'room-core2-direct' && typeof e.round === 'number' && Number.isInteger(e.seq));
    ok('EventBus 事件全带 roomId/round 且 seq 严格单调递增无断号', strictlyInc && allHaveMeta, `count=${seqs.length}, seqs=${seqs.join(',')}`);

    const replayed = replay(rawEvents, direct);
    ok('replay 重建状态与 runner 终态完全一致', replayed.status === runner.state.status && replayed.endedReason === runner.state.endedReason && replayed.events.length === runner.state.events.length);
  }

  console.log('\n[2] roundtable 会议室 + InvokeRoomAgent(inline) + Hook 异常隔离');
  {
    const hookErrors = [];
    const bus = new EventBus({ onError: (err) => hookErrors.push(err.message) });
    const received = [];
    bus.on('*', () => { throw new Error('bad-plugin-hook'); });
    bus.on('room.speech', (ev) => received.push(ev));

    const d1 = new JsonSpeechDriver('agent1');
    const d2 = new JsonSpeechDriver('agent2');
    const participants = [
      { id: 'agent1', name: '成员一', seat: 1, title: '主席', persona: '' },
      { id: 'agent2', name: '成员二', seat: 2, title: '评审', persona: '' },
    ];
    const agents = new Map([
      ['agent1', new InvokeRoomAgent({ id: 'agent1', driver: d1, ruleset: roundtable, eventBus: bus, mode: 'inline' })],
      ['agent2', new InvokeRoomAgent({ id: 'agent2', driver: d2, ruleset: roundtable, eventBus: bus, mode: 'inline' })],
    ]);

    let now = 2000;
    const runner = new RoomRunner({
      store: null,
      ruleset: roundtable,
      agents,
      roomId: 'room-core2-rt',
      clock: () => { now += 10; return now; },
      onEvent: () => { throw new Error('bad-onEvent-callback'); },
      eventBus: bus,
      random: seededRandom(9),
    });
    runner.start({ topic: '核心二圆桌验证', participants, config: { rounds: 1, reviewRounds: 1, chairId: 'agent1' } });
    const summary = await runner.run({ maxSteps: 20 });

    ok('Hook 与 onEvent 主动抛错时不打崩会议室，完整跑到 ended', summary.status === 'ended' && summary.steps === 3, `status=${summary.status}, steps=${summary.steps}`);
    ok('故障 Hook 异常被隔离记录，正常订阅者完整收到 3 条 room.speech 且 seq 递增', hookErrors.length > 0 && received.length === 3 && received[0].seq < received[1].seq && received[1].seq < received[2].seq, `speeches=${received.length}, hookErrs=${hookErrors.length}`);
  }

  console.log('\n[3] 会议室接入资源锁：超时未确认停止标 unknown 且挡住同 resourceKey，会议不挂死');
  {
    const bus = new EventBus();
    const locks = new ResourceLockManager({ events: bus });
    const hangGui = new HangingGuiDriver('gui-seat-1');
    const peerGui = new JsonSpeechDriver('gui-seat-2', { kind: 'doubao' });
    const participants = [
      { id: 'p1', name: 'GUI席1', seat: 1, persona: '' },
      { id: 'p2', name: 'GUI席2', seat: 2, persona: '' },
    ];
    const agents = new Map([
      ['p1', new InvokeRoomAgent({ id: 'p1', driver: hangGui, ruleset: direct, sessionsRoot: join(TMP, 'sessions-lock'), locks, resourceKey: 'desktop:global', eventBus: bus, timeoutMs: 120, pollIntervalMs: 30, maxAttempts: 1 })],
      ['p2', new InvokeRoomAgent({ id: 'p2', driver: peerGui, ruleset: direct, sessionsRoot: join(TMP, 'sessions-lock'), locks, resourceKey: 'desktop:global', eventBus: bus, timeoutMs: 500, pollIntervalMs: 30, maxAttempts: 1 })],
    ]);

    let now = 3000;
    const runner = new RoomRunner({
      store: null,
      ruleset: direct,
      agents,
      roomId: 'room-core2-lock',
      clock: () => { now += 10; return now; },
      eventBus: bus,
      random: seededRandom(11),
    });
    runner.start({ topic: '资源锁联动验证', participants, config: { passes: 1 } });
    const summary = await runner.run({ maxSteps: 10 });

    ok('p1 超时未确认停止后锁保持 unknown（绝不放锁）', locks.get('desktop:global').state === LOCK_STATE.UNKNOWN);
    ok('p2 复用同一 resourceKey 时被 RESOURCE_LOCK_UNKNOWN 拦截并记入 failures', summary.failures.some((f) => f.actorId === 'p1' && f.code === 'delivery_unknown') && summary.failures.some((f) => f.actorId === 'p2' && f.code === 'RESOURCE_LOCK_UNKNOWN'), JSON.stringify(summary.failures.map((f) => ({ actorId: f.actorId, code: f.code }))));
    ok('整场会议正常收尾为 ended，未卡死在 running', summary.status === 'ended', `status=${summary.status}`);
  }

  console.log('\n[4] 端到端：MCP start_room + get_room_status + 面板统一底座 EventBus & 共享锁');
  let panel = null;
  let mcpProc = null;
  try {
    const busEvents = [];
    const d1 = new JsonSpeechDriver('agent1', { delayMs: 40 });
    const d2 = new JsonSpeechDriver('agent2', { delayMs: 40 });
    const sessionsRoot = join(TMP, 'e2e-sessions');
    const controller = new CollabController({
      drivers: [d1, d2],
      sessionsRoot,
      notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'e2e-outbox.jsonl') }),
    });
    controller.events.on('*', (ev) => {
      if (String(ev?.type ?? '').startsWith('room.')) busEvents.push(ev);
    });
    panel = createPanelServer({
      controller,
      sessionsRoot,
      configDir: join(TMP, 'e2e-config'),
      dynamicTickIntervalMs: 0,
    });
    const srv = await panel.listen(0);

    mcpProc = spawn(process.execPath, [MCP_SERVER], {
      env: {
        ...process.env,
        AGENT_COLLAB_PANEL_URL: srv.url,
        AGENT_COLLAB_SESSIONS: sessionsRoot,
        AGENT_COLLAB_MCP_AUDIT_LOG: join(TMP, 'e2e-mcp-audit.jsonl'),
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

    await rpc('initialize', { protocolVersion: '2025-03-26' });
    const listRes = await rpc('tools/list', {});
    const toolNames = (listRes.result?.tools ?? []).map((t) => t.name);
    ok('MCP tools/list 已注册 start_room 与 get_room_status', toolNames.includes('start_room') && toolNames.includes('get_room_status'));

    // 4a. MCP 发起 direct 会议室（传中立字符串成员），异步立即返回 roomId
    const t0 = Date.now();
    const started = await callTool('start_room', {
      topic: 'MCP 直聊端到端验证',
      format: 'direct',
      passes: 1,
      members: ['agent1', 'agent2'],
    });
    const startMs = Date.now() - t0;
    ok('start_room 立即异步返回 roomId', !started.isError && Boolean(started.data?.roomId) && startMs < 2000, `startMs=${startMs}ms roomId=${started.data?.roomId}`);

    let statusRes = null;
    for (let i = 0; i < 80; i += 1) {
      statusRes = (await callTool('get_room_status', { roomId: started.data.roomId })).data;
      if (statusRes?.done) break;
      await sleep(50);
    }
    ok('get_room_status 轮询到 ended 且拿到 2 条完整发言', statusRes?.done === true && statusRes?.status === 'ended' && statusRes?.speechCount === 2, `status=${statusRes?.status}, speeches=${statusRes?.speechCount}`);
    const directBus = busEvents.filter((e) => e.roomId === started.data.roomId);
    const directSeqOk = directBus.length > 0 && directBus.every((e, i) => e.seq === i + 1 && typeof e.round === 'number');
    ok('面板建房事件已汇入共享 EventBus 且按 roomId/seq 严格递增', directSeqOk, `events=${directBus.length}`);

    // 4b. MCP 发起 roundtable 会议室（对象成员，不传 title 自动兜底）
    const rtStarted = await callTool('start_room', {
      topic: 'MCP 圆桌端到端验证',
      format: 'roundtable',
      rounds: 1,
      reviewRounds: 1,
      members: [
        { agentId: 'agent1', name: '方案甲' },
        { agentId: 'agent2', name: '评审乙' },
      ],
    });
    ok('start_room 支持 roundtable 自动补职位并返回 roomId', !rtStarted.isError && Boolean(rtStarted.data?.roomId));
    let rtStatus = null;
    for (let i = 0; i < 100; i += 1) {
      rtStatus = (await callTool('get_room_status', { roomId: rtStarted.data.roomId })).data;
      if (rtStatus?.done) break;
      await sleep(50);
    }
    ok('roundtable 通过 MCP 跑通讨论+总结轮至 ended（3 条发言）', rtStatus?.done === true && rtStatus?.status === 'ended' && rtStatus?.speechCount === 3, `status=${rtStatus?.status}, speeches=${rtStatus?.speechCount}`);
  } finally {
    if (mcpProc) {
      try { mcpProc.kill(); } catch { /* ignore */ }
      await sleep(80);
    }
    if (panel) await panel.close();
  }
} finally {
  for (let i = 0; i < 15; i += 1) {
    try { rmSync(TMP, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 80)); }
  }
}

console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
