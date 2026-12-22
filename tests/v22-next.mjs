#!/usr/bin/env node
/**
 * V2.2 第二批验收：
 *  [1] 任务权限快照：入队固化 + 子任务继承父权限边界 + canCallAgents=false 拒绝求助
 *  [2] 重试副作用保护：已实际派发的任务必须 allowSideEffects=true
 *  [3] 结果质量六项分项记录（null=未评估，不冒充通过）
 *  [4] 面板 HTTP 真实路径：/engine/ask 固化快照、审批执行、结果质量、子任务权限拒绝
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine, EngineError } from '../src/formation/task-engine.mjs';
import { WorkflowManager } from '../src/formation/workflow-manager.mjs';
import { validateTeam, agentCapabilityLevel } from '../src/formation/formation-validator.mjs';
import { PRESET_ROLES } from '../src/formation/role-manager.mjs';
import { createPanelServer } from '../src/panel/server.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { Notifier } from '../src/notify/channels.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-v22-next-'));
const freshDir = (name) => { const d = join(TMP, name); mkdirSync(d, { recursive: true }); return d; };

const PERMS_ALLOW_HELP = { canWriteFiles: true, canRunCommands: true, canCallAgents: true, canReviewOthers: false, canApprove: false, hasVeto: false };
const PERMS_NO_HELP = { canWriteFiles: true, canRunCommands: true, canCallAgents: false, canReviewOthers: false, canApprove: false, hasVeto: false };

console.log('\n[1] TaskEngine：权限快照固化与子任务继承');
{
  const dir = freshDir('perm');
  const engine = new TaskEngine({ path: join(dir, 'tasks.json'), pollIntervalMs: 10, dispatcher: async () => 'ok' });
  const parent = engine.ask({
    idempotencyKey: 'perm-parent', targetMemberId: 'm1', prompt: 'parent', title: 'parent',
    permissionSnapshot: {
      capturedAt: '2026-12-17T00:00:00.000Z', memberId: 'm1', memberName: '主执行者', roleId: 'executor', roleName: '主执行者',
      capabilities: { 'file-write': 0.9, bogus: 'x' }, allowedRoles: ['executor'], permissions: PERMS_ALLOW_HELP,
    },
  });
  ok('根任务固化权限快照（白名单字段）', parent.task.permissionSnapshot?.roleId === 'executor'
    && parent.task.permissionSnapshot?.permissions?.canWriteFiles === true
    && parent.task.permissionSnapshot?.capabilities?.['file-write'] === 0.9
    && !('bogus' in (parent.task.permissionSnapshot?.capabilities ?? {})), JSON.stringify(parent.task.permissionSnapshot));
  await engine.waitFor(parent.task.taskId, { timeoutMs: 3000 });

  const child = engine.ask({
    idempotencyKey: 'perm-child', targetMemberId: 'm2', prompt: 'child', title: 'child', parentTaskId: parent.task.taskId,
    permissionSnapshot: {
      memberId: 'm2', roleId: 'writer', permissions: { canWriteFiles: false, canRunCommands: true, canCallAgents: true, canReviewOthers: true },
    },
  });
  const cp = child.task.permissionSnapshot;
  ok('子任务权限 = 父权限 ∩ 自身职位权限', cp?.permissions?.canWriteFiles === false && cp?.permissions?.canRunCommands === true && cp?.permissions?.canCallAgents === true && cp?.permissions?.canReviewOthers === false, JSON.stringify(cp?.permissions));
  ok('子任务快照带继承来源', cp?.inheritedFromParentTaskId === parent.task.taskId && cp?.parentRoleId === 'executor', JSON.stringify(cp));
  await engine.waitFor(child.task.taskId, { timeoutMs: 3000 });

  const childNoOwn = engine.ask({
    idempotencyKey: 'perm-child-inherit', targetMemberId: 'm3', prompt: 'child2', title: 'child2', parentTaskId: parent.task.taskId,
  });
  ok('子任务无自身快照时沿用父任务权限边界', childNoOwn.task.permissionSnapshot?.permissions?.canWriteFiles === true && childNoOwn.task.permissionSnapshot?.inheritedFromParentTaskId === parent.task.taskId, JSON.stringify(childNoOwn.task.permissionSnapshot));
  await engine.waitFor(childNoOwn.task.taskId, { timeoutMs: 3000 });

  const noHelp = engine.ask({
    idempotencyKey: 'perm-nohelp', targetMemberId: 'm1', prompt: 'nohelp', title: 'nohelp',
    permissionSnapshot: { memberId: 'm1', roleId: 'executor', permissions: PERMS_NO_HELP },
  });
  await engine.waitFor(noHelp.task.taskId, { timeoutMs: 3000 });
  let denied = null;
  try {
    engine.ask({ idempotencyKey: 'perm-denied', targetMemberId: 'm2', prompt: 'denied', parentTaskId: noHelp.task.taskId });
  } catch (e) { denied = e; }
  ok('父任务 canCallAgents=false 时拒绝子求助 → 409 HELP_PERMISSION_DENIED', denied instanceof EngineError && denied.status === 409 && denied.code === 'HELP_PERMISSION_DENIED', JSON.stringify(denied?.code));
  engine.close();
}

console.log('\n[2] TaskEngine：重试副作用保护');
{
  const dir = freshDir('retry');
  let calls = 0;
  const engine = new TaskEngine({
    path: join(dir, 'tasks.json'), pollIntervalMs: 10, maxConcurrency: 1,
    dispatcher: async () => { calls += 1; if (calls === 1) throw new EngineError('第一次失败', { code: 'MOCK_FAIL' }); return 'second ok'; },
  });
  const asked = engine.ask({ idempotencyKey: 'retry-guard', targetMemberId: 'm1', prompt: 'x', title: 'x' });
  const failed = await engine.waitFor(asked.task.taskId, { timeoutMs: 3000 });
  ok('第一次执行失败且 startedAt 已记录', failed.status === 'failed' && Boolean(failed.startedAt));
  let risk = null;
  try { engine.retry(asked.task.taskId, { by: 'test' }); } catch (e) { risk = e; }
  ok('未确认副作用直接重试被拒 → 409 RETRY_SIDE_EFFECT_RISK', risk instanceof EngineError && risk.status === 409 && risk.code === 'RETRY_SIDE_EFFECT_RISK' && engine.get(asked.task.taskId).status === 'failed', JSON.stringify(risk?.code));
  const retried = engine.retry(asked.task.taskId, { by: 'test', allowSideEffects: true });
  ok('带 allowSideEffects=true 可重试', ['queued', 'running', 'succeeded'].includes(retried.task.status) && retried.task.error === null, JSON.stringify(retried.task?.status));
  const done = await engine.waitFor(asked.task.taskId, { timeoutMs: 3000 });
  ok('重试后执行成功且 attempts=2', done.status === 'succeeded' && done.attempts === 2, `${done.status}/${done.attempts}`);
  engine.close();
}

console.log('\n[3] TaskEngine：结果质量六项');
{
  const dir = freshDir('quality');
  const artifactPath = join(dir, 'artifact.md');
  writeFileSync(artifactPath, '# 产物\n正文\n', 'utf8');
  const engine = new TaskEngine({
    path: join(dir, 'tasks.json'), pollIntervalMs: 10,
    dispatcher: async () => ({ output: 'artifact body', artifacts: [artifactPath], meta: { formatValid: true, contentMatchesGoal: true, reviewTrusted: false } }),
  });
  const t = engine.ask({ idempotencyKey: 'q-ok', targetMemberId: 'm1', prompt: 'x', title: 'x' });
  await engine.waitFor(t.task.taskId, { timeoutMs: 3000 });
  const r = engine.getResult(t.task.taskId);
  ok('成功结果六项齐全', r.quality && ['completed', 'artifactExists', 'formatValid', 'contentMatchesGoal', 'reviewTrusted', 'returnedSuccess'].every((k) => k in r.quality), JSON.stringify(r.quality));
  ok('有证据的项正确：completed/artifactExists/formatValid/contentMatchesGoal/returnedSuccess=true，reviewTrusted=false',
    r.quality?.completed === true && r.quality?.artifactExists === true && r.quality?.formatValid === true && r.quality?.contentMatchesGoal === true && r.quality?.reviewTrusted === false && r.quality?.returnedSuccess === true, JSON.stringify(r.quality));
  rmSync(artifactPath, { force: true });
  const r2 = engine.getResult(t.task.taskId);
  ok('产物被删后 artifactExists 变 false', r2.quality?.artifactExists === false, JSON.stringify(r2.quality?.artifactExists));
  rmSync(r2.resultPath, { force: true });
  const r3 = engine.getResult(t.task.taskId);
  ok('结果正文文件缺失 → returnedSuccess=false', r3.quality?.returnedSuccess === false, JSON.stringify(r3.quality));
  engine.close();

  const dir2 = freshDir('quality-fail');
  const engine2 = new TaskEngine({ path: join(dir2, 'tasks.json'), pollIntervalMs: 10, dispatcher: async () => { throw new EngineError('boom', { code: 'MOCK_FAIL' }); } });
  const tf = engine2.ask({ idempotencyKey: 'q-fail', targetMemberId: 'm1', prompt: 'x', title: 'x' });
  await engine2.waitFor(tf.task.taskId, { timeoutMs: 3000 });
  const rf = engine2.getResult(tf.task.taskId);
  ok('失败结果：completed/returnedSuccess=false，未测量项为 null', rf.quality?.completed === false && rf.quality?.returnedSuccess === false && rf.quality?.artifactExists === null && rf.quality?.formatValid === null, JSON.stringify(rf.quality));
  engine2.close();
}

console.log('\n[4] 面板 HTTP 真实路径：ask 快照 / 审批执行 / 质量 / 子任务权限拒绝');
{
  const dir = freshDir('http');
  const sessionsRoot = join(dir, 'sessions'); mkdirSync(sessionsRoot, { recursive: true });
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'mock-writer', latencyMs: 5, capabilities: { 'file-write': 0.9 } }), new MockDriver({ id: 'mock-writer-2', latencyMs: 5, capabilities: { 'file-write': 0.9 } })],
    sessionsRoot,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(dir, 'outbox.jsonl') }),
  });
  const panel = createPanelServer({ controller, sessionsRoot, rolesPath: join(dir, 'roles.json'), agentsPath: join(dir, 'agents.json'), enginePath: join(dir, 'tasks.json') });
  const { url } = await panel.listen(0);
  const call = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  };
  const p = await call('POST', '/api/formation/engine/ask', { idempotencyKey: 'http-parent-1', targetMemberId: 'mock-writer', targetRoleId: 'executor', title: 'HTTP 父任务', prompt: '生成一段测试文本', requiresApproval: true });
  ok('HTTP ask 返回固化权限快照', p.status === 200 && p.data?.task?.permissionSnapshot?.roleId === 'executor' && p.data?.task?.permissionSnapshot?.permissions?.canWriteFiles === true && p.data?.task?.permissionSnapshot?.permissions?.canCallAgents === false, JSON.stringify(p.data?.task?.permissionSnapshot ?? p.data));
  const ap = await call('POST', '/api/formation/engine/approve', { id: p.data?.task?.taskId, decision: 'approve', by: 'local-operator' });
  ok('HTTP 审批通过', ap.status === 200 && ap.data?.approved === true, JSON.stringify(ap.data));
  let final = null;
  for (let i = 0; i < 80; i++) {
    const q = await call('GET', `/api/formation/engine/task?id=${encodeURIComponent(p.data.task.taskId)}`);
    final = q.data?.task;
    if (final && ['succeeded', 'failed', 'timeout', 'cancelled'].includes(final.status)) break;
    await sleep(50);
  }
  ok('HTTP 父任务执行成功', final?.status === 'succeeded', final?.status);
  const res = await call('GET', `/api/formation/engine/result?id=${encodeURIComponent(p.data.task.taskId)}`);
  ok('HTTP 结果带质量六项且产物存在', res.status === 200 && res.data?.quality?.completed === true && res.data?.quality?.artifactExists === true && res.data?.quality?.returnedSuccess === true, JSON.stringify(res.data?.quality));
  const child = await call('POST', '/api/formation/engine/ask', { idempotencyKey: 'http-child-1', targetMemberId: 'mock-writer-2', targetRoleId: 'executor', title: '子任务', prompt: '求助', parentTaskId: p.data.task.taskId, requiresApproval: true });
  ok('HTTP 子任务受父权限边界限制 → 409 HELP_PERMISSION_DENIED', child.status === 409 && child.data?.code === 'HELP_PERMISSION_DENIED', `${child.status} ${JSON.stringify(child.data)}`);
  await panel.close();
}

console.log('\n[5] WorkflowManager：节点入队传权限快照 + 求助门禁');
{
  const dir = freshDir('wf-perm');
  const engine = new TaskEngine({ path: join(dir, 'tasks.json'), pollIntervalMs: 10, dispatcher: async () => 'workflow node ok' });
  const provider = (memberId, { roleId }) => (roleId === 'executor'
    ? { memberId, roleId: 'executor', roleName: '主执行者', permissions: PERMS_NO_HELP }
    : null);
  const wm = new WorkflowManager({ path: join(dir, 'workflows.json'), engine, workspaceRoot: dir, permissionSnapshotProvider: provider });
  const wf = wm.create({ mode: 'A', objective: '带权限快照', config: { steps: [{ memberId: 'm1', roleId: 'executor', prompt: '执行' }] } });
  const nodeTask = engine.get(wf.nodes[0].taskId);
  ok('工作流节点任务带权限快照', nodeTask?.permissionSnapshot?.roleId === 'executor' && nodeTask?.permissionSnapshot?.permissions?.canCallAgents === false, JSON.stringify(nodeTask?.permissionSnapshot));
  await engine.waitFor(wf.nodes[0].taskId, { timeoutMs: 3000 });
  let denied = null;
  try { engine.ask({ idempotencyKey: 'wf-perm-child', targetMemberId: 'm2', prompt: 'sub', parentTaskId: wf.nodes[0].taskId }); } catch (e) { denied = e; }
  ok('工作流节点 canCallAgents=false 时子求助被拒 → 409 HELP_PERMISSION_DENIED', denied instanceof EngineError && denied.status === 409 && denied.code === 'HELP_PERMISSION_DENIED', JSON.stringify(denied?.code));

  const wmThrow = new WorkflowManager({ path: join(dir, 'workflows2.json'), engine, workspaceRoot: dir, permissionSnapshotProvider: () => { throw new Error('provider boom'); } });
  const wf2 = wmThrow.create({ mode: 'A', objective: 'provider 异常', config: { steps: [{ memberId: 'm1', prompt: '执行' }] } });
  ok('权限快照解析器异常时节点仍创建（快照为 null）', Boolean(wf2.nodes[0].taskId) && engine.get(wf2.nodes[0].taskId)?.permissionSnapshot === null, JSON.stringify(engine.get(wf2.nodes[0].taskId)?.permissionSnapshot));
  await engine.waitFor(wf2.nodes[0].taskId, { timeoutMs: 3000 });
  engine.close();
}

console.log('\n[6] 质量证据回写：机器验收 → contentMatchesGoal，独立审查 → reviewTrusted');
{
  const dir = freshDir('quality-writeback');
  const engine = new TaskEngine({ path: join(dir, 'tasks.json'), pollIntervalMs: 10, dispatcher: async () => 'done' });
  const t = engine.ask({ idempotencyKey: 'q-wb', targetMemberId: 'm1', prompt: 'x', title: 'x' });
  await engine.waitFor(t.task.taskId, { timeoutMs: 3000 });
  const before = engine.getResult(t.task.taskId);
  ok('回写前三项均未评估（null）', before.quality?.contentMatchesGoal === null && before.quality?.reviewTrusted === null && before.quality?.formatValid === null, JSON.stringify(before.quality));
  const wb = engine.recordQualityEvidence(t.task.taskId, { contentMatchesGoal: true, reviewTrusted: false, formatValid: 'yes', bogus: true }, { by: 'test', source: 'unit:check' });
  const after = engine.getResult(t.task.taskId);
  ok('回写后 getResult 质量项生效且只收布尔白名单', after.quality?.contentMatchesGoal === true && after.quality?.reviewTrusted === false && after.quality?.formatValid === null && wb.updated?.formatValid === undefined, JSON.stringify(after.quality));
  ok('回写带来源证据（quality.evidence.sources）', after.quality?.evidence?.sources?.contentMatchesGoal?.value === true && after.quality?.evidence?.sources?.contentMatchesGoal?.source === 'unit:check' && after.quality?.evidence?.sources?.contentMatchesGoal?.by === 'test', JSON.stringify(after.quality?.evidence?.sources));
  let badPatch = null;
  try { engine.recordQualityEvidence(t.task.taskId, { formatValid: 'yes' }); } catch (e) { badPatch = e; }
  ok('无布尔证据项 → 400 NO_QUALITY_EVIDENCE', badPatch instanceof EngineError && badPatch.status === 400 && badPatch.code === 'NO_QUALITY_EVIDENCE', JSON.stringify(badPatch?.code));
  const waiting = engine.ask({ idempotencyKey: 'q-wb-wait', targetMemberId: 'm1', prompt: 'x', title: 'x', requiresApproval: true });
  let noResult = null;
  try { engine.recordQualityEvidence(waiting.task.taskId, { reviewTrusted: true }); } catch (e) { noResult = e; }
  ok('未成功任务不可回写 → 409 NO_RESULT_TO_EVIDENCE', noResult instanceof EngineError && noResult.status === 409 && noResult.code === 'NO_RESULT_TO_EVIDENCE', JSON.stringify(noResult?.code));
  engine.cancel(waiting.task.taskId, { by: 'test' });
  engine.close();

  const wDir = freshDir('quality-wf');
  let reviewN = 0;
  let checksOk = true;
  const wEngine = new TaskEngine({
    path: join(wDir, 'tasks.json'), pollIntervalMs: 10,
    dispatcher: async (task) => {
      if (task.targetMemberId === 'exec') return task.prompt.includes('返工') ? '返工产出' : '初版产出';
      reviewN += 1;
      return reviewN === 1 ? '问题\nVERDICT: FAIL' : '通过\nVERDICT: PASS';
    },
  });
  const wm = new WorkflowManager({
    path: join(wDir, 'workflows.json'), engine: wEngine, workspaceRoot: wDir,
    checksRunner: async () => ({ ok: checksOk, results: [], summary: checksOk ? '1/1 项通过' : '0/1 项通过' }),
  });
  const wf = wm.create({ mode: 'D', objective: '质量回写', config: { executor: { memberId: 'exec' }, reviewer: { memberId: 'rev' }, prompt: '做', maxReworks: 2, checks: [{ name: 'fake', command: process.execPath, args: ['--version'] }] } });
  const started = Date.now();
  let done = wm.get(wf.workflowId);
  while (done.status === 'running' && Date.now() - started < 8000) { await wm.tick(wf.workflowId); await sleep(20); done = wm.get(wf.workflowId); }
  ok('工作流 D 返工闭环完成（4 节点）', done.status === 'completed' && done.nodes.length === 4, `${done.status}/${done.nodes.length}`);
  const firstQ = wEngine.getResult(done.nodes[0].taskId).quality;
  const reworkQ = wEngine.getResult(done.nodes[2].taskId).quality;
  ok('首轮机器验收通过 → contentMatchesGoal=true；审查 FAIL → reviewTrusted=false', firstQ?.contentMatchesGoal === true && firstQ?.reviewTrusted === false, JSON.stringify(firstQ));
  ok('返工轮机器验收通过 + 复审 PASS → contentMatchesGoal/reviewTrusted 均为 true', reworkQ?.contentMatchesGoal === true && reworkQ?.reviewTrusted === true, JSON.stringify(reworkQ));
  ok('无格式检测数据源时 formatValid 保持 null（不冒充通过）', firstQ?.formatValid === null && reworkQ?.formatValid === null, JSON.stringify({ f: firstQ?.formatValid, r: reworkQ?.formatValid }));

  reviewN = 0; checksOk = false;
  const wfFail = wm.create({ mode: 'D', objective: '验收失败回写', config: { executor: { memberId: 'exec' }, reviewer: { memberId: 'rev' }, prompt: '做2', maxReworks: 0, checks: [{ name: 'fake', command: process.execPath, args: ['--version'] }] } });
  const s2 = Date.now(); let paused = wm.get(wfFail.workflowId);
  while (paused.status === 'running' && Date.now() - s2 < 8000) { await wm.tick(wfFail.workflowId); await sleep(20); paused = wm.get(wfFail.workflowId); }
  const failQ = wEngine.getResult(paused.nodes[0].taskId).quality;
  ok('机器验收不通过 → contentMatchesGoal=false 落盘，未进入审查 reviewTrusted 保持 null', paused.status === 'awaiting_user' && failQ?.contentMatchesGoal === false && failQ?.reviewTrusted === null, JSON.stringify({ s: paused.status, c: failQ?.contentMatchesGoal, r: failQ?.reviewTrusted }));
  wEngine.close();
}

console.log('\n[7] 面板 HTTP：工作流节点固化权限快照 + 子求助门禁');
{
  const dir = freshDir('http-wf');
  const sessionsRoot = join(dir, 'sessions'); mkdirSync(sessionsRoot, { recursive: true });
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'wf-exec', latencyMs: 5, capabilities: { 'file-write': 0.9 } }), new MockDriver({ id: 'wf-other', latencyMs: 5, capabilities: { 'file-write': 0.9 } })],
    sessionsRoot,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(dir, 'outbox.jsonl') }),
  });
  const panel = createPanelServer({
    controller, sessionsRoot, rolesPath: join(dir, 'roles.json'), agentsPath: join(dir, 'agents.json'),
    enginePath: join(dir, 'tasks.json'), workflowsPath: join(dir, 'workflows.json'), workspaceRoot: dir,
    driverSpecs: [{ id: 'wf-exec', kind: 'mock', enabled: true }, { id: 'wf-other', kind: 'mock', enabled: true }],
  });
  const { url } = await panel.listen(0);
  const call = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  };
  const created = await call('POST', '/api/formation/workflows', { mode: 'A', objective: 'HTTP 工作流权限快照', config: { steps: [{ memberId: 'wf-exec', roleId: 'executor', prompt: '干活' }] } });
  ok('HTTP 创建工作流 200 且生成节点任务', created.status === 200 && Boolean(created.data?.workflow?.nodes?.[0]?.taskId), `${created.status} ${JSON.stringify(created.data).slice(0, 200)}`);
  const taskId = created.data?.workflow?.nodes?.[0]?.taskId;
  let taskInfo = null;
  for (let i = 0; i < 80; i++) {
    const q = await call('GET', `/api/formation/engine/task?id=${encodeURIComponent(taskId)}`);
    taskInfo = q.data?.task;
    if (taskInfo && ['succeeded', 'failed', 'timeout', 'cancelled'].includes(taskInfo.status)) break;
    await sleep(50);
  }
  ok('HTTP 工作流节点任务带权限快照且已执行成功', taskInfo?.status === 'succeeded' && taskInfo?.permissionSnapshot?.roleId === 'executor' && taskInfo?.permissionSnapshot?.permissions?.canCallAgents === false && taskInfo?.permissionSnapshot?.permissions?.canWriteFiles === true, JSON.stringify({ s: taskInfo?.status, p: taskInfo?.permissionSnapshot }));
  const child = await call('POST', '/api/formation/engine/ask', { idempotencyKey: 'http-wf-child', targetMemberId: 'wf-other', targetRoleId: 'executor', title: '子求助', prompt: '求助', parentTaskId: taskId, requiresApproval: true });
  ok('HTTP 工作流节点子求助被父权限门禁拒绝 → 409 HELP_PERMISSION_DENIED', child.status === 409 && child.data?.code === 'HELP_PERMISSION_DENIED', `${child.status} ${JSON.stringify(child.data)}`);
  await panel.close();
}

console.log('\n[8] 真实能力口径：预设职位可被真实在线成员满足（同义能力派生，不篡改原始能力表）');
{
  const realAgents = [
    { id: 'qwenwork-ui', name: 'qwenwork-ui', status: 'connected', statusLabel: '在线', capabilities: { 'file-write': 0.92, 'local-exec': 0.9, 'doc-gen': 0.9, 'gui-control': 0.85 } },
    { id: 'doubao', name: 'doubao', status: 'connected', statusLabel: '在线', capabilities: { 'file-write': 0.9, 'local-exec': 0.9, 'gui-control': 0.85 } },
    { id: 'workbuddy-ui', name: 'workbuddy-ui', status: 'connected', statusLabel: '在线', capabilities: { 'file-write': 0.95, 'local-exec': 0.95, 'doc-gen': 0.9, writing: 0.9, 'gui-control': 0.8 } },
  ];
  const team = {
    id: 'basic-default', name: '基础编队（默认）', status: 'template',
    slots: [
      { slotId: 's-captain', roleId: 'captain', memberId: 'qwenwork-ui', isCaptain: true },
      { slotId: 's-executor', roleId: 'executor', memberId: 'doubao' },
      { slotId: 's-reviewer', roleId: 'requirement-reviewer', memberId: 'workbuddy-ui' },
    ],
  };
  const v = validateTeam(team, { roles: PRESET_ROLES, agents: realAgents, mode: 'template' });
  ok('真实在线成员可组成可保存的模板编队（队长/主执行者/需求审查员）', v.ok === true && v.errors.length === 0, JSON.stringify(v.errors));
  ok('同义能力不篡改成员原始能力表（doubao 仍只声明 3 项）', JSON.stringify(realAgents[1].capabilities) === JSON.stringify({ 'file-write': 0.9, 'local-exec': 0.9, 'gui-control': 0.85 }) && agentCapabilityLevel(realAgents[1], 'file-read') === 0.9 && agentCapabilityLevel(realAgents[0], 'analysis') === 0.9);
  const badReviewer = validateTeam({ ...team, slots: [{ slotId: 's-tester', roleId: 'tester', memberId: 'workbuddy-ui', isCaptain: true }] }, { roles: PRESET_ROLES, agents: realAgents, mode: 'template' });
  ok('不做牵连的能力仍严格要求：tester 缺 testing → MISSING_CAPABILITY', badReviewer.ok === false && badReviewer.errors.some((e) => e.code === 'MISSING_CAPABILITY' && e.capability === 'testing'), JSON.stringify(badReviewer.errors));
  ok('队长必需能力改为 analysis，规划师仍要求 analysis+planning', PRESET_ROLES.find((r) => r.id === 'captain').requiredCapabilities.join(',') === 'analysis' && PRESET_ROLES.find((r) => r.id === 'planner').requiredCapabilities.join(',') === 'analysis,planning');
}

try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
console.log(`\n=== v22-next: ${pass} 通过, ${fail} 失败 ===`);
if (fail) { console.error('失败项:', failures.join(' | ')); process.exit(1); }