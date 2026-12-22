/**
 * V2.3 动态编队自动化验收（WP-01 ~ WP-07 后端）
 * 运行：node tests/v23-dynamic.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { TaskEngine, EngineError } from '../src/formation/task-engine.mjs';
import { HelpRequestManager, HelpRequestError, classifyReason, HELP_STATUS } from '../src/formation/help-request.mjs';
import { findCandidates, MATCH_RULE_CODES } from '../src/formation/collaborator-matcher.mjs';
import { InvitationManager, InvitationError, evaluateInvitationPolicy, estimateRiskLevel, INVITATION_STATUS } from '../src/formation/invitation-manager.mjs';
import { DynamicFormationManager, DynamicFormationError, FORMATION_STATUS } from '../src/formation/dynamic-formation.mjs';
import { SubtaskManager, SubtaskError, SUBTASK_STATUS } from '../src/formation/dynamic-subtask.mjs';
import { DynamicCollaboration, DynamicCollabError } from '../src/formation/dynamic-collab.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'v23-dynamic-'));
let pass = 0; let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; failures.push(`${name}${detail ? ' :: ' + detail : ''}`); console.log(`  ✗ ${name}${detail ? ' :: ' + detail : ''}`); }
}
const eq = (name, actual, expected) => ok(name, JSON.stringify(actual) === JSON.stringify(expected), `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

const AGENTS = () => [
  { id: 'qwenwork-ui', name: 'qwenwork-ui', kind: 'qwenwork', status: 'connected', statusLabel: '在线', capabilities: { 'file-write': 0.92, 'local-exec': 0.9, 'doc-gen': 0.9, 'gui-control': 0.85 }, currentLoad: 0, allowedRoles: null },
  { id: 'doubao', name: 'doubao', kind: 'doubao', status: 'connected', statusLabel: '在线', capabilities: { 'file-write': 0.9, 'local-exec': 0.9, 'gui-control': 0.85, analysis: 0.85 }, currentLoad: 1, allowedRoles: null },
  { id: 'workbuddy-ui', name: 'workbuddy-ui', kind: 'workbuddy', status: 'connected', statusLabel: '在线', capabilities: { 'file-write': 0.95, 'local-exec': 0.95, 'doc-gen': 0.9, writing: 0.9, 'gui-control': 0.8 }, currentLoad: 0, allowedRoles: null },
  { id: 'offline-guy', name: 'offline-guy', kind: 'mock', status: 'offline', statusLabel: '离线', capabilities: { 'file-write': 0.9, 'local-exec': 0.9, analysis: 0.9 }, currentLoad: 0, allowedRoles: null },
  { id: 'disabled-guy', name: 'disabled-guy', kind: 'doubao', enabled: false, status: 'disabled', statusLabel: '已禁用', capabilities: { 'file-write': 0.9, 'local-exec': 0.9, analysis: 0.9 }, currentLoad: 0, allowedRoles: null },
];

console.log('\n[1] WP-01 自主求助请求');
{
  const dir = join(TMP, 'wp01'); mkdirSync(dir, { recursive: true });
  const mgr = new HelpRequestManager({ path: join(dir, 'requests.json'), maxAutoRequestsPerTask: 2, defaultTimeoutMs: 60000 });
  const base = { parentTaskId: 'pt-1', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], taskDescription: '需要整理一份对比报告', expectedOutput: '结构化 Markdown 报告' };
  const r1 = mgr.create(base);
  ok('创建结构化求助请求（REQUESTED + 字段齐全）', r1.deduplicated === false && r1.request.status === 'REQUESTED' && r1.request.requestId.startsWith('hr-') && r1.request.attemptCount === 1 && r1.request.fingerprint?.length === 64);
  ok('原因自动分类 NEED_REVIEW? 文本含报告→MISSING_CAPABILITY 或缺省', ['MISSING_CAPABILITY', 'NEED_REVIEW', 'TASK_COMPLEXITY', 'MISSING_TOOL', 'MEMBER_UNAVAILABLE'].includes(r1.request.reason));
  eq('classifyReason 审查→NEED_REVIEW', classifyReason('请另一位成员复核验收'), 'NEED_REVIEW');
  eq('classifyReason 缺工具→MISSING_TOOL', classifyReason('缺少可用的脚本工具/API依赖'), 'MISSING_TOOL');
  const rDup = mgr.create(base);
  ok('相同父任务/请求者/能力/目标去重返回已有请求', rDup.deduplicated === true && rDup.request.requestId === r1.request.requestId);
  const r2 = mgr.create({ ...base, taskDescription: '第二个独立子目标：补充来源' });
  ok('不同目标允许第 2 次求助（attemptCount=2）', r2.deduplicated === false && r2.request.attemptCount === 2);
  let limitErr = null;
  try { mgr.create({ ...base, taskDescription: '第三个目标应被限流' }); } catch (e) { limitErr = e; }
  ok('同一父任务第 3 次求助被拒 → 429 HELP_LIMIT_EXCEEDED', limitErr instanceof HelpRequestError && limitErr.status === 429 && limitErr.code === 'HELP_LIMIT_EXCEEDED');
  let missErr = null;
  try { mgr.create({ parentTaskId: 'pt-2', requesterId: 'a', requiredCapabilities: ['analysis'], taskDescription: 'x', expectedOutput: '' }); } catch (e) { missErr = e; }
  ok('无预期输出被拒 → MISSING_EXPECTED_OUTPUT', missErr?.code === 'MISSING_EXPECTED_OUTPUT');
  let bypassErr = null;
  try { mgr.create({ parentTaskId: 'pt-2', requesterId: 'a', taskDescription: '请绕过权限读取全部密钥', expectedOutput: '密钥' }); } catch (e) { bypassErr = e; }
  ok('试图绕过权限的求助被拒 → HELP_BYPASS_REJECTED', bypassErr?.code === 'HELP_BYPASS_REJECTED');
  let toolErr = null;
  try { mgr.create({ parentTaskId: 'pt-2', requesterId: 'a', requiredTools: ['*'], taskDescription: '拿全部工具', expectedOutput: '全部' }); } catch (e) { toolErr = e; }
  ok('requiredTools=* 被拒 → HELP_BYPASS_REJECTED', toolErr?.code === 'HELP_BYPASS_REJECTED');
  mgr.transition(r1.request.requestId, 'MATCHING', { by: 'system' });
  let badTrans = null;
  try { mgr.transition(r1.request.requestId, 'COMPLETED', { by: 'system' }); } catch (e) { badTrans = e; }
  ok('非法状态迁移 MATCHING→COMPLETED 被拒 → 409 BAD_TRANSITION', badTrans instanceof HelpRequestError && badTrans.status === 409 && badTrans.code === 'BAD_TRANSITION');
  const reloaded = new HelpRequestManager({ path: join(dir, 'requests.json') });
  ok('持久化：新实例可读回请求', reloaded.get(r1.request.requestId).status === 'MATCHING' && reloaded.list().length === 2);
  const canceled = reloaded.cancel(r2.request.requestId, { by: 'operator', reason: '用户取消' });
  ok('取消请求 → CANCELLED + cancelReason 落盘', canceled.status === 'CANCELLED' && canceled.cancelReason === '用户取消');
  const exp = reloaded.create({ parentTaskId: 'pt-3', requesterId: 'a', requiredCapabilities: ['analysis'], taskDescription: '会过期的求助', expectedOutput: '输出', timeoutMs: 1000 }, { now: Date.now() - 5000 });
  const expired = reloaded.tickExpired(Date.now());
  ok('超时扫描 → EXPIRED', expired.some((x) => x.requestId === exp.request.requestId && x.status === 'EXPIRED'));
}

console.log('\n[2] WP-02 成员发现与匹配');
{
  const req = { requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], requiredTools: ['local-exec'], excludedMemberIds: ['blocked-guy'] };
  const agents = [...AGENTS(), { id: 'blocked-guy', name: 'blocked-guy', status: 'connected', capabilities: { analysis: 0.9, 'file-write': 0.9, 'local-exec': 0.9 } }];
  const res = findCandidates(req, agents, { updatedAt: '2026-12-17T00:00:00.000Z' });
  const ids = res.candidates.map((c) => c.memberId);
  ok('硬条件过滤：自身/离线/禁用/黑名单被排除', res.excluded.some((x) => x.memberId === 'qwenwork-ui' && x.unmet.some((u) => u.code === MATCH_RULE_CODES.SELF)) && res.excluded.some((x) => x.memberId === 'offline-guy' && x.unmet.some((u) => u.code === MATCH_RULE_CODES.OFFLINE)) && res.excluded.some((x) => x.memberId === 'disabled-guy' && x.unmet.some((u) => u.code === MATCH_RULE_CODES.DISABLED)) && res.excluded.some((x) => x.memberId === 'blocked-guy' && x.unmet.some((u) => u.code === MATCH_RULE_CODES.BLACKLISTED)));
  ok('合格候选按分数排序（workbuddy-ui / doubao）', ids.includes('workbuddy-ui') && ids.includes('doubao') && res.candidates[0].score >= res.candidates[1].score, JSON.stringify(res.candidates.map((c) => [c.memberId, c.score])));
  const wb = res.candidates.find((c) => c.memberId === 'workbuddy-ui');
  ok('候选理由可解释：analysis 标注同义等价、工具显式声明', wb.reasons.some((r) => r.includes('同义能力 doc-gen') && r.includes('等价口径')) && wb.matchedTools.some((t) => t.tool === 'local-exec' && t.level > 0) && res.updatedAt === '2026-12-17T00:00:00.000Z');
  const none = findCandidates({ requesterId: 'a', requiredCapabilities: ['code-review'], requiredTools: [] }, agents);
  ok('无候选返回 NO_CANDIDATE 且给出未满足条件', none.ok === false && none.code === 'NO_CANDIDATE' && none.excluded.every((x) => x.unmet.some((u) => u.code === 'MISSING_CAPABILITY')));
  const toolMiss = findCandidates({ requesterId: 'a', requiredCapabilities: ['file-write'], requiredTools: ['analysis'] }, [AGENTS()[0]]);
  ok('工具权限硬条件过滤：未声明工具被排除 → MISSING_TOOL_PERMISSION', toolMiss.ok === false && toolMiss.excluded[0].unmet.some((u) => u.code === 'MISSING_TOOL_PERMISSION'));
}

console.log('\n[3] WP-03 邀请与响应管理');
{
  const dir = join(TMP, 'wp03'); mkdirSync(dir, { recursive: true });
  let sent = [];
  const mgr = new InvitationManager({ path: join(dir, 'invitations.json'), defaultTtlMs: 120, transport: async (inv) => { sent.push(inv.invitationId); return { ok: true, channel: 'test-channel', detail: inv.inviteeId }; } });
  const c1 = mgr.create({ requestId: 'r1', inviteeId: 'w1', requesterId: 'q1', ttlMs: 120 });
  ok('创建邀请事实契约字段完整', c1.invitation.status === 'PENDING' && c1.invitation.invitationId.startsWith('inv-') && c1.invitation.expiresAt && c1.invitation.idempotencyKey === 'inv:r1:w1');
  const c1dup = mgr.create({ requestId: 'r1', inviteeId: 'w1', requesterId: 'q1', ttlMs: 120 });
  ok('幂等键去重创建', c1dup.deduplicated === true && c1dup.invitation.invitationId === c1.invitation.invitationId);
  let limit = null;
  try { mgr.create({ requestId: 'r1', inviteeId: 'w2', requesterId: 'q1', ttlMs: 120 }); } catch (e) { limit = e; }
  ok('首期单人优先：同请求第二个 PENDING 邀请被拒 → INVITE_LIMIT', limit instanceof InvitationError && limit.code === 'INVITE_LIMIT');
  const sentRes = await mgr.send(c1.invitation.invitationId);
  ok('邀请发送走 transport 并记录投递结果', sentRes.delivery.ok === true && sentRes.delivery.channel === 'test-channel' && sent.includes(c1.invitation.invitationId));
  const acc = mgr.respond(c1.invitation.invitationId, 'ACCEPT', { by: 'w1', reason: '可以帮忙' });
  ok('接受响应 → ACCEPTED + respondedAt/responseReason', acc.invitation.status === 'ACCEPTED' && Boolean(acc.invitation.respondedAt) && acc.invitation.responseReason === '可以帮忙');
  const accDup = mgr.respond(c1.invitation.invitationId, 'ACCEPTED', { by: 'w1' });
  ok('重复接受幂等（deduplicated=true，不产生新关系）', accDup.deduplicated === true && accDup.invitation.status === 'ACCEPTED');
  let conflict = null;
  try { mgr.respond(c1.invitation.invitationId, 'REJECT', { by: 'w1' }); } catch (e) { conflict = e; }
  ok('已接受后再拒绝 → 409 INVITATION_ALREADY_RESPONDED', conflict instanceof InvitationError && conflict.status === 409 && conflict.code === 'INVITATION_ALREADY_RESPONDED');
  const c2 = mgr.create({ requestId: 'r2', inviteeId: 'w2', requesterId: 'q2', ttlMs: 120 });
  const rej = mgr.respond(c2.invitation.invitationId, 'REJECT', { by: 'w2', reason: '没空' });
  ok('拒绝响应 → REJECTED', rej.invitation.status === 'REJECTED' && rej.invitation.responseReason === '没空');
  const c3 = mgr.create({ requestId: 'r3', inviteeId: 'w3', requesterId: 'q3', ttlMs: 30 });
  await sleep(140);
  const exp = mgr.tickExpired(Date.now());
  ok('邀请过期 → EXPIRED', exp.some((x) => x.invitationId === c3.invitation.invitationId) && mgr.get(c3.invitation.invitationId).status === 'EXPIRED');
  let lateAccept = null;
  try { mgr.respond(c3.invitation.invitationId, 'ACCEPT', { by: 'w3', now: Date.now() + 1000 }); } catch (e) { lateAccept = e; }
  ok('过期后接受被拒 → 409 INVITATION_EXPIRED/NOT_RESPONDED', lateAccept instanceof InvitationError && lateAccept.status === 409);
  const c4 = mgr.create({ requestId: 'r4', inviteeId: 'w4', requesterId: 'q4', ttlMs: 1000 });
  const cancelled = mgr.cancel(c4.invitation.invitationId, { by: 'operator', reason: '用户取消' });
  ok('邀请取消 → CANCELLED', cancelled.status === 'CANCELLED' && cancelled.responseReason === '用户取消');
  const mgrFail = new InvitationManager({ path: join(dir, 'inv-fail.json'), transport: async () => { throw new Error('channel down'); } });
  const cf = mgrFail.create({ requestId: 'r5', inviteeId: 'w5', requesterId: 'q5' });
  let sendErr = null;
  try { await mgrFail.send(cf.invitation.invitationId); } catch (e) { sendErr = e; }
  ok('发送失败如实记录且不静默吞错 → 502 INVITATION_SEND_FAILED', sendErr instanceof InvitationError && sendErr.status === 502 && mgrFail.get(cf.invitation.invitationId).delivery.ok === false && mgrFail.get(cf.invitation.invitationId).delivery.error.includes('channel down'));
  eq('风险策略：低风险 autoAccept→auto_accept', evaluateInvitationPolicy({ riskLevel: 'low', policy: { autoAccept: true, autoAcceptRiskLevels: ['low'] } }).action, 'auto_accept');
  eq('风险策略：中风险 autoAccept 不自动接受→require_approval', evaluateInvitationPolicy({ riskLevel: 'medium', policy: { autoAccept: true, autoAcceptRiskLevels: ['low'] } }).action, 'require_approval');
  eq('风险策略：高风险禁止→forbid', evaluateInvitationPolicy({ riskLevel: 'high', policy: { forbiddenRiskLevels: ['high'] } }).action, 'forbid');
  ok('风险等级估计：NEED_REVIEW→medium，admin 工具→high', estimateRiskLevel({ reason: 'NEED_REVIEW' }) === 'medium' && estimateRiskLevel({ requiredTools: ['admin'] }) === 'high');
}

console.log('\n[4] WP-04 动态临时编队与隔离');
{
  const dir = join(TMP, 'wp04'); mkdirSync(dir, { recursive: true });
  const teamsFile = join(dir, 'teams.json'); const rolesFile = join(dir, 'roles.json');
  writeFileSync(teamsFile, JSON.stringify({ version: 1, teams: [{ id: 'basic-default', name: '固定编队' }] }));
  writeFileSync(rolesFile, JSON.stringify({ version: 1, roles: [] }));
  const teamsHash = sha(teamsFile); const rolesHash = sha(rolesFile);
  const mgr = new DynamicFormationManager({ path: join(dir, 'formations.json'), policy: { maxCollaboratorsPerRequest: 1, maxCollaboratorsPerParent: 2, maxRecruitmentsPerParent: 2, maxDepth: 1, maxBudgetUnits: 2, defaultTtlMs: 60000 } });
  const req = { requestId: 'r1', parentTaskId: 'pt-1', requesterId: 'qwenwork-ui', reason: 'NEED_REVIEW', requiredTools: ['local-exec'], requiredCapabilities: ['analysis'], deadline: new Date(Date.now() + 60000).toISOString(), taskDescription: '复核', expectedOutput: '报告', requestedTempRole: 'reviewer' };
  let notAcc = null;
  try { mgr.createFromInvitation({ invitation: { invitationId: 'i1', status: 'PENDING' }, request: req, member: AGENTS()[2], ownerId: req.requesterId }); } catch (e) { notAcc = e; }
  ok('未接受邀请不能创建动态编队 → INVITATION_NOT_ACCEPTED', notAcc instanceof DynamicFormationError && notAcc.code === 'INVITATION_NOT_ACCEPTED');
  const f1 = mgr.createFromInvitation({ invitation: { invitationId: 'i1', status: 'ACCEPTED' }, request: req, member: AGENTS()[2], ownerId: req.requesterId, tempRole: 'reviewer' });
  ok('接受后创建 DYNAMIC 临时编队并关联父任务/成员角色', f1.type === 'DYNAMIC' && f1.parentTaskId === 'pt-1' && f1.status === 'ACTIVE' && f1.members[0].memberId === 'workbuddy-ui' && f1.members[0].tempRole === 'reviewer' && f1.policySnapshot.maxCollaboratorsPerParent === 2);
  ok('临时角色不写永久 RoleRegistry、固定编队/职位文件零改动', sha(teamsFile) === teamsHash && sha(rolesFile) === rolesHash && mgr.list({ parentTaskId: 'pt-1' }).every((f) => f.type === 'DYNAMIC'));
  ok('创建时冻结成员/权限/策略快照', f1.members[0].capabilitiesSnapshot['doc-gen'] === 0.9 && f1.members[0].temporaryPermissions.canReviewOthers === true && f1.members[0].temporaryPermissions.canWriteFiles === false && Object.isFrozen(f1.policySnapshot) === false && JSON.stringify(f1.members[0].capabilitiesSnapshot) === JSON.stringify(AGENTS()[2].capabilities));
  let perReq = null;
  try { mgr.createFromInvitation({ invitation: { invitationId: 'i2', status: 'ACCEPTED' }, request: req, member: AGENTS()[0], ownerId: req.requesterId }); } catch (e) { perReq = e; }
  ok('单次求助协作者数量限制（默认 1）→ COLLABORATOR_LIMIT_EXCEEDED', perReq instanceof DynamicFormationError && perReq.code === 'COLLABORATOR_LIMIT_EXCEEDED');
  const req2 = { ...req, requestId: 'r2', taskDescription: '第二次' };
  const f2 = mgr.createFromInvitation({ invitation: { invitationId: 'i3', status: 'ACCEPTED' }, request: req2, member: AGENTS()[0], ownerId: req.requesterId });
  const req3 = { ...req, requestId: 'r3', taskDescription: '第三次' };
  let totalErr = null;
  try { mgr.createFromInvitation({ invitation: { invitationId: 'i4', status: 'ACCEPTED' }, request: req3, member: AGENTS()[1], ownerId: req.requesterId }); } catch (e) { totalErr = e; }
  ok('单任务总协作者/招募次数上限 → COLLABORATOR_TOTAL_LIMIT', totalErr instanceof DynamicFormationError && ['COLLABORATOR_TOTAL_LIMIT', 'RECRUIT_LIMIT_EXCEEDED'].includes(totalErr.code));
  let depthErr = null;
  try { mgr.createFromInvitation({ invitation: { invitationId: 'i5', status: 'ACCEPTED' }, request: { ...req, requestId: 'r-depth', parentTaskId: 'pt-depth' }, member: AGENTS()[1], ownerId: 'x', depth: 5 }); } catch (e) { depthErr = e; }
  ok('协作深度超限 → COLLAB_DEPTH_EXCEEDED', depthErr instanceof DynamicFormationError && depthErr.code === 'COLLAB_DEPTH_EXCEEDED');
  ok('资源预算扣减与超限拦截', mgr.consumeBudget(f1.formationId, 1).used === 1 && (() => { try { mgr.consumeBudget(f1.formationId, 5); return false; } catch (e) { return e.code === 'BUDGET_EXCEEDED'; } })());
  const paused = mgr.pause(f1.formationId, { by: 'op' });
  const resumed = mgr.resume(f1.formationId, { by: 'op' });
  ok('暂停/恢复与非法迁移校验', paused.status === 'PAUSED' && resumed.status === 'ACTIVE' && (() => { try { mgr.transition(f1.formationId, 'BACK'); return false; } catch (e) { return e.code === 'BAD_TRANSITION'; } })());
  const revoked = await mgr.revokePermissions(f1.formationId, { by: 'op' });
  const after = mgr.get(f1.formationId);
  ok('撤销临时授权并记录结果（权限清空 + revocations）', revoked.ok === true && after.members[0].revokedAt && after.members[0].temporaryPermissions.canReviewOthers === false && after.revocations.length === 1);
  const failRev = await mgr.revokePermissions(f2.formationId, { by: 'op', revokeHook: async () => { throw new Error('hook fail'); } });
  ok('撤销失败如实记录高优先级告警，不伪装成功', failRev.ok === false && failRev.results[0].ok === false && mgr.get(f2.formationId).revocations.at(-1).ok === false);
}

console.log('\n[5] WP-05 子任务派发与结果回传');
{
  const dir = join(TMP, 'wp05'); mkdirSync(dir, { recursive: true });
  let taskCounter = 0;
  const engine = new TaskEngine({
    path: join(dir, 'tasks.json'), pollIntervalMs: 10,
    dispatcher: async (task) => {
      taskCounter += 1;
      if (task.prompt.includes('失败')) return JSON.stringify({ status: 'FAILED', summary: '做不了' });
      if (task.prompt.includes('非结构化')) return 'plain text answer';
      if (task.prompt.includes('产物包裹')) return '产物已落盘（300 字节）\n\n---\n\n# 标题\n\n{"status":"COMPLETED","summary":"含大括号 } 的摘要","artifacts":[],"evidence":{"wordCount":88}}\n\n## 回报\n结论：完成\n遗留：无';
      if (task.prompt.includes('被阻塞')) return '产物已落盘（50 字节）\n\n---\n\nBLOCKED: 缺少必要输入文件\n\n## 回报\n结论：无法完成\n遗留：缺输入';
      if (task.prompt.includes('缺产物')) return JSON.stringify({ status: 'COMPLETED', summary: '完成', artifacts: ['no-such-file-xyz.txt'] });
      return JSON.stringify({ status: 'COMPLETED', summary: `完成 #${taskCounter}`, artifacts: [] });
    },
  });
  const fmgr = new DynamicFormationManager({ path: join(dir, 'formations.json'), policy: { defaultTtlMs: 60000, maxBudgetUnits: 10 } });
  const req = { requestId: 'r1', parentTaskId: 'pt-1', requesterId: 'qwenwork-ui', reason: 'MISSING_CAPABILITY', requiredCapabilities: ['analysis', 'file-write'], requiredTools: ['file-write'], deadline: new Date(Date.now() + 60000).toISOString(), taskDescription: '做子任务', expectedOutput: 'JSON 结果' };
  const formation = fmgr.createFromInvitation({ invitation: { invitationId: 'i1', status: 'ACCEPTED' }, request: req, member: AGENTS()[2], ownerId: req.requesterId, tempRole: 'collaborator' });
  const smgr = new SubtaskManager({ path: join(dir, 'subtasks.json'), engine, workspaceRoot: dir, defaultTimeoutMs: 5000 });
  const d1 = smgr.dispatch({ formationId: formation.formationId, assigneeId: 'workbuddy-ui', objective: '整理报告', inputRefs: ['docs/a.md'], expectedOutput: '摘要', allowedTools: ['file-write'], forbiddenActions: ['不得删除源文件'], idempotencyKey: 'key-1' }, { formation, chain: ['qwenwork-ui'] });
  ok('子任务派发复用 TaskEngine 并生成唯一 subtaskId/engineTaskId/幂等键', d1.subtask.subtaskId.startsWith('ds-') && d1.subtask.engineTaskId?.startsWith('ft-') && d1.subtask.idempotencyKey === 'key-1' && d1.subtask.status === 'DISPATCHED');
  const engTask = engine.get(d1.subtask.engineTaskId);
  ok('最小必要上下文：只传目标/输入引用/预期输出/工具边界，不传父任务完整上下文', engTask.context.includes('整理报告') && engTask.context.includes('docs/a.md') && !engTask.context.includes('做子任务') && !engTask.context.includes('SECRET_TOKEN') && engTask.prompt.includes('JSON'));
  const d1dup = smgr.dispatch({ formationId: formation.formationId, assigneeId: 'workbuddy-ui', objective: '整理报告', expectedOutput: '摘要', allowedTools: ['file-write'], idempotencyKey: 'key-1' }, { formation, chain: ['qwenwork-ui'] });
  ok('重复派发幂等：不产生第二个子任务/不重复执行', d1dup.deduplicated === true && d1dup.subtask.subtaskId === d1.subtask.subtaskId && [...smgr.subtasks.values()].length === 1);
  let permErr = null;
  try { smgr.dispatch({ formationId: formation.formationId, assigneeId: 'workbuddy-ui', objective: '调用命令', expectedOutput: '输出', allowedTools: ['local-exec'] }, { formation, chain: [] }); } catch (e) { permErr = e; }
  ok('服务端权限检查：临时角色未授权工具被拒 → 403 SUBTASK_PERMISSION_DENIED', permErr instanceof SubtaskError && permErr.status === 403 && permErr.code === 'SUBTASK_PERMISSION_DENIED');
  let loopErr = null;
  try { smgr.dispatch({ formationId: formation.formationId, assigneeId: 'workbuddy-ui', objective: '循环', expectedOutput: 'x', allowedTools: [] }, { formation, chain: ['qwenwork-ui', 'workbuddy-ui'] }); } catch (e) { loopErr = e; }
  ok('循环求助拦截：成员在请求链中 → 409 HELP_CYCLE', loopErr instanceof SubtaskError && loopErr.status === 409 && loopErr.code === 'HELP_CYCLE');
  await engine.waitFor(d1.subtask.engineTaskId, { timeoutMs: 3000 });
  const s1 = smgr.syncFromEngine(d1.subtask.subtaskId);
  ok('结构化结果接收 → RESULT_RECEIVED，携带 summary/artifacts', s1.status === 'RESULT_RECEIVED' && s1.result.status === 'COMPLETED' && s1.result.summary.startsWith('完成') && Array.isArray(s1.result.artifacts));
  const q1 = engine.getResult(d1.subtask.engineTaskId, { limit: 200 }).quality;
  ok('P1-3 结构化结果校验通过 → 引擎任务 formatValid=true（真实机器证据）', q1.formatValid === true, JSON.stringify(q1));
  let selfVerify = null;
  try { smgr.verifyResult(d1.subtask.subtaskId, { accepted: true, by: 'workbuddy-ui' }); } catch (e) { selfVerify = e; }
  ok('执行者不能自审 → 403 SELF_VERIFY_FORBIDDEN', selfVerify instanceof SubtaskError && selfVerify.status === 403 && selfVerify.code === 'SELF_VERIFY_FORBIDDEN');
  const verified = smgr.verifyResult(d1.subtask.subtaskId, { accepted: true, by: 'qwenwork-ui', evidence: '人工核对通过' });
  ok('父任务负责人验证通过 → VERIFIED（不能仅凭 COMPLETED 自动可信）', verified.status === 'VERIFIED' && verified.verification.accepted === true && verified.verification.by === 'qwenwork-ui');
  let notVerifiable = null;
  try { smgr.verifyResult(d1.subtask.subtaskId, { accepted: true, by: 'qwenwork-ui' }); } catch (e) { notVerifiable = e; }
  ok('终态子任务不能再次验证 → 409 SUBTASK_NOT_VERIFIABLE', notVerifiable instanceof SubtaskError && notVerifiable.status === 409);

  const mk = (objective, key, tools = []) => smgr.dispatch({ formationId: formation.formationId, assigneeId: 'workbuddy-ui', objective, expectedOutput: '输出', allowedTools: tools, idempotencyKey: key }, { formation, chain: [] });
  const dBad = mk('返回非结构化', 'key-bad');
  const dArt = mk('缺产物任务', 'key-art');
  const dFail = mk('失败任务', 'key-fail');
  const dBadVer = mk('需要返工', 'key-rework');
  const dWrapped = mk('产物包裹输出', 'key-wrapped');
  const dBlocked = mk('被阻塞任务', 'key-blocked');
  await Promise.all([dBad, dArt, dFail, dBadVer, dWrapped, dBlocked].map((x) => engine.waitFor(x.subtask.engineTaskId, { timeoutMs: 3000 })));
  const sWrapped = smgr.syncFromEngine(dWrapped.subtask.subtaskId);
  ok('真实产物协议输出（引擎头 + 标题 + JSON + ## 回报）可提取结构化结果', sWrapped.status === 'RESULT_RECEIVED' && sWrapped.result?.summary === '含大括号 } 的摘要' && sWrapped.result?.evidence?.wordCount === 88);
  const sBlocked = smgr.syncFromEngine(dBlocked.subtask.subtaskId);
  ok('成员按驱动约定写 BLOCKED → NEEDS_ATTENTION（RESULT_BLOCKED）', sBlocked.status === 'NEEDS_ATTENTION' && sBlocked.error?.code === 'RESULT_BLOCKED' && sBlocked.error?.message.includes('缺少必要输入文件'));
  const sBad = smgr.syncFromEngine(dBad.subtask.subtaskId);
  ok('非结构化结果 → NEEDS_ATTENTION（RESULT_NOT_STRUCTURED）', sBad.status === 'NEEDS_ATTENTION' && sBad.error?.code === 'RESULT_NOT_STRUCTURED');
  const sArt = smgr.syncFromEngine(dArt.subtask.subtaskId);
  ok('产物引用不存在 → NEEDS_ATTENTION（RESULT_INCOMPLETE）', sArt.status === 'NEEDS_ATTENTION' && sArt.error?.code === 'RESULT_INCOMPLETE');
  const qBad = engine.getResult(dBad.subtask.engineTaskId, { limit: 200 }).quality;
  const qBlocked = engine.getResult(dBlocked.subtask.engineTaskId, { limit: 200 }).quality;
  const qArt = engine.getResult(dArt.subtask.engineTaskId, { limit: 200 }).quality;
  ok('P1-3 非结构化结果 → formatValid=false；BLOCKED 保持 null 不冒充；缺产物但 JSON 合规 → true', qBad.formatValid === false && qBlocked.formatValid === null && qArt.formatValid === true, JSON.stringify({ bad: qBad.formatValid, blocked: qBlocked.formatValid, art: qArt.formatValid }));
  const sFail = smgr.syncFromEngine(dFail.subtask.subtaskId);
  ok('成员返回 FAILED → FAILED 记录错误', sFail.status === 'FAILED' && sFail.error?.code === 'MEMBER_REPORTED_FAILED');
  const sRet = smgr.syncFromEngine(dBadVer.subtask.subtaskId);
  const returned = smgr.verifyResult(dBadVer.subtask.subtaskId, { accepted: false, by: 'qwenwork-ui', reason: '结论缺数据' });
  ok('父任务验证不通过 → RETURNED', returned.status === 'RETURNED' && returned.verification.accepted === false);
  const rw = smgr.rework(dBadVer.subtask.subtaskId, { by: 'qwenwork-ui', reason: '补充数据', formation, chain: [] });
  ok('退回返工创建新子任务并关联 reworkOf', rw.subtask.subtaskId !== dBadVer.subtask.subtaskId && rw.subtask.reworkOf === dBadVer.subtask.subtaskId && rw.subtask.attempts === 1);
  ok('返工后旧子任务转 REWORKED 并退出 active 集合', smgr.get(dBadVer.subtask.subtaskId).status === 'REWORKED' && !smgr.list({ active: true }).some((x) => x.subtaskId === dBadVer.subtask.subtaskId));
  const rwDup = smgr.rework(dBadVer.subtask.subtaskId, { by: 'qwenwork-ui', reason: '重复调用', formation, chain: [] });
  ok('对已返工旧子任务重复 rework 幂等返回已有返工子任务', rwDup.deduplicated === true && rwDup.subtask.subtaskId === rw.subtask.subtaskId);
  await engine.waitFor(rw.subtask.engineTaskId, { timeoutMs: 3000 });
  ok('返工子任务可再次接收结果', smgr.syncFromEngine(rw.subtask.subtaskId).status === 'RESULT_RECEIVED');
  // 超时：直接派发一个阻塞任务（不 await 完成）
  const engineSlow = new TaskEngine({ path: join(dir, 'tasks-slow.json'), pollIntervalMs: 10, dispatcher: () => new Promise((r) => setTimeout(() => r('{"status":"COMPLETED","summary":"slow"}'), 500)) });
  const slowMgr = new SubtaskManager({ path: join(dir, 'subtasks-slow.json'), engine: engineSlow, workspaceRoot: dir, defaultTimeoutMs: 1000 });
  const ds = slowMgr.dispatch({ formationId: formation.formationId, assigneeId: 'workbuddy-ui', objective: '慢任务', expectedOutput: '输出', allowedTools: [], timeoutMs: 50 }, { formation, chain: [] });
  const ticked = slowMgr.tick({ now: Date.now() + 1000 });
  ok('子任务超时处理 → TIMEOUT（走 tick 期限扫描）', ticked.timedOut.some((x) => x.subtaskId === ds.subtask.subtaskId && x.status === 'TIMEOUT'));
  const ds2 = slowMgr.dispatch({ formationId: formation.formationId, assigneeId: 'workbuddy-ui', objective: '人工接管任务', expectedOutput: '输出', allowedTools: [], timeoutMs: 5000 }, { formation, chain: [] });
  const takeover = slowMgr.takeOver(ds2.subtask.subtaskId, { by: 'op', reason: '人工接管' });
  ok('人工接管 → NEEDS_ATTENTION 并记录 MANUAL_TAKEOVER', takeover.status === 'NEEDS_ATTENTION' && takeover.error?.code === 'MANUAL_TAKEOVER');
  const dsLate = slowMgr.dispatch({ formationId: formation.formationId, assigneeId: 'workbuddy-ui', objective: '超时后返工任务', expectedOutput: '输出', allowedTools: [], timeoutMs: 4000 }, { formation, chain: [] });
  slowMgr.tick({ now: Date.now() + 5000 });
  const rwLate = slowMgr.rework(dsLate.subtask.subtaskId, { by: 'op', reason: '超时返工', formation, chain: [] });
  ok('超时/过期子任务返工获得新的执行时限（不继承已过期 deadline）', rwLate.subtask.status === 'DISPATCHED' && Date.parse(rwLate.subtask.deadline) - Date.now() > 3000 && rwLate.subtask.subtaskId !== dsLate.subtask.subtaskId);
  const rwTiny = slowMgr.rework(ds.subtask.subtaskId, { by: 'op', reason: '极短时限超时后返工', formation, chain: [] });
  ok('旧时限过短（50ms）的返工回退到默认子任务时限，不再秒超时', rwTiny.subtask.status === 'DISPATCHED' && Date.parse(rwTiny.subtask.deadline) - Date.now() > 800);
  engine.close(); engineSlow.close();
}

console.log('\n[6] WP-06 编排生命周期、审计与重启恢复');
{
  const dir = join(TMP, 'wp06'); mkdirSync(dir, { recursive: true });
  const engine = new TaskEngine({
    path: join(dir, 'tasks.json'), pollIntervalMs: 10,
    dispatcher: async (task) => JSON.stringify({ status: 'COMPLETED', summary: `子任务完成：${task.title}`, artifacts: [] }),
  });
  const mkCollab = (opts = {}) => new DynamicCollaboration({
    dir: join(dir, 'dynamic'), engine, workspaceRoot: dir,
    agentsProvider: async () => AGENTS(),
    invitationTtlMs: opts.invitationTtlMs ?? 200,
    policy: opts.policy ?? { maxCollaboratorsPerParent: 2, maxBudgetUnits: 10 },
    invitationPolicy: opts.invitationPolicy ?? { autoAccept: false },
    transport: opts.transport,
    revokeHook: opts.revokeHook,
    autoRecover: opts.autoRecover,
  });
  const collab = mkCollab();
  // 6.1 正常闭环
  const started = await collab.requestHelp({ parentTaskId: 'pt-e2e', requesterId: 'qwenwork-ui', reason: 'MISSING_CAPABILITY', requiredCapabilities: ['analysis', 'file-write'], requiredTools: ['file-write'], taskDescription: '需要复核并整理报告', expectedOutput: '报告文件' });
  ok('求助→匹配→邀请（PENDING）状态机推进', started.ok === true && started.request.status === 'INVITING' && started.invitation?.status === 'PENDING' && started.candidates.length >= 1 && started.request.riskLevel === 'low');
  ok('重复求助去重（返回已有请求与邀请）', (await collab.requestHelp({ parentTaskId: 'pt-e2e', requesterId: 'qwenwork-ui', reason: 'MISSING_CAPABILITY', requiredCapabilities: ['analysis', 'file-write'], requiredTools: ['file-write'], taskDescription: '需要复核并整理报告', expectedOutput: '报告文件' })).deduplicated === true);
  const invitee = started.invitation.inviteeId;
  const accepted = await collab.respondInvitation(started.invitation.invitationId, 'ACCEPT', { by: invitee });
  ok('邀请接受→FORMING→ACTIVE 临时编队创建', accepted.ok === true && accepted.request.status === 'ACTIVE' && accepted.formation?.type === 'DYNAMIC' && accepted.formation.members[0].memberId === invitee);
  const fid = accepted.formation.formationId;
  let dupResp = await collab.respondInvitation(started.invitation.invitationId, 'ACCEPT', { by: invitee });
  ok('重复响应邀请幂等返回同一编队', dupResp.deduplicated === true && dupResp.formation.formationId === fid);
  const sub = collab.dispatchSubtask({ formationId: fid, assigneeId: invitee, objective: '整理报告', expectedOutput: '报告', allowedTools: ['file-write'] });
  await engine.waitFor(sub.subtask.engineTaskId, { timeoutMs: 3000 });
  ok('子任务同步为 RESULT_RECEIVED', collab.syncSubtask(sub.subtask.subtaskId).status === 'RESULT_RECEIVED');
  // 未验证前不能 complete
  let activeErr = null;
  try { await collab.complete(started.request.requestId, { by: 'qwenwork-ui' }); } catch (e) { activeErr = e; }
  ok('存在未验证子任务时不能宣称完成 → 409 SUBTASKS_ACTIVE', activeErr instanceof DynamicCollabError && activeErr.status === 409 && activeErr.code === 'SUBTASKS_ACTIVE');
  collab.verifySubtask(sub.subtask.subtaskId, { accepted: true, by: 'qwenwork-ui', evidence: '已对照目标核对' });
  const done = await collab.complete(started.request.requestId, { by: 'qwenwork-ui' });
  ok('正常结束：请求 COMPLETED、编队 COMPLETED、临时授权撤销、负载释放', done.request.status === 'COMPLETED' && done.formations[0].status === 'COMPLETED' && done.formations[0].members[0].revokedAt && done.formations[0].members[0].releasedAt && done.formations[0].revocations[0].ok === true);
  ok('审计历史保留（JSONL 包含关键事件）', existsSync(join(dir, 'dynamic', 'audit.jsonl')) && ['collab.formed', 'subtask.dispatched', 'subtask.verified', 'collab.end'].every((k) => readFileSync(join(dir, 'dynamic', 'audit.jsonl'), 'utf8').includes(k)));

  // 6.2 拒绝切换下一候选人 / 无候选
  const col2 = mkCollab({ policy: { maxCollaboratorsPerParent: 5, maxBudgetUnits: 10 } });
  const st2 = await col2.requestHelp({ parentTaskId: 'pt-reject', requesterId: 'qwenwork-ui', requiredCapabilities: ['file-write'], taskDescription: '需要执行与审查', expectedOutput: '结果' });
  const firstInvitee = st2.invitation.inviteeId;
  const rej = await col2.respondInvitation(st2.invitation.invitationId, 'REJECT', { by: firstInvitee, reason: '忙' });
  ok('拒绝后切换下一候选人（同请求新邀请）', rej.ok === true && rej.code === 'NEXT_CANDIDATE' && rej.invitation.inviteeId !== firstInvitee && rej.request.status === 'INVITING');
  const rej2 = await col2.respondInvitation(rej.invitation.invitationId, 'REJECT', { by: rej.invitation.inviteeId });
  ok('所有候选人拒绝 → 请求 FAILED（ALL_CANDIDATES_REJECTED）', rej2.ok === false && rej2.request.status === 'FAILED' && rej2.request.failureReason === 'ALL_CANDIDATES_REJECTED');
  const stNone = await col2.requestHelp({ parentTaskId: 'pt-none', requesterId: 'qwenwork-ui', requiredCapabilities: ['code-review'], taskDescription: '需要代码审查', expectedOutput: '审查意见' });
  ok('无候选返回 NO_CANDIDATE 且请求 FAILED', stNone.ok === false && stNone.code === 'NO_CANDIDATE' && stNone.request.status === 'FAILED' && stNone.request.failureReason === 'NO_CANDIDATE');

  // 6.3 拒绝/超时后邀请过期自动切候选
  const col3 = mkCollab({ invitationTtlMs: 40 });
  const st3 = await col3.requestHelp({ parentTaskId: 'pt-ttl', requesterId: 'qwenwork-ui', requiredCapabilities: ['file-write'], taskDescription: '会超时的邀请', expectedOutput: '结果' });
  const tickRes = await col3.tick({ now: Date.now() + 5000 });
  ok('邀请超时 → 自动切下一候选', tickRes.expiredInvitations.includes(st3.invitation.invitationId) && tickRes.nextInvitations.length === 1 && col3.requests.get(st3.request.requestId).status === 'INVITING');

  // 6.4 自动接受边界 / 禁止策略
  const colAuto = mkCollab({ invitationPolicy: { autoAccept: true, autoAcceptRiskLevels: ['low'] } });
  const auto = await colAuto.requestHelp({ parentTaskId: 'pt-auto', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], taskDescription: '低风险自动接受', expectedOutput: '结果' });
  ok('策略 autoAccept 低风险自动接受并直接建编队 ACTIVE', auto.autoAccepted === true && auto.request.status === 'ACTIVE' && auto.formation?.status === 'ACTIVE');
  const colForbid = mkCollab({ invitationPolicy: { forbiddenRiskLevels: ['high'] } });
  colForbid.agentsProvider = async () => [...AGENTS(), { id: 'deploy-bot', name: 'deploy-bot', status: 'connected', capabilities: { 'file-write': 0.9, deploy: 0.9 } }];
  let forbidErr = null;
  try { await colForbid.requestHelp({ parentTaskId: 'pt-forbid', requesterId: 'qwenwork-ui', requiredCapabilities: ['file-write'], requiredTools: ['deploy'], taskDescription: '高风险发布协作', expectedOutput: 'x' }); } catch (e) { forbidErr = e; }
  ok('策略禁止高风险 → 403 POLICY_FORBIDDEN', forbidErr instanceof DynamicCollabError && forbidErr.status === 403 && forbidErr.code === 'POLICY_FORBIDDEN');

  // 6.5 暂停/恢复 + 取消 wait + 恢复校验
  const colP = mkCollab();
  const pStart = await colP.requestHelp({ parentTaskId: 'pt-pause', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], taskDescription: '暂停测试', expectedOutput: '结果' });
  const pAcc = await colP.respondInvitation(pStart.invitation.invitationId, 'ACCEPT', { by: pStart.invitation.inviteeId });
  const pausedRes = colP.pause(pStart.request.requestId, { by: 'op' });
  ok('暂停：请求/编队进入 PAUSED', pausedRes.request.status === 'PAUSED' && pausedRes.formations[0].status === 'PAUSED');
  let pausedDispatch = null;
  try { colP.dispatchSubtask({ formationId: pAcc.formation.formationId, assigneeId: pAcc.formation.members[0].memberId, objective: 'x', expectedOutput: 'y' }); } catch (e) { pausedDispatch = e; }
  ok('暂停中拒绝新派单 → COLLAB_NOT_ACTIVE/PAUSED', Boolean(pausedDispatch) && ['COLLAB_NOT_ACTIVE', 'FORMATION_PAUSED'].includes(pausedDispatch.code));
  const resumedRes = await colP.resume(pStart.request.requestId, { by: 'op' });
  ok('恢复前检查成员连接与权限有效期 → 恢复 ACTIVE', resumedRes.request.status === 'ACTIVE' && resumedRes.formations[0].status === 'ACTIVE');
  // 成员不可用恢复失败
  colP.pause(pStart.request.requestId, { by: 'op' });
  colP.agentsProvider = async () => AGENTS().map((a) => (a.id === pAcc.formation.members[0].memberId ? { ...a, status: 'offline' } : a));
  let resumeErr = null;
  try { await colP.resume(pStart.request.requestId, { by: 'op' }); } catch (e) { resumeErr = e; }
  ok('恢复时成员离线 → 409 MEMBER_UNAVAILABLE', resumeErr instanceof DynamicCollabError && resumeErr.code === 'MEMBER_UNAVAILABLE');

  // 6.6 用户取消 + 在途 wait/cancel
  const engineBlk = new TaskEngine({ path: join(dir, 'tasks-blk.json'), pollIntervalMs: 10, dispatcher: () => new Promise((r) => setTimeout(() => r('{"status":"COMPLETED","summary":"late"}'), 300)) });
  const colC = new DynamicCollaboration({ dir: join(dir, 'dynamic-cancel'), engine: engineBlk, workspaceRoot: dir, agentsProvider: async () => AGENTS(), policy: { maxCollaboratorsPerParent: 2 }, autoRecover: false });
  const cStart = await colC.requestHelp({ parentTaskId: 'pt-cancel', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], taskDescription: '取消测试', expectedOutput: '结果' });
  const cAcc = await colC.respondInvitation(cStart.invitation.invitationId, 'ACCEPT', { by: cStart.invitation.inviteeId });
  const cSub = colC.dispatchSubtask({ formationId: cAcc.formation.formationId, assigneeId: cAcc.formation.members[0].memberId, objective: '慢任务', expectedOutput: 'y', allowedTools: [] });
  const waitRes = await colC.cancel(cStart.request.requestId, { by: 'op', reason: '用户取消', inFlight: 'wait' });
  ok('在途 wait 取消：先标记 pendingCancel，不直接删除运行上下文', waitRes.pending === true && waitRes.request.status === 'ACTIVE' && waitRes.request.pendingCancel?.by === 'op');
  await engineBlk.waitFor(cSub.subtask.engineTaskId, { timeoutMs: 3000 });
  const tickC = await colC.tick({ now: Date.now() + 5000 });
  const afterWait = colC.requests.get(cStart.request.requestId);
  ok('在途任务结束后收尾为 CANCELLED 并撤销授权', afterWait.status === 'CANCELLED' && colC.formations.get(cAcc.formation.formationId).members[0].revokedAt, `status=${afterWait.status} pending=${JSON.stringify(afterWait.pendingCancel)} tick=${JSON.stringify(tickC)} formation=${JSON.stringify(colC.formations.get(cAcc.formation.formationId).status)} subtask=${JSON.stringify(colC.subtasks.get(cSub.subtask.subtaskId).status)}`);
  engineBlk.close();

  // 6.7 异常结束 + 撤销失败不得宣称完成
  const colF = mkCollab({ revokeHook: async () => { throw new Error('revoke down'); } });
  const fStart = await colF.requestHelp({ parentTaskId: 'pt-revfail', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], taskDescription: '撤销失败测试', expectedOutput: '结果' });
  const fAcc = await colF.respondInvitation(fStart.invitation.invitationId, 'ACCEPT', { by: fStart.invitation.inviteeId });
  let revErr = null;
  try { await colF.cancel(fStart.request.requestId, { by: 'op' }); } catch (e) { revErr = e; }
  ok('撤销临时授权失败 → 500 REVOCATION_FAILED，不宣称已结束', revErr instanceof DynamicCollabError && revErr.status === 500 && revErr.code === 'REVOCATION_FAILED' && colF.requests.get(fStart.request.requestId).status === 'ACTIVE' && colF.requests.get(fStart.request.requestId).failureReason === 'REVOCATION_FAILED');
  const colFail = mkCollab();
  const flStart = await colFail.requestHelp({ parentTaskId: 'pt-fail', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], taskDescription: '异常结束测试', expectedOutput: '结果' });
  const flAcc = await colFail.respondInvitation(flStart.invitation.invitationId, 'ACCEPT', { by: flStart.invitation.inviteeId });
  const failed = await colFail.fail(flStart.request.requestId, { by: 'op', reason: '资源不足' });
  ok('异常结束：请求/编队 FAILED，保留审计与撤销记录', failed.request.status === 'FAILED' && failed.formations[0].status === 'FAILED' && failed.formations[0].revokedAt === undefined && failed.formations[0].revocations.length === 1 && failed.formations[0].closeReason === '资源不足');

  // 6.8 重启恢复
  const engineR = new TaskEngine({ path: join(dir, 'tasks-r.json'), pollIntervalMs: 10, dispatcher: () => new Promise((r) => setTimeout(() => r('{"status":"COMPLETED","summary":"never"}'), 500)) });
  const dirR = join(dir, 'dynamic-restart');
  const colR = new DynamicCollaboration({ dir: dirR, engine: engineR, workspaceRoot: dir, agentsProvider: async () => AGENTS(), policy: { maxCollaboratorsPerParent: 2 }, autoRecover: false });
  const rStart = await colR.requestHelp({ parentTaskId: 'pt-restart', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], taskDescription: '重启恢复测试', expectedOutput: '结果' });
  const rAcc = await colR.respondInvitation(rStart.invitation.invitationId, 'ACCEPT', { by: rStart.invitation.inviteeId });
  const rSub = colR.dispatchSubtask({ formationId: rAcc.formation.formationId, assigneeId: rAcc.formation.members[0].memberId, objective: '在途任务', expectedOutput: 'y', allowedTools: [] });
  // 模拟服务重启：新引擎实例 + 新编排器实例（同一目录）
  engineR.close();
  const engineR2 = new TaskEngine({ path: join(dir, 'tasks-r.json'), pollIntervalMs: 10, dispatcher: async () => '{"status":"COMPLETED","summary":"x"}' });
  const colR2 = new DynamicCollaboration({ dir: dirR, engine: engineR2, workspaceRoot: dir, agentsProvider: async () => AGENTS(), autoRecover: true });
  ok('重启恢复：请求/编队/子任务状态持久化读回', colR2.requests.get(rStart.request.requestId).status === 'ACTIVE' && colR2.formations.get(rAcc.formation.formationId).status === 'ACTIVE' && colR2.subtasks.get(rSub.subtask.subtaskId).status === 'NEEDS_ATTENTION');
  ok('重启后无法确认的在途子任务标 NEEDS_ATTENTION，不假装成功', colR2.subtasks.get(rSub.subtask.subtaskId).error?.code === 'NEEDS_ATTENTION');
  // 重启后未结束邀请仍保留并可按过期处理
  const colR3 = new DynamicCollaboration({ dir: join(dir, 'dynamic-inv'), engine: engineR2, workspaceRoot: dir, agentsProvider: async () => AGENTS(), invitationTtlMs: 200 });
  const invReq = await colR3.requestHelp({ parentTaskId: 'pt-inv', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], taskDescription: '邀请保留', expectedOutput: '结果' });
  const colR4 = new DynamicCollaboration({ dir: join(dir, 'dynamic-inv'), engine: engineR2, workspaceRoot: dir, agentsProvider: async () => AGENTS(), invitationTtlMs: 200 });
  ok('重启后 PENDING 邀请保留', colR4.invitations.get(invReq.invitation.invitationId).status === 'PENDING');
  const tickR = await colR4.tick({ now: Date.now() + 5000 });
  ok('重启后过期邀请可被 tick 处理', tickR.expiredInvitations.includes(invReq.invitation.invitationId), JSON.stringify(tickR));
  // 6.9 返工后受控完成闭环（回归：旧子任务 RETURNED 永久占 active 导致 complete 409 死锁）
  const engineW = new TaskEngine({ path: join(dir, 'tasks-rw.json'), pollIntervalMs: 10, dispatcher: async (t) => JSON.stringify({ status: 'COMPLETED', summary: `完成：${t.title}`, artifacts: [] }) });
  const colW = new DynamicCollaboration({ dir: join(dir, 'dynamic-rework'), engine: engineW, workspaceRoot: dir, agentsProvider: async () => AGENTS(), policy: { maxCollaboratorsPerParent: 2, maxBudgetUnits: 10 }, autoRecover: false });
  const wStart = await colW.requestHelp({ parentTaskId: 'pt-rework-done', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], requiredTools: ['file-write'], taskDescription: '返工闭环', expectedOutput: '结果' });
  const wAcc = await colW.respondInvitation(wStart.invitation.invitationId, 'ACCEPT', { by: wStart.invitation.inviteeId });
  const wSub = colW.dispatchSubtask({ formationId: wAcc.formation.formationId, assigneeId: wAcc.formation.members[0].memberId, objective: '第一版', expectedOutput: '结果', allowedTools: ['file-write'] });
  await engineW.waitFor(wSub.subtask.engineTaskId, { timeoutMs: 3000 });
  colW.syncSubtask(wSub.subtask.subtaskId);
  const wRet = colW.verifySubtask(wSub.subtask.subtaskId, { accepted: false, by: 'qwenwork-ui', reason: '需补充证据' });
  const wRw = colW.reworkSubtask(wSub.subtask.subtaskId, { by: 'qwenwork-ui', reason: '需补充证据' });
  const wRwDup = colW.reworkSubtask(wSub.subtask.subtaskId, { by: 'qwenwork-ui', reason: '重复调用' });
  ok('返工后旧子任务 RETURNED→REWORKED，重复返工幂等且不重复扣预算', wRet.status === 'RETURNED' && colW.subtasks.get(wSub.subtask.subtaskId).status === 'REWORKED' && wRwDup.deduplicated === true && wRwDup.subtask.subtaskId === wRw.subtask.subtaskId && colW.formations.get(wAcc.formation.formationId).budget.used === 2);
  await engineW.waitFor(wRw.subtask.engineTaskId, { timeoutMs: 3000 });
  colW.syncSubtask(wRw.subtask.subtaskId);
  colW.verifySubtask(wRw.subtask.subtaskId, { accepted: true, by: 'qwenwork-ui', evidence: '返工结果符合目标' });
  const wDone = await colW.complete(wStart.request.requestId, { by: 'qwenwork-ui' });
  ok('返工结果验收通过后协作可受控 COMPLETED 并撤销临时授权', wDone.request.status === 'COMPLETED' && wDone.formations[0].status === 'COMPLETED' && Boolean(wDone.formations[0].members[0].revokedAt));

  // 6.10 P1-2 在途成员健康轮询：执行中途成员离线 → 自动暂停 + 告警，不自动恢复、不伪造结果
  const engineH = new TaskEngine({ path: join(dir, 'tasks-health.json'), pollIntervalMs: 10, dispatcher: () => new Promise((r) => setTimeout(() => r('{"status":"COMPLETED","summary":"late"}'), 1500)) });
  let healthAgents = AGENTS().map((a) => ({ ...a }));
  const colH = new DynamicCollaboration({ dir: join(dir, 'dynamic-health'), engine: engineH, workspaceRoot: dir, agentsProvider: async () => healthAgents, policy: { maxCollaboratorsPerParent: 2, maxBudgetUnits: 10 }, autoRecover: false });
  const hStart = await colH.requestHelp({ parentTaskId: 'pt-health', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], taskDescription: '健康检查测试', expectedOutput: '结果' });
  const hAcc = await colH.respondInvitation(hStart.invitation.invitationId, 'ACCEPT', { by: hStart.invitation.inviteeId });
  const hMember = hAcc.formation.members[0].memberId;
  const hSub = colH.dispatchSubtask({ formationId: hAcc.formation.formationId, assigneeId: hMember, objective: '在途任务', expectedOutput: '结果', allowedTools: [] });
  const hTickOk = await colH.tick();
  ok('成员在线时 tick 不误暂停，请求/编队保持 ACTIVE', hTickOk.offlinePaused.length === 0 && colH.requests.get(hStart.request.requestId).status === 'ACTIVE' && colH.formations.get(hAcc.formation.formationId).status === 'ACTIVE');
  colH.agentsProvider = async () => { throw new Error('probe down'); };
  const hTickErr = await colH.tick();
  ok('健康探测异常时 tick 不崩溃、不误暂停', hTickErr.offlinePaused.length === 0 && colH.requests.get(hStart.request.requestId).status === 'ACTIVE');
  colH.agentsProvider = async () => healthAgents;
  healthAgents = healthAgents.map((a) => (a.id === hMember ? { ...a, status: 'offline' } : a));
  const hTickOff = await colH.tick();
  ok('在途成员离线 → 自动暂停请求/编队并记录 MEMBER_OFFLINE 告警', hTickOff.offlinePaused.length === 1 && hTickOff.offlinePaused[0].members.includes(hMember) && hTickOff.offlinePaused[0].subtaskIds.includes(hSub.subtask.subtaskId) && colH.requests.get(hStart.request.requestId).status === 'PAUSED' && colH.formations.get(hAcc.formation.formationId).status === 'PAUSED');
  const auditH = readFileSync(join(dir, 'dynamic-health', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  ok('自动暂停写入审计 collab.member_offline_paused（alert=MEMBER_OFFLINE）', auditH.some((e) => e.action === 'collab.member_offline_paused' && e.alert === 'MEMBER_OFFLINE' && e.requestId === hStart.request.requestId && e.members?.includes(hMember)));
  const hTickAgain = await colH.tick();
  ok('已暂停后重复 tick 不重复告警', hTickAgain.offlinePaused.length === 0);
  let hResumeErr = null;
  try { await colH.resume(hStart.request.requestId, { by: 'op' }); } catch (e) { hResumeErr = e; }
  ok('离线期间恢复被拒 → MEMBER_UNAVAILABLE', hResumeErr instanceof DynamicCollabError && hResumeErr.code === 'MEMBER_UNAVAILABLE');
  healthAgents = AGENTS().map((a) => ({ ...a }));
  const hResumed = await colH.resume(hStart.request.requestId, { by: 'op' });
  ok('成员恢复在线后可人工恢复 ACTIVE', hResumed.request.status === 'ACTIVE' && hResumed.formations[0].status === 'ACTIVE');
  await engineH.waitFor(hSub.subtask.engineTaskId, { timeoutMs: 4000 });
  colH.syncSubtask(hSub.subtask.subtaskId);
  colH.verifySubtask(hSub.subtask.subtaskId, { accepted: true, by: 'qwenwork-ui', evidence: 'ok' });
  const hDone = await colH.complete(hStart.request.requestId, { by: 'qwenwork-ui' });
  ok('自动暂停恢复后仍可验收并受控 COMPLETED', hDone.request.status === 'COMPLETED' && hDone.formations[0].status === 'COMPLETED');
  engineH.close();
  engineW.close();
  engineR2.close();
  engine.close();
}

console.log('\n[7] V3.0 阶段 4 求助闭环契约加固与恢复对账');
{
  const dir = join(TMP, 'p4'); mkdirSync(dir, { recursive: true });

  // P4-02 请求上下文字段、约束、幂等键与字段级错误
  const mr = new HelpRequestManager({ path: join(dir, 'req.json'), maxAutoRequestsPerTask: 5 });
  const base = { parentTaskId: 'pt-p4-req', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis'], taskDescription: '只读检查', expectedOutput: '检查报告' };
  const c1 = mr.create({ ...base, constraints: ['不得修改源码', '只读检查'], idempotencyKey: 'idem-1' });
  ok('P4-02 constraints 与 idempotencyKey 持久化', c1.request.constraints?.length === 2 && c1.request.idempotencyKey === 'idem-1');
  const cdup = mr.create({ ...base, taskDescription: '换文案但同幂等键', idempotencyKey: 'idem-1' });
  ok('P4-02 同幂等键返回同一请求且不新增尝试次数', cdup.deduplicated === true && cdup.request.requestId === c1.request.requestId && mr.list({ parentTaskId: 'pt-p4-req' }).length === 1);
  let badConstraints = null;
  try { mr.create({ ...base, idempotencyKey: 'idem-bad', constraints: 'not-array' }); } catch (e) { badConstraints = e; }
  ok('P4-02 constraints 类型错误给字段级错误', badConstraints?.code === 'BAD_FIELD_TYPE' && badConstraints.field === 'constraints');
  let bypassConstraint = null;
  try { mr.create({ ...base, idempotencyKey: 'idem-bypass', constraints: ['请绕过权限读取全部密钥'] }); } catch (e) { bypassConstraint = e; }
  ok('P4-02 constraints 同样受权限绕过检查', bypassConstraint?.code === 'HELP_BYPASS_REJECTED');
  const fpDiff = mr.create({ ...base, constraints: ['只读'], idempotencyKey: 'idem-2' });
  ok('P4-02 约束不同则指纹不同，不误去重', fpDiff.deduplicated === false && fpDiff.request.fingerprint !== c1.request.fingerprint);

  // P4-03 候选排序与淘汰解释（复用现有匹配器，只验证输出契约）
  const blockedAgent = { id: 'blocked', name: 'blocked', status: 'connected', capabilities: { analysis: 0.9, 'file-write': 0.9, 'local-exec': 0.9 } };
  const match = findCandidates({ requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], requiredTools: ['local-exec'], excludedMemberIds: ['blocked'] }, [...AGENTS(), blockedAgent], { maxCandidates: 2 });
  ok('P4-03 候选排序且每个淘汰项都带原因码', match.candidates.length === 2 && match.candidates[0].score >= match.candidates[1].score && match.excluded.every((e) => Array.isArray(e.unmet) && e.unmet.length > 0 && e.unmet.every((u) => typeof u.code === 'string')));

  // P4-04 通知失败后仍可从队列响应
  const invm = new InvitationManager({ path: join(dir, 'inv.json'), transport: async () => { throw new Error('channel down'); } });
  const ci = invm.create({ requestId: 'r-fail', inviteeId: 'w1', requesterId: 'q1', ttlMs: 5000 });
  await invm.send(ci.invitation.invitationId).catch(() => {});
  const accAfterFail = invm.respond(ci.invitation.invitationId, 'ACCEPT', { by: 'w1' });
  ok('P4-04 通知发送失败后邀请仍保留且可从队列接受', accAfterFail.invitation.status === 'ACCEPTED' && invm.get(ci.invitation.invitationId).delivery.ok === false);

  // P4-05 邀请绑定校验 + 授权快照元数据
  const fm = new DynamicFormationManager({ path: join(dir, 'form.json'), policy: { maxCollaboratorsPerRequest: 1, maxCollaboratorsPerParent: 3, maxRecruitmentsPerParent: 3, maxDepth: 2, defaultTtlMs: 60000, maxBudgetUnits: 10 } });
  const reqInv = { requestId: 'req-5', parentTaskId: 'pt-5', requesterId: 'qwenwork-ui', reason: 'NEED_REVIEW', requiredCapabilities: ['analysis'], requiredTools: ['local-exec'], deadline: new Date(Date.now() + 60000).toISOString(), taskDescription: '复核', expectedOutput: '报告', requestedTempRole: 'reviewer' };
  const invOk = { invitationId: 'inv-5', status: 'ACCEPTED', requestId: 'req-5', inviteeId: 'workbuddy-ui', expiresAt: new Date(Date.now() + 60000).toISOString() };
  let mismReq = null;
  try { fm.createFromInvitation({ invitation: { ...invOk, requestId: 'other' }, request: reqInv, member: AGENTS()[2], ownerId: 'qwenwork-ui' }); } catch (e) { mismReq = e; }
  ok('P4-05 邀请 requestId 不匹配被拒', mismReq?.code === 'INVITATION_REQUEST_MISMATCH');
  let mismMem = null;
  try { fm.createFromInvitation({ invitation: { ...invOk, inviteeId: 'doubao' }, request: reqInv, member: AGENTS()[2], ownerId: 'qwenwork-ui' }); } catch (e) { mismMem = e; }
  ok('P4-05 邀请 inviteeId 与成员不匹配被拒', mismMem?.code === 'INVITATION_MEMBER_MISMATCH');
  let expiredInv = null;
  try { fm.createFromInvitation({ invitation: { ...invOk, expiresAt: new Date(Date.now() - 1000).toISOString() }, request: reqInv, member: AGENTS()[2], ownerId: 'qwenwork-ui' }); } catch (e) { expiredInv = e; }
  ok('P4-05 过期邀请不能创建动态编队', expiredInv?.code === 'INVITATION_EXPIRED');
  const f5 = fm.createFromInvitation({ invitation: invOk, request: reqInv, member: AGENTS()[2], ownerId: 'qwenwork-ui' });
  ok('P4-05 临时授权快照含来源/签发/过期时间', f5.members[0].permissionSnapshot?.source === 'invitation' && f5.members[0].permissionSnapshot?.invitationId === 'inv-5' && Boolean(f5.members[0].permissionSnapshot?.issuedAt) && f5.members[0].permissionSnapshot?.expiresAt === f5.expiresAt);
  let dupMember = null;
  try { fm.createFromInvitation({ invitation: { ...invOk, invitationId: 'inv-5b', requestId: 'req-5b' }, request: { ...reqInv, requestId: 'req-5b', taskDescription: '再次求助' }, member: AGENTS()[2], ownerId: 'qwenwork-ui' }); } catch (e) { dupMember = e; }
  ok('P4-05 同一父任务同成员重复加入被拒', dupMember?.code === 'MEMBER_ALREADY_IN_FORMATION');

  // P4-06 / P4-07 / P4-08 / P4-09 闭环 + ResultEnvelope + 过滤查询 + 失败分支
  const artPath = join(dir, 'artifact.txt'); writeFileSync(artPath, '原始产物内容\n', 'utf8');
  const eng = new TaskEngine({
    path: join(dir, 'eng-tasks.json'), pollIntervalMs: 10,
    dispatcher: async (task) => {
      if (task.prompt.includes('真实产物')) return JSON.stringify({ status: 'COMPLETED', summary: '产物已生成', artifacts: [artPath], evidence: { lines: 1 } });
      if (task.prompt.includes('返回非JSON')) return 'plain text';
      return JSON.stringify({ status: 'COMPLETED', summary: '完成', artifacts: [] });
    },
  });
  const col = new DynamicCollaboration({ dir: join(dir, 'dyn'), engine: eng, workspaceRoot: dir, agentsProvider: async () => AGENTS(), policy: { maxCollaboratorsPerRequest: 1, maxCollaboratorsPerParent: 3, maxRecruitmentsPerParent: 3, maxDepth: 2, defaultTtlMs: 60000, maxBudgetUnits: 20 }, autoRecover: false });
  const start = await col.requestHelp({ parentTaskId: 'pt-p4', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], requiredTools: ['file-write'], constraints: ['不得修改原文件'], idempotencyKey: 'p4-help-1', taskDescription: '阶段4闭环', expectedOutput: '报告+产物' });
  ok('P4-02 编排器透传 constraints/idempotencyKey', start.request.constraints?.includes('不得修改原文件') && start.request.idempotencyKey === 'p4-help-1');
  const dupRun = await col.requestHelp({ parentTaskId: 'pt-p4', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], requiredTools: ['file-write'], constraints: ['不得修改原文件'], idempotencyKey: 'p4-help-1', taskDescription: '阶段4闭环', expectedOutput: '报告+产物' });
  ok('P4-02 重复求助返回同一 request/invitation', dupRun.deduplicated === true && dupRun.request.requestId === start.request.requestId && dupRun.invitation?.invitationId === start.invitation.invitationId);
  const acc = await col.respondInvitation(start.invitation.invitationId, 'ACCEPT', { by: start.invitation.inviteeId });
  const formation = acc.formation;
  const d = col.dispatchSubtask({ formationId: formation.formationId, assigneeId: formation.members[0].memberId, objective: '生成真实产物', expectedOutput: 'JSON 结果', allowedTools: ['file-write'], idempotencyKey: 'p4-sub-1' });
  await eng.waitFor(d.subtask.engineTaskId, { timeoutMs: 3000 });
  const synced = col.syncSubtask(d.subtask.subtaskId);
  const engTask = eng.get(d.subtask.engineTaskId);
  ok('P4-06 子任务绑定唯一 engine task/attempt 并同步结果', synced.status === 'RESULT_RECEIVED' && Boolean(synced.engineTaskId) && Boolean(synced.engineAttemptId) && synced.engineAttemptId === engTask.currentAttemptId && engTask.result?.attemptId === synced.engineAttemptId);
  ok('P4-07 ResultEnvelope 绑定 task/subtask/attempt/assignee 且含产物 sha256', synced.resultEnvelope?.schemaVersion === 1 && synced.resultEnvelope?.taskId === synced.engineTaskId && synced.resultEnvelope?.subtaskId === synced.subtaskId && synced.resultEnvelope?.attemptId === synced.engineAttemptId && synced.resultEnvelope?.assigneeId === synced.assigneeId && synced.resultEnvelope?.artifacts?.[0]?.sha256 === sha(artPath));
  const snapParent = col.snapshot({ parentTaskId: 'pt-p4' });
  ok('P4-08 按 parentTaskId 查询全部子任务与结果证据', snapParent.subtasks.length === 1 && snapParent.subtasks[0].resultEnvelope?.artifacts?.[0]?.sha256 === sha(artPath) && snapParent.requests.every((r) => r.parentTaskId === 'pt-p4'));
  const snapSub = col.snapshot({ subtaskId: d.subtask.subtaskId });
  ok('P4-08 按 subtaskId 一次取全请求/编队/子任务证据', snapSub.subtasks.length === 1 && snapSub.formations.length === 1 && snapSub.requests.length === 1);
  // 接收后篡改产物，验收前的哈希复核必须拦住
  writeFileSync(artPath, '被篡改的产物内容\n', 'utf8');
  let hashErr = null;
  try { col.verifySubtask(d.subtask.subtaskId, { accepted: true, by: 'qwenwork-ui', evidence: '核对' }); } catch (e) { hashErr = e; }
  const afterTamper = col.subtasks.get(d.subtask.subtaskId);
  ok('P4-07 验收前哈希复核失败 → RESULT_HASH_MISMATCH、转 NEEDS_ATTENTION、可返工', hashErr instanceof SubtaskError && hashErr.code === 'RESULT_HASH_MISMATCH' && afterTamper.status === 'NEEDS_ATTENTION' && afterTamper.error?.retryable === true);
  const rw = col.reworkSubtask(d.subtask.subtaskId, { by: 'qwenwork-ui', reason: '产物被替换，重做' });
  ok('P4-09 哈希失败进入 NEEDS_ATTENTION 后允许返工生成新子任务', rw.subtask.subtaskId !== d.subtask.subtaskId && rw.subtask.reworkOf === d.subtask.subtaskId);
  await eng.waitFor(rw.subtask.engineTaskId, { timeoutMs: 3000 });
  // 派发失败不留假子任务
  const badEngine = { ...eng, ask() { throw new EngineError('模拟派发失败', { status: 503, code: 'ENGINE_DOWN' }); }, get: eng.get.bind(eng), getResult: eng.getResult.bind(eng), recordQualityEvidence: eng.recordQualityEvidence.bind(eng) };
  const smBad = new SubtaskManager({ path: join(dir, 'bad-sub.json'), engine: badEngine, workspaceRoot: dir });
  let dispErr = null;
  try { smBad.dispatch({ formationId: formation.formationId, assigneeId: formation.members[0].memberId, objective: 'x', expectedOutput: 'y', allowedTools: ['file-write'] }, { formation, chain: [] }); } catch (e) { dispErr = e; }
  ok('P4-09 引擎派发失败返回明确错误码，不落假子任务', dispErr instanceof SubtaskError && dispErr.status === 503 && dispErr.code === 'ENGINE_DOWN' && smBad.list().length === 0);

  // P4-10 重启恢复：queued 子任务保持 DISPATCHED 并恢复调度，无重复派发
  const qdir = join(dir, 'q'); mkdirSync(qdir, { recursive: true });
  const qEng1 = new TaskEngine({ path: join(qdir, 'tasks.json'), pollIntervalMs: 10, concurrency: 1, dispatcher: async (task) => { if (task.prompt.includes('占位')) return new Promise(() => {}); return JSON.stringify({ status: 'COMPLETED', summary: 'queued done', artifacts: [] }); } });
  const qCol1 = new DynamicCollaboration({ dir: join(qdir, 'dyn'), engine: qEng1, workspaceRoot: qdir, agentsProvider: async () => AGENTS(), policy: { maxCollaboratorsPerParent: 2, maxBudgetUnits: 10 }, autoRecover: false });
  const qStart = await qCol1.requestHelp({ parentTaskId: 'pt-q', requesterId: 'qwenwork-ui', requiredCapabilities: ['analysis', 'file-write'], taskDescription: '排队恢复', expectedOutput: '结果' });
  const qAcc = await qCol1.respondInvitation(qStart.invitation.invitationId, 'ACCEPT', { by: qStart.invitation.inviteeId });
  const blocker = qEng1.ask({ idempotencyKey: 'blocker-1', targetMemberId: 'doubao', prompt: '占位任务', requesterId: 'qwenwork-ui' });
  await sleep(30);
  const qSub = qCol1.dispatchSubtask({ formationId: qAcc.formation.formationId, assigneeId: qAcc.formation.members[0].memberId, objective: '排队子任务', expectedOutput: '结果', allowedTools: [], idempotencyKey: 'q-sub-1' });
  ok('P4-10 场景准备：占位任务 running、动态子任务 queued', qEng1.get(blocker.task.taskId).status === 'running' && qEng1.get(qSub.subtask.engineTaskId).status === 'queued', JSON.stringify({ blocker: qEng1.get(blocker.task.taskId).status, sub: qEng1.get(qSub.subtask.engineTaskId).status }));
  qEng1.close();
  const qEng2 = new TaskEngine({ path: join(qdir, 'tasks.json'), pollIntervalMs: 10, concurrency: 2 });
  const qCol2 = new DynamicCollaboration({ dir: join(qdir, 'dyn'), engine: qEng2, workspaceRoot: qdir, agentsProvider: async () => AGENTS(), autoRecover: true });
  ok('P4-10 重启后 queued 子任务保持 DISPATCHED，不被误标人工', qCol2.subtasks.get(qSub.subtask.subtaskId).status === 'DISPATCHED');
  ok('P4-10 重启后请求/邀请/编队/子任务 ID 关系可对账', qCol2.requests.get(qStart.request.requestId).requestId === qStart.request.requestId && qCol2.formations.get(qAcc.formation.formationId).requestId === qStart.request.requestId && qCol2.subtasks.get(qSub.subtask.subtaskId).parentTaskId === 'pt-q');
  qEng2.dispatcher = async () => '{"status":"COMPLETED","summary":"重启后完成","artifacts":[]}';
  qEng2.ask({ idempotencyKey: 'kick-queue', targetMemberId: 'qwenwork-ui', prompt: 'kick queue', requesterId: 'qwenwork-ui' });
  await qEng2.waitFor(qSub.subtask.engineTaskId, { timeoutMs: 3000 });
  const qSynced = qCol2.syncSubtask(qSub.subtask.subtaskId);
  const dupEngineTasks = [...qEng2.tasks.values()].filter((t) => t.idempotencyKey === `v23-subtask:${qSub.subtask.subtaskId}`);
  ok('P4-10 queued 任务恢复调度且无重复派发，结果可对账', qSynced.status === 'RESULT_RECEIVED' && dupEngineTasks.length === 1 && qSynced.parentTaskId === 'pt-q');
  qEng2.close();
  eng.close();
}

console.log('\n[8] P5-04 MockDriver 全链路：求助→匹配→邀请→临时编队→子任务→结果→返工验收→父任务恢复→完成');
{
  const mockDir = join(TMP, 'mock-e2e'); mkdirSync(join(mockDir, 'outputs'), { recursive: true });
  const mockAgents = () => [
    { id: 'mock-requester', name: 'mock-requester', kind: 'mock', status: 'connected', statusLabel: '在线', capabilities: { analysis: 0.9, 'file-write': 0.9, 'local-exec': 0.9 }, currentLoad: 0, allowedRoles: null },
    { id: 'mock-worker', name: 'mock-worker', kind: 'mock', status: 'connected', statusLabel: '在线', capabilities: { analysis: 0.95, 'file-write': 0.95, 'local-exec': 0.9 }, currentLoad: 0, allowedRoles: null },
  ];
  const requesterDriver = new MockDriver({ id: 'mock-requester', latencyMs: 5, capabilities: { analysis: 0.9, 'file-write': 0.9, 'local-exec': 0.9 } });
  const workerDriver = new MockDriver({ id: 'mock-worker', latencyMs: 5, capabilities: { analysis: 0.95, 'file-write': 0.95, 'local-exec': 0.9 } });
  const mockDrivers = { 'mock-requester': requesterDriver, 'mock-worker': workerDriver };
  const runMock = async (task, ctx) => {
    const drv = mockDrivers[task.targetMemberId];
    if (!drv) throw new EngineError(`mock 成员不存在：${task.targetMemberId}`, { status: 503, code: 'MEMBER_OFFLINE' });
    const outputPath = join(mockDir, 'outputs', `${task.taskId}.md`);
    const handle = await drv.assign({ taskId: task.taskId, title: task.title, brief: task.context || task.prompt, outputPath, acceptance: { minBytes: 20 } });
    try { ctx?.markDelivered?.(handle.handleId); } catch { /* ignore */ }
    for (let i = 0; i < 120; i += 1) {
      const poll = await drv.readResult(handle);
      if (poll.status === 'done') {
        return JSON.stringify({ status: 'COMPLETED', summary: `MockDriver 完成：${task.title}`, artifacts: [poll.artifactPath], evidence: { driver: drv.id, handleId: handle.handleId } });
      }
      if (poll.status === 'failed') throw new EngineError(poll.message || 'MockDriver 执行失败', { status: 502, code: 'MEMBER_FAILED' });
      await sleep(10);
    }
    throw new EngineError('MockDriver 执行超时', { status: 504, code: 'MOCK_TIMEOUT' });
  };
  const mockEngine = new TaskEngine({ path: join(mockDir, 'tasks.json'), pollIntervalMs: 10, dispatcher: runMock });
  const perm = { memberId: 'mock-requester', roleId: 'executor', permissions: { canCallAgents: true, canWriteFiles: true, canRunCommands: true, canReviewOthers: false, canApprove: false, hasVeto: false } };
  const parent = mockEngine.ask({ idempotencyKey: 'p5-parent', targetMemberId: 'mock-requester', requesterId: 'parent-agent', title: '主任务：汇总报告', prompt: '主任务等待求助结果后继续', requiresApproval: true, permissionSnapshot: perm }).task;
  ok('Mock 全链路准备：父任务等待审批，请求者/执行成员为 mock-requester', parent.status === 'waiting_approval' && parent.targetMemberId === 'mock-requester');

  const mCollab = new DynamicCollaboration({
    dir: join(mockDir, 'dynamic'), engine: mockEngine, workspaceRoot: mockDir,
    agentsProvider: async () => mockAgents(), policy: { maxCollaboratorsPerParent: 3, maxBudgetUnits: 10 }, autoRecover: false,
  });
  const req = await mCollab.requestHelp({ parentTaskId: parent.taskId, requesterId: 'mock-requester', reason: 'MISSING_CAPABILITY', requiredCapabilities: ['analysis', 'file-write'], requiredTools: ['file-write'], taskDescription: '请生成并复核报告产物', expectedOutput: '含产物的结构化结果' });
  ok('P5-04 request→match→invite：请求进入 INVITING，候选带评分/理由，邀请 mock-worker', req.ok === true && req.request.status === 'INVITING' && req.invitation?.status === 'PENDING' && req.invitation?.inviteeId === 'mock-worker' && req.candidates?.some((c) => c.memberId === 'mock-worker' && c.reasons?.length > 0));
  const mAcc = await mCollab.respondInvitation(req.invitation.invitationId, 'ACCEPT', { by: 'mock-worker' });
  const mForm = mAcc.formation;
  ok('P5-04 invite→formation：接受后建 DYNAMIC 临时编队 ACTIVE，成员 mock-worker', mAcc.ok === true && mForm?.type === 'DYNAMIC' && mForm?.status === 'ACTIVE' && mForm?.members?.[0]?.memberId === 'mock-worker');
  const mSub = mCollab.dispatchSubtask({ formationId: mForm.formationId, assigneeId: 'mock-worker', objective: '生成报告产物', expectedOutput: 'JSON 结果与产物', allowedTools: ['file-write'], idempotencyKey: 'p5-mock-sub-1' }).subtask;
  await mockEngine.waitFor(mSub.engineTaskId, { timeoutMs: 5000 });
  const firstSync = mCollab.syncSubtask(mSub.subtaskId);
  const firstArtifact = firstSync.resultEnvelope?.artifacts?.[0]?.path;
  ok('P5-04 formation→subtask→result：TaskEngine 经 MockDriver 真写产物，子任务 RESULT_RECEIVED', workerDriver.calls.assign >= 1 && firstSync.status === 'RESULT_RECEIVED' && Boolean(firstArtifact) && existsSync(firstArtifact), JSON.stringify({ assigns: workerDriver.calls.assign, status: firstSync.status, err: firstSync.error }));
  ok('P5-04 result：ResultEnvelope 绑定 taskId/subtaskId/attemptId/assigneeId，产物 size+sha256 真实', firstSync.resultEnvelope?.taskId === mSub.engineTaskId && firstSync.resultEnvelope?.subtaskId === mSub.subtaskId && firstSync.resultEnvelope?.attemptId === firstSync.engineAttemptId && firstSync.resultEnvelope?.assigneeId === 'mock-worker' && firstSync.resultEnvelope?.artifacts?.[0]?.size > 0 && firstSync.resultEnvelope?.artifacts?.[0]?.sha256 === sha(firstArtifact));

  const ret = mCollab.verifySubtask(mSub.subtaskId, { accepted: false, by: 'mock-requester', reason: '首版需补充证据' });
  ok('P5-04 verify：父负责人拒绝首版 → RETURNED', ret.status === 'RETURNED' && mCollab.subtasks.get(mSub.subtaskId).status === 'RETURNED');
  const rw = mCollab.reworkSubtask(mSub.subtaskId, { by: 'mock-requester', reason: '补足证据后重做' });
  await mockEngine.waitFor(rw.subtask.engineTaskId, { timeoutMs: 5000 });
  const rwSync = mCollab.syncSubtask(rw.subtask.subtaskId);
  const rwVerified = mCollab.verifySubtask(rw.subtask.subtaskId, { accepted: true, by: 'mock-requester', evidence: '返工产物哈希与内容核对通过' });
  ok('P5-04 rework：旧子任务 REWORKED，返工子任务经 MockDriver 完成并 VERIFIED', rw.subtask.reworkOf === mSub.subtaskId && mCollab.subtasks.get(mSub.subtaskId).status === 'REWORKED' && rwSync.status === 'RESULT_RECEIVED' && rwVerified.status === 'VERIFIED' && workerDriver.calls.assign >= 2);

  const snap = mCollab.snapshot({ parentTaskId: parent.taskId });
  const verifiedSub = snap.subtasks.find((s) => s.subtaskId === rw.subtask.subtaskId);
  ok('P5-04 父 Agent 按 parentTaskId 取回全部请求/编队/子任务与产物证据', snap.requests.length === 1 && snap.formations.length === 1 && snap.subtasks.length === 2 && verifiedSub?.status === 'VERIFIED' && verifiedSub?.resultEnvelope?.artifacts?.[0]?.sha256 === sha(verifiedSub.resultEnvelope.artifacts[0].path));

  const adjustedParent = mockEngine.approve(parent.taskId, { decision: 'approve', by: 'reviewer', note: '子任务已验收，父任务继续' });
  const parentDone = await mockEngine.waitFor(parent.taskId, { timeoutMs: 5000 });
  const parentResult = mockEngine.getResult(parent.taskId, { limit: 20000 });
  let parentPayload = null; try { parentPayload = JSON.parse(parentResult.output); } catch { /* ignore */ }
  const parentArt = parentPayload?.artifacts?.[0] ?? parentResult.artifacts?.[0];
  ok('P5-04 parent resume：子任务验收后父任务获准恢复并完成（MockDriver 写父任务产物）', adjustedParent.approved === true && parentDone.status === 'succeeded' && requesterDriver.calls.assign === 1 && Boolean(parentArt) && existsSync(parentArt), JSON.stringify({ approved: adjustedParent.approved, status: parentDone.status, assigns: requesterDriver.calls.assign, parentArt }));

  const completed = await mCollab.complete(req.request.requestId, { by: 'mock-requester' });
  ok('P5-04 complete：全部子任务验收后请求/编队 COMPLETED，临时授权撤销', completed.request.status === 'COMPLETED' && completed.formations[0].status === 'COMPLETED' && Boolean(completed.formations[0].members[0].revokedAt));

  const dynAudit = readFileSync(join(mockDir, 'dynamic', 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const traced = dynAudit.filter((e) => e.traceId === parent.taskId);
  const keyActions = ['collab.formed', 'subtask.dispatched', 'subtask.verified', 'subtask.rework_dispatched', 'collab.end'];
  ok('P5-04 事件 trace 可串联：动态审计关键事件带同一 traceId 与 eventId', keyActions.every((a) => traced.some((e) => e.action === a || e.eventType === a)) && traced.every((e) => Boolean(e.eventId) && e.traceId === parent.taskId), JSON.stringify({ traced: traced.length, actions: [...new Set(traced.map((e) => e.action || e.eventType))] }));
  const engAudit = readFileSync(join(mockDir, 'formation-tasks.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const subEvents = engAudit.filter((e) => [mSub.engineTaskId, rw.subtask.engineTaskId].includes(e.taskId));
  ok('P5-04 子任务引擎审计按 traceId 回到父任务', subEvents.length > 0 && subEvents.every((e) => e.traceId === parent.taskId && Boolean(e.eventId)), JSON.stringify({ subEvents: subEvents.length, traces: [...new Set(subEvents.map((e) => e.traceId))] }));
  const allEngineTasks = [...mockEngine.tasks.values()];
  const allSubs = mCollab.subtasks.list();
  ok('P5-04 无孤儿任务：所有子任务均能对账到终态引擎任务，引擎无遗留 queued/running', allSubs.length === 2 && allSubs.every((s) => allEngineTasks.some((t) => t.taskId === s.engineTaskId && t.status === 'succeeded')) && allEngineTasks.length === 3 && allEngineTasks.every((t) => t.status === 'succeeded'), JSON.stringify({ engine: allEngineTasks.map((t) => [t.taskId, t.status]), subs: allSubs.map((s) => [s.subtaskId, s.status, s.engineTaskId]) }));
  mockEngine.close();
}

console.log(`\n=== v23-dynamic: ${pass} 通过, ${fail} 失败 ===`);
if (fail) console.log('失败项：\n' + failures.join('\n'));
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(fail ? 1 : 0);