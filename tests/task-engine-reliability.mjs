/**
 * V3.0 阶段 2 批次 2B 验收：P2-07 ~ P2-11
 * 运行：node tests/task-engine-reliability.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TaskEngine, EngineError, ATTEMPT_STATUS, ATTEMPT_DELIVERY } from '../src/formation/task-engine.mjs';
import { DynamicCollaboration } from '../src/formation/dynamic-collab.mjs';
import { SUBTASK_STATUS } from '../src/formation/dynamic-subtask.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'task-engine-reliability-'));
let pass = 0; let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; failures.push(`${name}${detail ? ' :: ' + detail : ''}`); console.log(`  ✗ ${name}${detail ? ' :: ' + detail : ''}`); }
}
const eq = (name, actual, expected) => ok(name, JSON.stringify(actual) === JSON.stringify(expected), `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJsonl = (p) => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

const AGENTS = () => [
  { id: 'requester', name: 'requester', kind: 'doubao', status: 'connected', statusLabel: '在线', capabilities: { analysis: 0.9, 'file-write': 0.9, 'local-exec': 0.9 }, currentLoad: 0, allowedRoles: null },
  { id: 'worker', name: 'worker', kind: 'workbuddy', status: 'connected', statusLabel: '在线', capabilities: { analysis: 0.95, 'file-write': 0.95, 'local-exec': 0.9, 'gui-control': 0.9 }, currentLoad: 0, allowedRoles: null },
];
const quickDispatcher = async (task) => JSON.stringify({ status: 'COMPLETED', summary: `完成：${task.title}`, artifacts: [] });
const abortableDispatcher = (task, ctx) => new Promise((_, reject) => {
  const abort = () => reject(new EngineError('aborted', { status: 409, code: 'TASK_CANCELLED' }));
  if (ctx?.signal?.aborted) { abort(); return; }
  ctx?.signal?.addEventListener('abort', abort);
});

// ---------------------------------------------------------------------------
console.log('\n[1] P2-07 审批 TTL 重启恢复');
{
  const dir = join(TMP, 'p207'); mkdirSync(dir, { recursive: true });
  // 1.1 重启前已过期的 waiting_approval：启动立即 APPROVAL_TIMEOUT
  const p1 = join(dir, 'expired.json');
  const e1 = new TaskEngine({ path: p1, approvalTimeoutMs: 40, dispatcher: quickDispatcher });
  const a1 = e1.ask({ idempotencyKey: 'appr-exp', targetMemberId: 'worker', prompt: '等待审批', requiresApproval: true, approvalTimeoutMs: 40 }).task;
  e1.close();
  await sleep(90);
  const e2 = new TaskEngine({ path: p1, approvalTimeoutMs: 40, dispatcher: quickDispatcher });
  const r1 = e2.get(a1.taskId);
  ok('重启后已过期审批立即取消且错误码 APPROVAL_TIMEOUT', r1.status === 'cancelled' && r1.error?.code === 'APPROVAL_TIMEOUT' && r1.approval?.status === 'expired', JSON.stringify(r1.status) + ' ' + JSON.stringify(r1.error));
  eq('重复 expireApprovals 不重复终态事件', e2.expireApprovals().length, 0);
  eq('history 中只有一次 cancelled 迁移', r1.history.filter((h) => h.to === 'cancelled').length, 1);
  e2.close();

  // 1.2 未过期：重启后按剩余时间自动计时（不依赖 stats/approve 惰性触发）
  const p2 = join(dir, 'pending.json');
  const e3 = new TaskEngine({ path: p2, approvalTimeoutMs: 160, dispatcher: quickDispatcher });
  const a2 = e3.ask({ idempotencyKey: 'appr-pending', targetMemberId: 'worker', prompt: '审批未过期', requiresApproval: true, approvalTimeoutMs: 160 }).task;
  e3.close();
  await sleep(30);
  const e4 = new TaskEngine({ path: p2, approvalTimeoutMs: 160, dispatcher: quickDispatcher });
  ok('重启瞬间未过期任务保持 waiting_approval', e4.get(a2.taskId).status === 'waiting_approval');
  await sleep(220);
  const r2 = e4.get(a2.taskId);
  ok('重启后剩余 TTL 到点自动取消（无需显式调用 expireApprovals）', r2.status === 'cancelled' && r2.error?.code === 'APPROVAL_TIMEOUT', `status=${r2.status} error=${JSON.stringify(r2.error)}`);
  eq('重启后自动到期只产生一次终态迁移', r2.history.filter((h) => h.to === 'cancelled').length, 1);
  e4.close();
}

// ---------------------------------------------------------------------------
console.log('\n[2] P2-08 Attempt 最小模型与发送后断连未知态');
{
  const dir = join(TMP, 'p208'); mkdirSync(dir, { recursive: true });
  let calls = 0; let seenCtx = null;
  const engine = new TaskEngine({
    path: join(dir, 'tasks.json'), pollIntervalMs: 10,
    dispatcher: async (task, ctx) => {
      calls += 1; seenCtx = ctx;
      if (calls === 1) {
        ctx.markDelivered?.('mock-handle-1');
        ctx.markDeliveryUnknown?.('MOCK_DISCONNECT');
        throw new EngineError('发送后断连', { status: 502, code: 'DELIVERY_UNKNOWN' });
      }
      return '{"status":"COMPLETED","summary":"第二次显式重试成功","artifacts":[]}';
    },
  });
  const asked = engine.ask({ idempotencyKey: 'attempt-k1', targetMemberId: 'worker', prompt: '断连注入' }).task;
  await engine.waitFor(asked.taskId, { timeoutMs: 2000 });
  const t = engine.get(asked.taskId);
  const rec = t.attemptRecords?.[0];
  ok('发送后断连 → 任务 failed 且错误码 DELIVERY_UNKNOWN', t.status === 'failed' && t.error?.code === 'DELIVERY_UNKNOWN', JSON.stringify(t.error));
  ok('attempt 记录存在且关联 currentAttemptId/attemptId', Boolean(t.currentAttemptId) && t.currentAttemptId === seenCtx?.attemptId && t.currentAttemptId === rec?.attemptId && t.attempts === 1);
  ok('attempt 状态 delivery_unknown，delivery=unknown，保留 deliveredAt 与 finishedAt', rec?.status === ATTEMPT_STATUS.DELIVERY_UNKNOWN && rec?.delivery === ATTEMPT_DELIVERY.UNKNOWN && Boolean(rec?.deliveredAt) && Boolean(rec?.finishedAt) && rec?.errorCode === 'DELIVERY_UNKNOWN', JSON.stringify(rec));

  const dup = engine.ask({ idempotencyKey: 'attempt-k1', targetMemberId: 'worker', prompt: '断连注入' });
  ok('同幂等键重复调用去重，不重复调用 dispatcher', dup.deduplicated === true && dup.task.taskId === asked.taskId && calls === 1);
  let risky = null;
  try { engine.retry(asked.taskId); } catch (e) { risky = e; }
  ok('未知送达后普通 retry 被拒 RETRY_SIDE_EFFECT_RISK，不自动重发 prompt', risky?.code === 'RETRY_SIDE_EFFECT_RISK' && calls === 1);
  const retried = engine.retry(asked.taskId, { allowSideEffects: true, by: 'user' });
  await engine.waitFor(asked.taskId, { timeoutMs: 2000 });
  const t2 = engine.get(asked.taskId);
  ok('显式确认重试 → 新 attemptId 且旧 attempt 记录保留', t2.status === 'succeeded' && t2.attempts === 2 && t2.attemptRecords?.length === 2 && t2.attemptRecords[0].attemptId !== t2.attemptRecords[1].attemptId && t2.attemptRecords[0].status === ATTEMPT_STATUS.DELIVERY_UNKNOWN && calls === 2);
  ok('成功 attempt 状态 result_confirmed + delivery=delivered + resultPath', t2.attemptRecords[1].status === ATTEMPT_STATUS.RESULT_CONFIRMED && t2.attemptRecords[1].delivery === ATTEMPT_DELIVERY.DELIVERED && t2.attemptRecords[1].resultPath === t2.result.resultPath && Boolean(t2.attemptRecords[1].finishedAt), JSON.stringify(t2.attemptRecords[1]));
  engine.close();

  // 2.2 超时 attempt：未确认送达 → delivery=unknown，状态 timeout
  const engineT = new TaskEngine({ path: join(dir, 'timeout.json'), pollIntervalMs: 10, dispatcher: abortableDispatcher });
  const tt = engineT.ask({ idempotencyKey: 'attempt-timeout', targetMemberId: 'worker', prompt: '超时', timeoutMs: 40 }).task;
  await engineT.waitFor(tt.taskId, { timeoutMs: 2000 });
  const tout = engineT.get(tt.taskId);
  const trec = tout.attemptRecords?.[0];
  ok('超时 attempt 状态 timeout 且未确认送达标记 unknown', tout.status === 'timeout' && trec?.status === ATTEMPT_STATUS.TIMEOUT && trec?.delivery === ATTEMPT_DELIVERY.UNKNOWN && Boolean(trec?.finishedAt), JSON.stringify(trec));
  engineT.close();
}

// ---------------------------------------------------------------------------
console.log('\n[3] P2-09 父子任务与动态协作状态联动矩阵');
{
  const dir = join(TMP, 'p209'); mkdirSync(dir, { recursive: true });

  // 3.1 TaskEngine 直接父子：已取消父任务的等待审批子任务被级联取消
  const e1 = new TaskEngine({ path: join(dir, 'direct.json'), dispatcher: quickDispatcher });
  const parent = e1.ask({ idempotencyKey: 'direct-parent', targetMemberId: 'worker', prompt: '父任务', requiresApproval: true }).task;
  e1.cancel(parent.taskId, { by: 'user', note: '取消父任务' });
  const child = e1.ask({ idempotencyKey: 'direct-child', targetMemberId: 'requester', prompt: '子任务', parentTaskId: parent.taskId, requiresApproval: true }).task;
  ok('父任务终态后允许建立求助子任务（等待审批）', child.status === 'waiting_approval' && child.parentTaskId === parent.taskId);
  const cancelAgain = e1.cancel(parent.taskId, { by: 'user', note: '父任务已取消再触发级联' });
  const childAfter = e1.get(child.taskId);
  ok('父任务取消 → 级联取消等待审批子任务且无孤儿', cancelAgain.changed === false && cancelAgain.cascaded?.includes(child.taskId) && childAfter.status === 'cancelled' && childAfter.error?.code === 'CANCELLED', JSON.stringify({ cancelAgain, childAfter: childAfter.status }));
  e1.close();

  // 3.2 动态协作：父任务取消 → 级联取消请求/邀请/编队/在途子任务与其引擎任务、撤销临时权限
  let collab2 = null;
  let cascadeDone = null;
  let dynParent = null;
  const engine3 = new TaskEngine({ path: join(dir, 'dyn-tasks-3.json'), pollIntervalMs: 10, dispatcher: abortableDispatcher, onEvent: (ev) => {
    if (ev.type === 'task.transition' && ['cancelled', 'failed', 'timeout'].includes(ev.to) && collab2 && dynParent && ev.taskId === dynParent.taskId) {
      cascadeDone = collab2.onParentTaskEnded(ev.taskId, ev.to, { by: ev.by ?? 'system' });
    }
  } });
  collab2 = new DynamicCollaboration({
    dir: join(dir, 'dynamic-cancel'), engine: engine3, workspaceRoot: dir, agentsProvider: async () => AGENTS(),
    policy: { maxCollaboratorsPerParent: 2, maxBudgetUnits: 10 }, autoRecover: false,
  });
  dynParent = engine3.ask({ idempotencyKey: 'dyn-parent', targetMemberId: 'requester', prompt: '父任务求助', requiresApproval: true }).task;
  const req = await collab2.requestHelp({ parentTaskId: dynParent.taskId, requesterId: 'requester', reason: 'MISSING_CAPABILITY', requiredCapabilities: ['analysis'], taskDescription: '需要分析', expectedOutput: '结论' });
  const acc = await collab2.respondInvitation(req.invitation.invitationId, 'ACCEPT', { by: req.invitation.inviteeId });
  const sub = collab2.dispatchSubtask({ formationId: acc.formation.formationId, assigneeId: acc.formation.members[0].memberId, objective: '在途子任务', expectedOutput: '结论', allowedTools: [] }).subtask;
  await engine3.waitFor(sub.engineTaskId, { timeoutMs: 50 }).catch(() => {});
  ok('动态协作已进入 ACTIVE 且子任务在途', collab2.requests.get(req.request.requestId).status === 'ACTIVE' && collab2.subtasks.get(sub.subtaskId).status === 'DISPATCHED');
  engine3.cancel(dynParent.taskId, { by: 'user', note: '取消父任务' });
  await Promise.resolve(cascadeDone); await sleep(80);
  const reqAfter = collab2.requests.get(req.request.requestId);
  const formAfter = collab2.formations.get(acc.formation.formationId);
  const subAfter = collab2.subtasks.get(sub.subtaskId);
  const subTaskAfter = engine3.get(sub.engineTaskId);
  ok('父任务取消 → 动态请求/编队级联 CANCELLED', reqAfter.status === 'CANCELLED' && formAfter.status === 'CANCELLED', `${reqAfter.status}/${formAfter.status}`);
  ok('父任务取消 → 子任务与其引擎任务均 CANCELLED，无孤儿', subAfter.status === 'CANCELLED' && subTaskAfter?.status === 'cancelled', `${subAfter.status}/${subTaskAfter?.status}`);
  ok('父任务取消 → 临时授权已撤销', Boolean(formAfter.members[0].revokedAt && formAfter.members[0].releasedAt), JSON.stringify(formAfter.members[0]));
  const activeLeft = collab2.subtasks.list({ active: true }).filter((s) => s.formationId === formAfter.formationId);
  eq('父任务取消后该编队无活动子任务', activeLeft.length, 0);

  // 3.3 暂停规则：暂停只阻断新派单，已有子任务仍可在恢复/验证流程中收尾
  const engine4 = new TaskEngine({ path: join(dir, 'pause-tasks.json'), pollIntervalMs: 10, dispatcher: quickDispatcher });
  const collab4 = new DynamicCollaboration({ dir: join(dir, 'dynamic-pause'), engine: engine4, workspaceRoot: dir, agentsProvider: async () => AGENTS(), policy: { maxCollaboratorsPerParent: 2 }, autoRecover: false });
  const r4 = await collab4.requestHelp({ parentTaskId: 'pt-pause', requesterId: 'requester', reason: 'MISSING_CAPABILITY', requiredCapabilities: ['analysis'], taskDescription: '暂停测试', expectedOutput: '结论' });
  const a4 = await collab4.respondInvitation(r4.invitation.invitationId, 'ACCEPT', { by: r4.invitation.inviteeId });
  await collab4.pause(r4.request.requestId, { by: 'op', note: 'pause' });
  let pausedErr = null;
  try { collab4.dispatchSubtask({ formationId: a4.formation.formationId, assigneeId: a4.formation.members[0].memberId, objective: '不应派发', expectedOutput: 'x', allowedTools: [] }); } catch (e) { pausedErr = e; }
  ok('父协作 PAUSED 时拒绝新子任务派发', pausedErr?.code === 'COLLAB_NOT_ACTIVE');
  await collab4.resume(r4.request.requestId, { by: 'op' });
  const s4 = collab4.dispatchSubtask({ formationId: a4.formation.formationId, assigneeId: a4.formation.members[0].memberId, objective: '恢复后派发', expectedOutput: '结论', allowedTools: [] }).subtask;
  await engine4.waitFor(s4.engineTaskId, { timeoutMs: 2000 });
  eq('恢复后子任务可正常完成', collab4.syncSubtask(s4.subtaskId).status, SUBTASK_STATUS.RESULT_RECEIVED);
  collab4.verifySubtask(s4.subtaskId, { accepted: true, by: 'requester' });
  const done4 = await collab4.complete(r4.request.requestId, { by: 'requester' });
  ok('全部子任务验收后请求 COMPLETED 且临时授权撤销', done4.request.status === 'COMPLETED' && Boolean(done4.formations[0].members[0].revokedAt));
  engine4.close();

  // 3.4 失败/返工/迟到结果矩阵 + 双向映射一致
  const engine5 = new TaskEngine({ path: join(dir, 'matrix-tasks.json'), pollIntervalMs: 10, dispatcher: quickDispatcher });
  const collab5 = new DynamicCollaboration({ dir: join(dir, 'dynamic-matrix'), engine: engine5, workspaceRoot: dir, agentsProvider: async () => AGENTS(), policy: { maxCollaboratorsPerParent: 2, maxBudgetUnits: 10 }, autoRecover: false });
  const r5 = await collab5.requestHelp({ parentTaskId: 'pt-matrix', requesterId: 'requester', reason: 'MISSING_CAPABILITY', requiredCapabilities: ['analysis'], taskDescription: '返工矩阵', expectedOutput: '结论' });
  const a5 = await collab5.respondInvitation(r5.invitation.invitationId, 'ACCEPT', { by: r5.invitation.inviteeId });
  const s5 = collab5.dispatchSubtask({ formationId: a5.formation.formationId, assigneeId: a5.formation.members[0].memberId, objective: '第一版', expectedOutput: '结论', allowedTools: [] }).subtask;
  await engine5.waitFor(s5.engineTaskId, { timeoutMs: 2000 });
  eq('子任务结果同步为 RESULT_RECEIVED', collab5.syncSubtask(s5.subtaskId).status, SUBTASK_STATUS.RESULT_RECEIVED);
  collab5.verifySubtask(s5.subtaskId, { accepted: false, by: 'requester', reason: '需要返工' });
  eq('父负责人拒绝验收 → RETURNED', collab5.subtasks.get(s5.subtaskId).status, SUBTASK_STATUS.RETURNED);
  const rw = collab5.reworkSubtask(s5.subtaskId, { by: 'requester', reason: '补充证据' });
  const oldAfter = collab5.subtasks.get(s5.subtaskId);
  const newSub = collab5.subtasks.get(rw.subtask.subtaskId);
  ok('返工：旧子任务 REWORKED，新子任务 reworkOf 指向旧任务且新引擎任务存在', oldAfter.status === SUBTASK_STATUS.REWORKED && newSub.reworkOf === s5.subtaskId && newSub.subtaskId !== s5.subtaskId && Boolean(engine5.get(newSub.engineTaskId)), JSON.stringify({ old: oldAfter.status, reworkOf: newSub.reworkOf }));
  await engine5.waitFor(newSub.engineTaskId, { timeoutMs: 2000 });
  eq('返工新子任务可接收结果', collab5.syncSubtask(newSub.subtaskId).status, SUBTASK_STATUS.RESULT_RECEIVED);
  collab5.verifySubtask(newSub.subtaskId, { accepted: true, by: 'requester', evidence: '已核对' });
  const done5 = await collab5.complete(r5.request.requestId, { by: 'requester' });
  ok('返工全部验收后请求可 COMPLETED', done5.request.status === 'COMPLETED' && collab5.formations.get(a5.formation.formationId).status === 'COMPLETED');

  // 3.5 FAILED 子任务与超时/迟到结果
  let failCall = 0;
  const engine6 = new TaskEngine({ path: join(dir, 'fail-tasks.json'), pollIntervalMs: 10, dispatcher: async (task, ctx) => {
    failCall += 1;
    if (task.title.includes('失败')) return JSON.stringify({ status: 'FAILED', summary: '成员报告失败', artifacts: [] });
    return new Promise((_, reject) => {
      ctx?.signal?.addEventListener('abort', () => reject(new EngineError('aborted', { status: 409, code: 'TASK_CANCELLED' })));
    });
  } });
  const collab6 = new DynamicCollaboration({ dir: join(dir, 'dynamic-fail'), engine: engine6, workspaceRoot: dir, agentsProvider: async () => AGENTS(), policy: { maxCollaboratorsPerParent: 2 }, subtaskTimeoutMs: 50, autoRecover: false });
  const r6 = await collab6.requestHelp({ parentTaskId: 'pt-fail', requesterId: 'requester', reason: 'MISSING_CAPABILITY', requiredCapabilities: ['analysis'], taskDescription: '失败测试', expectedOutput: '结论' });
  const a6 = await collab6.respondInvitation(r6.invitation.invitationId, 'ACCEPT', { by: r6.invitation.inviteeId });
  const sf = collab6.dispatchSubtask({ formationId: a6.formation.formationId, assigneeId: a6.formation.members[0].memberId, objective: '失败任务', expectedOutput: '结论', allowedTools: [] }).subtask;
  await engine6.waitFor(sf.engineTaskId, { timeoutMs: 2000 });
  const sfSync = collab6.syncSubtask(sf.subtaskId);
  ok('成员报告 FAILED → 子任务 FAILED，错误码 MEMBER_REPORTED_FAILED', sfSync.status === SUBTASK_STATUS.FAILED && sfSync.error?.code === 'MEMBER_REPORTED_FAILED');
  const st = collab6.dispatchSubtask({ formationId: a6.formation.formationId, assigneeId: a6.formation.members[0].memberId, objective: '超时任务', expectedOutput: '结论', allowedTools: [], timeoutMs: 50 }).subtask;
  await sleep(70);
  const tick6 = await collab6.tick({ now: Date.now() + 1000 });
  await sleep(40);
  const stAfter = collab6.subtasks.get(st.subtaskId);
  const stEngine = engine6.get(st.engineTaskId);
  ok('子任务超时 → TIMEOUT 且对应引擎任务终态（无孤儿）', stAfter.status === SUBTASK_STATUS.TIMEOUT && ['timeout', 'cancelled'].includes(stEngine?.status), JSON.stringify({ sub: stAfter.status, eng: stEngine?.status, tick: tick6.timedOutSubtasks }));
  const stAgain = collab6.syncSubtask(st.subtaskId);
  eq('迟到结果/再次同步不复活 TIMEOUT 终态', stAgain.status, SUBTASK_STATUS.TIMEOUT);

  // 映射一致性：所有子任务都指向真实存在的引擎任务，返工链可回查
  const allSubs = collab5.subtasks.list();
  ok('父子映射双向一致：每个子任务 engineTaskId 都能在 TaskEngine 找到', allSubs.every((s) => s.engineTaskId && engine5.get(s.engineTaskId)), JSON.stringify(allSubs.map((s) => [s.subtaskId, s.engineTaskId])));
  ok('动态子任务引擎任务携带父任务 traceId（映射字段不合并状态表）', engine5.get(newSub.engineTaskId)?.traceId === 'pt-matrix');
  engine5.close(); engine6.close();
  engine3.close();
}

// ---------------------------------------------------------------------------
console.log('\n[4] P2-10 事件信封与 traceId 串联（追加字段、旧日志可读）');
{
  const dir = join(TMP, 'p210'); mkdirSync(dir, { recursive: true });
  const dynDir = join(dir, 'dynamic'); mkdirSync(dynDir, { recursive: true });
  const legacyLine = JSON.stringify({ at: '2026-12-18T00:00:00.000Z', scope: 'dynamic-collab', action: 'legacy.event', foo: 1 });
  writeFileSync(join(dynDir, 'audit.jsonl'), legacyLine + '\n', 'utf8');
  const engine = new TaskEngine({ path: join(dir, 'tasks.json'), pollIntervalMs: 10, dispatcher: quickDispatcher });
  const collab = new DynamicCollaboration({ dir: dynDir, engine, workspaceRoot: dir, agentsProvider: async () => AGENTS(), policy: { maxCollaboratorsPerParent: 2, maxBudgetUnits: 10 }, autoRecover: false });
  const parent = engine.ask({ idempotencyKey: 'trace-parent', targetMemberId: 'requester', prompt: '父任务', requiresApproval: false }).task;
  await engine.waitFor(parent.taskId, { timeoutMs: 2000 });
  const req = await collab.requestHelp({ parentTaskId: parent.taskId, requesterId: 'requester', reason: 'MISSING_CAPABILITY', requiredCapabilities: ['analysis'], taskDescription: 'trace 测试', expectedOutput: '结论' });
  const acc = await collab.respondInvitation(req.invitation.invitationId, 'ACCEPT', { by: req.invitation.inviteeId });
  const sub = collab.dispatchSubtask({ formationId: acc.formation.formationId, assigneeId: acc.formation.members[0].memberId, objective: 'trace 子任务', expectedOutput: '结论', allowedTools: [] }).subtask;
  await engine.waitFor(sub.engineTaskId, { timeoutMs: 2000 });
  collab.syncSubtask(sub.subtaskId);
  collab.verifySubtask(sub.subtaskId, { accepted: true, by: 'requester' });
  await collab.complete(req.request.requestId, { by: 'requester' });

  const traceId = parent.taskId;
  const taskEvents = readJsonl(join(dir, 'formation-tasks.jsonl'));
  const subTaskEvents = taskEvents.filter((e) => e.taskId === sub.engineTaskId);
  ok('TaskEngine 审计带 eventId/traceId/attemptId/aggregate/eventType/actor/timestamp/payloadVersion', subTaskEvents.length > 0 && subTaskEvents.every((e) => e.eventId && e.traceId === traceId && e.taskId === sub.engineTaskId && (e.eventType === 'ask' || Boolean(e.attemptId)) && e.aggregateType === 'task' && e.aggregateId === sub.engineTaskId && e.eventType && e.actor && e.timestamp && e.payloadVersion === 1) && subTaskEvents.some((e) => e.eventType === 'transition' && e.attemptId), JSON.stringify(subTaskEvents.map((e) => ({ eventType: e.eventType, attemptId: e.attemptId, aggregateType: e.aggregateType, aggregateId: e.aggregateId, traceId: e.traceId, hasEventId: Boolean(e.eventId), ts: e.timestamp, pv: e.payloadVersion }))));
  const dynEvents = readJsonl(join(dynDir, 'audit.jsonl'));
  ok('旧 JSONL 首行保持原样可读', JSON.stringify(dynEvents[0]) === legacyLine && dynEvents.length > 1);
  const newDyn = dynEvents.slice(1);
  ok('动态编排审计全部可按 traceId 串到父任务', newDyn.length > 3 && newDyn.every((e) => e.traceId === traceId && e.eventId && e.eventType && e.actor && e.timestamp && e.payloadVersion === 1), JSON.stringify(newDyn.find((e) => e.traceId !== traceId)));
  const files = ['help-requests.jsonl', 'invitations.jsonl', 'formations.jsonl', 'subtasks.jsonl'];
  let allLinked = true; let detail = {};
  for (const f of files) {
    const evs = readJsonl(join(dynDir, f));
    detail[f] = evs.map((e) => e.traceId);
    if (!evs.length || !evs.every((e) => e.traceId === traceId && e.eventId && e.eventType && e.timestamp && e.payloadVersion === 1)) allLinked = false;
  }
  ok('求助/邀请/编队/子任务各自 JSONL 事件均带同一 traceId 与信封字段', allLinked, JSON.stringify(detail));
  const ids = [...taskEvents, ...newDyn, ...files.flatMap((f) => readJsonl(join(dynDir, f)))].map((e) => e.eventId);
  eq('跨 JSONL eventId 全局不重复', new Set(ids).size, ids.length);
  engine.close();
}

// ---------------------------------------------------------------------------
console.log('\n[5] P2-11 关键写入失败可观测/不假成功、非关键错误记录');
{
  const dir = join(TMP, 'p211'); mkdirSync(dir, { recursive: true });

  // 5.1 损坏存储加载：不阻塞启动但有 loadError / onError 记录
  const corruptPath = join(dir, 'corrupt.json');
  writeFileSync(corruptPath, '{bad json', 'utf8');
  const errs1 = [];
  const e1 = new TaskEngine({ path: corruptPath, dispatcher: quickDispatcher, onError: (e) => errs1.push(e) });
  ok('损坏 tasks.json：loadError 可观测且 onError 收到 load 记录', Boolean(e1.loadError) && e1.stats().health.persistFailures >= 1 && errs1.some((e) => e.phase === 'load'), JSON.stringify({ loadError: e1.loadError, health: e1.stats().health }));
  e1.close();

  // 5.2 关键持久化失败：ask 抛 PERSIST_FAILED 且内存回滚，不留下假任务
  const badPath = join(dir, 'bad.json'); mkdirSync(badPath, { recursive: true });
  const errs2 = [];
  const e2 = new TaskEngine({ path: badPath, dispatcher: quickDispatcher, onError: (e) => errs2.push(e) });
  let askErr = null;
  try { e2.ask({ idempotencyKey: 'bad-ask', targetMemberId: 'worker', prompt: 'x' }); } catch (e) { askErr = e; }
  ok('持久化失败 → ask 抛 PERSIST_FAILED(500)，不假成功', askErr instanceof EngineError && askErr.code === 'PERSIST_FAILED' && askErr.status === 500, JSON.stringify({ code: askErr?.code, status: askErr?.status }));
  ok('持久化失败后回滚：tasks 与 queue 均无残留', e2.list().length === 0 && e2.queue.length === 0);
  ok('持久化失败计入 health 并回调 onError', e2.stats().health.persistFailures >= 2 && errs2.some((e) => e.area === 'persist' && e.phase === 'write'));
  e2.close();

  // 5.3 状态迁移持久化失败：回滚内存状态，不把未落盘状态当成功
  const p3 = join(dir, 'transition-persist.json');
  const e3 = new TaskEngine({ path: p3, dispatcher: quickDispatcher });
  const wt = e3.ask({ idempotencyKey: 'persist-transition', targetMemberId: 'worker', prompt: '等待审批', requiresApproval: true }).task;
  rmSync(p3); mkdirSync(p3, { recursive: true });
  let cancelErr = null;
  try { e3.cancel(wt.taskId, { by: 'user' }); } catch (e) { cancelErr = e; }
  const wtAfter = e3.get(wt.taskId);
  ok('状态迁移落盘失败 → 抛错且内存状态/版本回滚', cancelErr?.code === 'PERSIST_FAILED' && wtAfter.status === 'waiting_approval' && wtAfter.version === wt.version, JSON.stringify({ err: cancelErr?.code, status: wtAfter.status, version: wtAfter.version }));
  ok('状态迁移落盘失败计入 health', e3.stats().health.persistFailures >= 1);
  e3.close();

  // 5.4 审计写入失败：主流程成功但错误可观测
  const auditDirAsFile = join(dir, 'audit-is-dir'); mkdirSync(auditDirAsFile, { recursive: true });
  const errs4 = [];
  const e4 = new TaskEngine({ path: join(dir, 'audit.json'), auditPath: auditDirAsFile, dispatcher: quickDispatcher, onError: (e) => errs4.push(e) });
  const at = e4.ask({ idempotencyKey: 'audit-fail', targetMemberId: 'worker', prompt: '审计不可写' }).task;
  await e4.waitFor(at.taskId, { timeoutMs: 2000 });
  const t4 = e4.get(at.taskId);
  ok('审计写入失败不阻断任务，但 auditFailures/onError 可观测', t4.status === 'succeeded' && e4.stats().health.auditFailures >= 1 && Boolean(e4.stats().health.lastAuditError) && errs4.some((e) => e.area === 'audit'), JSON.stringify(e4.stats().health));
  e4.close();

  // 5.5 onEvent 监听器异常：任务照常成功，listenerFailures 可观测
  const errs5 = [];
  const e5 = new TaskEngine({ path: join(dir, 'listener.json'), dispatcher: quickDispatcher, onEvent: () => { throw new Error('listener boom'); }, onError: (e) => errs5.push(e) });
  const lt = e5.ask({ idempotencyKey: 'listener-fail', targetMemberId: 'worker', prompt: '监听器异常' }).task;
  await e5.waitFor(lt.taskId, { timeoutMs: 2000 });
  ok('事件监听器异常不阻断状态机，listenerFailures/onError 可观测', e5.get(lt.taskId).status === 'succeeded' && e5.stats().health.listenerFailures >= 1 && errs5.some((e) => e.area === 'listener'), JSON.stringify(e5.stats().health));
  e5.close();
}

console.log('\n==================================================');
if (fail === 0) console.log(`task-engine-reliability 全部通过：${pass} 项`);
else { console.log(`task-engine-reliability: ${pass} 通过, ${fail} 失败`); for (const f of failures) console.log('  - ' + f); process.exitCode = 1; }
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }