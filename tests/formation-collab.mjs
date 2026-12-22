#!/usr/bin/env node
/**
 * V2 阶段 4 测试：多成员协作门禁（受限二级求助/最大次数/环路阻断/人工审批/成员忙闲与失败通知）+ 面板 API。
 * 跑法：node tests/formation-collab.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine, EngineError } from '../src/formation/task-engine.mjs';
import { COLLAB_MODES, isValidMode, listCollabModes } from '../src/formation/collab-modes.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-collab-'));
let seq = 0;
const dir = () => join(TMP, `e${seq += 1}`);

console.log('\n[1] 协作模式注册表（模式 A–D）');
{
  ok('四种协作模式齐全', ['A', 'B', 'C', 'D'].every((k) => COLLAB_MODES[k]) && listCollabModes().length === 4);
  ok('isValidMode 大小写容错、非法值拒绝', isValidMode('a') && isValidMode('D') && !isValidMode('Z') && !isValidMode(null));
}

console.log('\n[2] 受限二级求助：层级 / 次数 / 环路 / 父任务状态');
{
  const calls = [];
  const engine = new TaskEngine({
    path: join(dir(), 'tasks.json'), pollIntervalMs: 10, maxHelpDepth: 2, maxHelpCount: 3,
    dispatcher: async (task) => { calls.push(task.taskId); await sleep(15); return `done ${task.prompt}`; },
  });
  const root = engine.ask({ idempotencyKey: 'r', targetMemberId: 'm1', prompt: 'root' });
  await engine.waitFor(root.task.taskId);
  const c1 = engine.ask({ idempotencyKey: 'c1', targetMemberId: 'm2', prompt: 'child1', parentTaskId: root.task.taskId });
  await engine.waitFor(c1.task.taskId);
  ok('一级求助：helpDepth=1、rootTaskId 指向根、chain=[m1,m2]', c1.task.helpDepth === 1 && c1.task.rootTaskId === root.task.taskId && JSON.stringify(c1.task.chain) === '["m1","m2"]');
  const c2 = engine.ask({ idempotencyKey: 'c2', targetMemberId: 'm3', prompt: 'child2', parentTaskId: c1.task.taskId });
  await engine.waitFor(c2.task.taskId);
  ok('二级求助：helpDepth=2 允许', c2.task.helpDepth === 2);
  const c3Err = (() => { try { engine.ask({ idempotencyKey: 'c3', targetMemberId: 'm4', prompt: 'x', parentTaskId: c2.task.taskId }); return null; } catch (e) { return e; } })();
  ok('三级求助超限 → 409 HELP_DEPTH_EXCEEDED', c3Err?.code === 'HELP_DEPTH_EXCEEDED' && c3Err.status === 409);
  const cycErr = (() => { try { engine.ask({ idempotencyKey: 'cyc', targetMemberId: 'm1', prompt: 'x', parentTaskId: root.task.taskId }); return null; } catch (e) { return e; } })();
  ok('向求助链上已有成员再求助 → 409 HELP_CYCLE（阻断循环派活）', cycErr?.code === 'HELP_CYCLE' && cycErr.status === 409);
  // 次数上限：根任务这一棵树已用 3 个（root+c1+c2）等于 maxHelpCount=3
  const limitErr = (() => { try { engine.ask({ idempotencyKey: 'lim', targetMemberId: 'm9', prompt: 'x', parentTaskId: root.task.taskId }); return null; } catch (e) { return e; } })();
  ok('同根任务求助总数达到上限 → 409 HELP_LIMIT_EXCEEDED', limitErr?.code === 'HELP_LIMIT_EXCEEDED', limitErr?.message);
  const nfErr = (() => { try { engine.ask({ idempotencyKey: 'nf', targetMemberId: 'm2', prompt: 'x', parentTaskId: 'nope' }); return null; } catch (e) { return e; } })();
  ok('父任务不存在 → 404 PARENT_NOT_FOUND', nfErr?.code === 'PARENT_NOT_FOUND' && nfErr.status === 404);

  let release; const gate = new Promise((r) => { release = r; });
  const engine2 = new TaskEngine({ path: join(dir(), 'tasks.json'), pollIntervalMs: 10, dispatcher: async (task) => { if (task.prompt === 'wait') await gate; return 'ok'; } });
  const running = engine2.ask({ idempotencyKey: 'w', targetMemberId: 'm1', prompt: 'wait' });
  await sleep(20);
  const pnfErr = (() => { try { engine2.ask({ idempotencyKey: 'w2', targetMemberId: 'm2', prompt: 'x', parentTaskId: running.task.taskId }); return null; } catch (e) { return e; } })();
  ok('父任务未结束 → 409 PARENT_NOT_FINISHED', pnfErr?.code === 'PARENT_NOT_FINISHED');
  release();
  await engine2.waitFor(running.task.taskId);
  engine.close(); engine2.close();
}

console.log('\n[3] 人工审批：waiting_approval 批准/拒绝/超时/取消 + 忙闲统计 + 事件回调');
{
  const events = [];
  let dispatched = 0;
  const engine = new TaskEngine({
    path: join(dir(), 'tasks.json'), pollIntervalMs: 10, approvalTimeoutMs: 10000,
    dispatcher: async () => { dispatched += 1; return 'ok'; },
    onEvent: (ev) => events.push(ev),
  });
  const ap = engine.ask({ idempotencyKey: 'ap', targetMemberId: 'm1', prompt: 'write file', requiresApproval: true });
  ok('requiresApproval → 初始 waiting_approval，不派发', ap.task.status === 'waiting_approval' && ap.task.approval?.status === 'pending' && dispatched === 0);
  await sleep(30);
  ok('等待批准期间 dispatcher 没有被调用', dispatched === 0);
  const apRes = engine.approve(ap.task.taskId, { decision: 'approve', by: 'user', note: '可以改' });
  const apDone = await engine.waitFor(ap.task.taskId, { timeoutMs: 2000 });
  ok('批准后入队执行 → succeeded，approval=approved', apRes.approved === true && apDone.status === 'succeeded' && apDone.approval.status === 'approved' && dispatched === 1);
  const apAgain = (() => { try { engine.approve(ap.task.taskId, { decision: 'approve' }); return null; } catch (e) { return e; } })();
  ok('非 waiting_approval 再审批 → 409 NOT_WAITING_APPROVAL', apAgain?.code === 'NOT_WAITING_APPROVAL');

  const rej = engine.ask({ idempotencyKey: 'rej', targetMemberId: 'm1', prompt: 'x', requiresApproval: true });
  const rejRes = engine.approve(rej.task.taskId, { decision: 'reject', by: 'user', note: '不允许' });
  ok('拒绝 → cancelled，error.code=APPROVAL_REJECTED', rejRes.approved === false && rejRes.task.status === 'cancelled' && rejRes.task.error?.code === 'APPROVAL_REJECTED');

  const exp = engine.ask({ idempotencyKey: 'exp', targetMemberId: 'm1', prompt: 'x', requiresApproval: true, approvalTimeoutMs: 40 });
  await sleep(90);
  const expiredIds = engine.expireApprovals();
  const expTask = engine.get(exp.task.taskId);
  ok('审批超时 → cancelled，error.code=APPROVAL_TIMEOUT', expTask.status === 'cancelled' && expTask.error?.code === 'APPROVAL_TIMEOUT' && expTask.approval?.status === 'expired', JSON.stringify({ ids: expiredIds, s: expTask.status, e: expTask.error, ap: expTask.approval }));

  const can = engine.ask({ idempotencyKey: 'can', targetMemberId: 'm1', prompt: 'x', requiresApproval: true });
  const canRes = engine.cancel(can.task.taskId, { by: 'user' });
  ok('等待审批时可取消 → cancelled，approval=cancelled', canRes.changed === true && canRes.task.status === 'cancelled' && canRes.task.approval?.status === 'cancelled');

  const badDec = engine.ask({ idempotencyKey: 'bd', targetMemberId: 'm1', prompt: 'x', requiresApproval: true });
  const bdErr = (() => { try { engine.approve(badDec.task.taskId, { decision: 'maybe' }); return null; } catch (e) { return e; } })();
  ok('非法 decision → 400 BAD_DECISION', bdErr?.code === 'BAD_DECISION' && bdErr.status === 400);

  let release; const gate = new Promise((r) => { release = r; });
  const engineStats = new TaskEngine({ path: join(dir(), 'tasks.json'), pollIntervalMs: 10, dispatcher: async (task, { signal }) => { if (task.prompt === 'hold') await Promise.race([gate, new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))))]); return 'ok'; } });
  const hold = engineStats.ask({ idempotencyKey: 'h', targetMemberId: 'm1', prompt: 'hold' });
  await sleep(20);
  const q2 = engineStats.ask({ idempotencyKey: 'q2', targetMemberId: 'm1', prompt: 'later' });
  const q3 = engineStats.ask({ idempotencyKey: 'q3', targetMemberId: 'm1', prompt: 'approval', requiresApproval: true });
  const st = engineStats.stats();
  const m1 = st.members.find((x) => x.memberId === 'm1');
  ok('stats：m1 busy=true、runningTaskId=当前任务、queued=1、waitingApproval=1', m1.busy === true && m1.runningTaskId === hold.task.taskId && m1.queued === 1 && m1.waitingApproval === 1, JSON.stringify(m1));
  ok('stats 带求助上限配置', st.limits.maxHelpDepth !== undefined && st.limits.maxHelpCount !== undefined);
  engineStats.cancel(q2.task.taskId);
  engineStats.cancel(q3.task.taskId);
  engineStats.cancel(hold.task.taskId);
  await sleep(30);
  release();
  engine.close(); engineStats.close();
}

console.log('\n[4] 面板 API：审批 / 忙闲 / 失败通知广播 + roster 带模式');
{
  const SPECS = [{ id: 'mock-w', kind: 'mock', enabled: true, capabilities: { 'file-write': 0.9 } }, { id: 'mock-bad', kind: 'mock', enabled: true, capabilities: { text: 0.5 } }];
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'mock-w', latencyMs: 20, capabilities: SPECS[0].capabilities }), new MockDriver({ id: 'mock-bad', latencyMs: 20, faultMode: 'fail', capabilities: SPECS[1].capabilities })],
    sessionsRoot: join(TMP, 'sessions'), notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  const panel = createPanelServer({ controller, sessionsRoot: join(TMP, 'sessions'), configDir: join(TMP, 'config'), driverSpecs: SPECS, approvalTimeoutMs: 5000 });
  const { url } = await panel.listen(0);
  const call = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch { /* */ }
    return { status: res.status, data };
  };
  const roster = await call('GET', '/api/formation/engine/roster');
  ok('roster 返回四种协作模式与忙闲统计', roster.data?.modes?.length === 4 && typeof roster.data?.stats?.concurrency === 'number');
  const askAp = await call('POST', '/api/formation/engine/ask', { idempotencyKey: 'p-ap', targetMemberId: 'mock-w', prompt: '需要批准的修改', requiresApproval: true });
  ok('需审批任务返回 waiting_approval', askAp.status === 200 && askAp.data?.task?.status === 'waiting_approval');
  const balance = await call('POST', '/api/formation/engine/approve', { id: askAp.data.task.taskId, decision: 'approve', by: 'user' });
  ok('POST approve → 200 approved', balance.status === 200 && balance.data?.approved === true);
  await call('GET', `/api/formation/engine/task?id=${askAp.data.task.taskId}`);
  await sleep(250);
  const done = await call('GET', `/api/formation/engine/task?id=${askAp.data.task.taskId}`);
  ok('批准后任务执行成功', done.data?.task?.status === 'succeeded', JSON.stringify(done.data?.task?.status));
  const st = await call('GET', '/api/formation/engine/stats');
  ok('GET stats 返回 200', st.status === 200 && Array.isArray(st.data?.members));
  const bad = await call('POST', '/api/formation/engine/approve', { id: askAp.data.task.taskId, decision: 'approve' });
  ok('对已结束任务再审批 → 409', bad.status === 409 && bad.data?.code === 'NOT_WAITING_APPROVAL');
  const failAsk = await call('POST', '/api/formation/engine/ask', { idempotencyKey: 'p-fail', targetMemberId: 'mock-bad', prompt: '会失败', waitMs: 3000 });
  ok('成员执行失败 → failed（用于失败通知路径）', failAsk.data?.task?.status === 'failed');
  await panel.close();
}

for (let i = 0; i < 20; i += 1) {
  try { rmSync(TMP, { recursive: true, force: true }); break; } catch (e) {
    if (i === 19) console.warn('临时目录清理失败（不影响测试结论）：' + e.message);
    else await sleep(150);
  }
}
console.log('\n' + '='.repeat(50));
if (fail) { console.log(`失败 ${fail} 项：\n  - ${failures.join('\n   - ')}`); process.exit(1); }
console.log(`全部通过：${pass} 项`);