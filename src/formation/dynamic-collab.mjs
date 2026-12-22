/**
 * V2.3：Agent 自主求助与动态编队编排器（WP-01 ~ WP-06）
 * 唯一入口：请求求助 → 成员匹配 → 邀请 → 临时编队 → 子任务派发/回传/返工 → 生命周期与恢复
 * 严格隔离 V2.2 固定编队/职位/成员能力：只读写自己的动态协作目录。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { HelpRequestManager, HelpRequestError, HELP_STATUS, HELP_TERMINAL } from './help-request.mjs';
import { findCandidates } from './collaborator-matcher.mjs';
import { InvitationManager, InvitationError, evaluateInvitationPolicy, estimateRiskLevel, INVITATION_STATUS } from './invitation-manager.mjs';
import { DynamicFormationManager, DynamicFormationError, FORMATION_STATUS } from './dynamic-formation.mjs';
import { SubtaskManager, SubtaskError, SUBTASK_STATUS } from './dynamic-subtask.mjs';
import { makeEventEnvelope } from './event-envelope.mjs';

export class DynamicCollabError extends Error {
  constructor(message, { status = 400, code = 'dynamic-collab-error', field = null, details = null } = {}) {
    super(message);
    this.name = 'DynamicCollabError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.details = details;
  }
}

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const nowIso = () => new Date().toISOString();
const str = (v, max) => String(v ?? '').trim().slice(0, max);

export class DynamicCollaboration {
  constructor(opts = {}) {
    if (!opts.dir) throw new Error('DynamicCollaboration 需要 dir');
    if (!opts.engine) throw new Error('DynamicCollaboration 需要 engine');
    this.dir = opts.dir;
    this.engine = opts.engine;
    this.agentsProvider = opts.agentsProvider ?? (async () => []);
    this.workspaceRoot = opts.workspaceRoot ?? process.cwd();
    this.auditPath = join(this.dir, 'audit.jsonl');
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
    this.invitationPolicy = {
      autoAccept: opts.invitationPolicy?.autoAccept === true,
      autoAcceptRiskLevels: Array.isArray(opts.invitationPolicy?.autoAcceptRiskLevels) ? opts.invitationPolicy.autoAcceptRiskLevels : ['low'],
      forbiddenRiskLevels: Array.isArray(opts.invitationPolicy?.forbiddenRiskLevels) ? opts.invitationPolicy.forbiddenRiskLevels : [],
      ...(opts.invitationPolicy ?? {}),
    };
    this.policy = opts.policy ?? {};
    this.transport = opts.transport ?? null;
    this.revokeHook = opts.revokeHook ?? null;
    // P3-07：父任务快照解析器（可选，返回 formation.json 快照）；动态编队只保存不可变引用
    this.snapshotProvider = typeof opts.snapshotProvider === 'function' ? opts.snapshotProvider : null;

    this.requests = new HelpRequestManager({ path: join(this.dir, 'requests.json'), auditPath: join(this.dir, 'help-requests.jsonl'), maxAutoRequestsPerTask: opts.maxAutoRequestsPerTask ?? 2, defaultTimeoutMs: opts.defaultRequestTimeoutMs ?? 10 * 60 * 1000 });
    this.invitations = new InvitationManager({ path: join(this.dir, 'invitations.json'), auditPath: join(this.dir, 'invitations.jsonl'), defaultTtlMs: opts.invitationTtlMs ?? 60 * 1000, allowParallel: opts.allowParallelInvites === true, maxParallelPerRequest: opts.maxParallelInvites ?? 1, transport: this.transport });
    this.formations = new DynamicFormationManager({ path: join(this.dir, 'formations.json'), auditPath: join(this.dir, 'formations.jsonl'), policy: opts.policy ?? {} });
    this.subtasks = new SubtaskManager({ path: join(this.dir, 'subtasks.json'), auditPath: join(this.dir, 'subtasks.jsonl'), engine: this.engine, workspaceRoot: this.workspaceRoot, defaultTimeoutMs: opts.subtaskTimeoutMs ?? 5 * 60 * 1000, maxReworks: opts.maxReworks ?? 3 });
    if (typeof opts.autoRecover === 'boolean' ? opts.autoRecover : true) this.recover();
  }

  setTransport(fn) { this.transport = fn; this.invitations.setTransport(fn); }

  #traceForEvent(event = {}) {
    try {
      if (event.parentTaskId) return event.parentTaskId;
      if (event.taskId) return event.taskId;
      if (event.requestId) return this.requests.get(event.requestId)?.parentTaskId ?? null;
      if (event.subtaskId) return this.subtasks.get(event.subtaskId)?.parentTaskId ?? null;
      if (event.oldSubtaskId) return this.subtasks.get(event.oldSubtaskId)?.parentTaskId ?? null;
      if (event.newSubtaskId) return this.subtasks.get(event.newSubtaskId)?.parentTaskId ?? null;
      if (event.formationId) return this.formations.get(event.formationId)?.parentTaskId ?? null;
      if (event.invitationId) {
        const inv = this.invitations.get(event.invitationId);
        return inv?.traceId ?? null;
      }
    } catch { /* 关联记录不存在时退回事件自带字段 */ }
    return null;
  }

  #aggregateForEvent(event = {}) {
    if (event.subtaskId) return { aggregateType: 'dynamic_subtask', aggregateId: event.subtaskId };
    if (event.newSubtaskId) return { aggregateType: 'dynamic_subtask', aggregateId: event.newSubtaskId };
    if (event.formationId) return { aggregateType: 'dynamic_formation', aggregateId: event.formationId };
    if (event.requestId) return { aggregateType: 'help_request', aggregateId: event.requestId };
    if (event.invitationId) return { aggregateType: 'invitation', aggregateId: event.invitationId };
    return { aggregateType: 'dynamic_collab', aggregateId: null };
  }

  #audit(event) {
    try {
      const parentTaskId = this.#traceForEvent(event);
      const traceId = event.traceId ?? parentTaskId ?? null;
      const agg = this.#aggregateForEvent(event);
      const fields = {
        scope: 'dynamic-collab',
        ...event,
        parentTaskId: event.parentTaskId ?? parentTaskId,
        taskId: event.taskId ?? parentTaskId ?? null,
        traceId,
        actor: event.actor ?? event.by ?? 'system',
        aggregateType: event.aggregateType ?? agg.aggregateType,
        aggregateId: event.aggregateId ?? agg.aggregateId,
      };
      appendFileSync(this.auditPath, JSON.stringify(makeEventEnvelope(event.action ?? 'dynamic.event', fields)) + '\n', 'utf8');
    } catch { /* 审计失败不影响主流程，由调用方健康检查观测 */ }
  }

  /**
   * P2-09：父任务进入非成功终态（取消/失败/超时）时，级联结束挂在它下面的动态协作；
   * 取消邀请与未完结子任务（含其引擎任务），撤销临时权限，避免孤儿子任务。
   */
  async onParentTaskEnded(parentTaskId, status, { by = 'system' } = {}) {
    const st = String(status ?? '');
    if (!['cancelled', 'failed', 'timeout'].includes(st)) return { cancelled: [] };
    const matched = this.requests.list({ active: true }).filter((r) => String(r.parentTaskId) === String(parentTaskId));
    const cancelled = [];
    for (const r of matched) {
      try {
        const out = await this.cancel(r.requestId, { by, reason: `parent task ${st}`, inFlight: 'cancel' });
        cancelled.push(r.requestId);
        this.#audit({ action: 'collab.parent_ended_cancel', requestId: r.requestId, parentTaskId: r.parentTaskId, parentStatus: st, by });
        if (out?.pending) {
          this.#audit({ action: 'collab.parent_ended_pending_cancel', requestId: r.requestId, parentTaskId: r.parentTaskId, parentStatus: st, by });
        }
      } catch (e) {
        this.#audit({ action: 'collab.parent_ended_cancel_failed', requestId: r.requestId, parentTaskId: r.parentTaskId, parentStatus: st, by, error: e?.message ?? String(e) });
      }
    }
    return { cancelled };
  }

  /** 服务重启恢复：不假装继续在途子任务；挂起项标 NEEDS_ATTENTION，请求/邀请/编队保留 */
  recover() {
    const marked = this.subtasks.markInterruptedNeedsAttention({ by: 'system' });
    // 已请求取消且无在途子任务的请求完成收尾
    const finalized = [];
    for (const r of this.requests.list({ active: true })) {
      if (r.pendingCancel && this.subtasks.inFlightCount(this.formations.list({ requestId: r.requestId }).map((f) => f.formationId)) === 0) {
        try { finalized.push(this.cancel(r.requestId, { by: r.pendingCancel.by || 'system', reason: r.pendingCancel.reason || 'pending cancel finalized after restart', inFlight: 'cancel' })); } catch { /* ignore */ }
      }
    }
    if (marked.length || finalized.length) this.#audit({ action: 'collab.recover', needsAttention: marked.map((s) => s.subtaskId), finalized: finalized.map((r) => r.requestId) });
    return { needsAttention: marked, finalized };
  }

  #tryTask(taskId) {
    if (!taskId) return null;
    try { return this.engine.get(String(taskId)); } catch { return null; }
  }

  /** 解析父任务所属会话的 formation snapshot，生成可写入动态编队的不可变引用 */
  #parentSnapshotRef(parent) {
    if (!parent || !this.snapshotProvider) return null;
    try {
      const snap = this.snapshotProvider(parent);
      if (!snap || !snap.snapshotId) return null;
      return {
        sessionId: parent.sessionId ?? null,
        snapshotId: snap.snapshotId,
        revision: snap.revision ?? null,
        schemaVersion: snap.schemaVersion ?? 1,
        formationId: snap.formationId ?? null,
        formationName: snap.formationName ?? null,
        formationVersion: snap.formationVersion ?? null,
        createdAt: snap.createdAt ?? null,
      };
    } catch { return null; }
  }

  #chainFor(request) {
    const chain = new Set();
    const visited = new Set();
    let curId = request?.parentTaskId ? String(request.parentTaskId) : null;
    while (curId && !visited.has(curId) && visited.size < 16) {
      visited.add(curId);
      const parent = this.#tryTask(curId);
      if (!parent) break;
      for (const c of parent.chain ?? []) chain.add(String(c));
      if (parent.requesterId) chain.add(String(parent.requesterId));
      if (parent.targetMemberId) chain.add(String(parent.targetMemberId));
      curId = parent.parentTaskId ? String(parent.parentTaskId) : null;
    }
    for (const c of request?.chain ?? []) chain.add(String(c));
    if (request?.requesterId) chain.add(String(request.requesterId));
    return [...chain];
  }

  #assertRequestPermission(input, opts = {}) {
    const parent = this.#tryTask(input.parentTaskId);
    if (!parent) return { parent: null };
    const snap = parent.permissionSnapshot;
    if (snap?.permissions?.canCallAgents === false && opts.by !== 'operator') {
      throw new DynamicCollabError('父任务权限快照不允许调用其他成员（canCallAgents=false）', { status: 403, code: 'HELP_PERMISSION_DENIED', field: 'parentTaskId' });
    }
    if (parent.targetMemberId && input.requesterId && String(parent.targetMemberId) !== String(input.requesterId) && opts.by !== 'operator') {
      throw new DynamicCollabError('求助请求者必须是父任务的执行成员', { status: 403, code: 'REQUESTER_MISMATCH', field: 'requesterId' });
    }
    return { parent };
  }

  async #inviteNext(request, opts = {}) {
    const attempted = new Set(this.invitations.list({ requestId: request.requestId }).map((i) => i.inviteeId));
    const next = this.invitations.pickNextCandidate(request.candidates ?? [], [...attempted]);
    if (!next) return null;
    // 邀请有效期同时受请求截止时间与邀请 TTL 约束（取更早者）
    const baseNow = Number(opts.now) || Date.now();
    const reqExp = Date.parse(request.expiresAt ?? '');
    const ttlExp = baseNow + this.invitations.defaultTtlMs;
    const expiresAtMs = Math.max(baseNow + 100, Number.isFinite(reqExp) ? Math.min(reqExp, ttlExp) : ttlExp);
    const inv = this.invitations.create({
      requestId: request.requestId,
      inviteeId: next.memberId,
      requesterId: request.requesterId,
      traceId: request.parentTaskId ?? request.requestId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      policy: { riskLevel: request.riskLevel ?? estimateRiskLevel(request), ...this.invitationPolicy },
      riskLevel: request.riskLevel ?? estimateRiskLevel(request),
      idempotencyKey: `inv:${request.requestId}:${next.memberId}`,
    }, { now: opts.now });
    if (inv.deduplicated) return inv.invitation;
    try {
      const sent = await this.invitations.send(inv.invitation.invitationId, {
        taskDescription: request.taskDescription, expectedOutput: request.expectedOutput,
        requiredCapabilities: request.requiredCapabilities, requiredTools: request.requiredTools,
      });
      this.#audit({ action: 'invitation.sent', requestId: request.requestId, invitationId: inv.invitation.invitationId, inviteeId: next.memberId, channel: sent.delivery?.channel });
      return sent.invitation;
    } catch (e) {
      this.#audit({ action: 'invitation.send_failed', requestId: request.requestId, invitationId: inv.invitation.invitationId, inviteeId: next.memberId, error: e?.message ?? String(e) });
      throw e;
    }
  }

  /** 入口：发起自主求助（REQ：结构化 HelpRequest → 匹配 → 邀请/自动接受 → 临时编队） */
  async requestHelp(input = {}, opts = {}) {
    const now = Number(opts.now) || Date.now();
    const { parent } = this.#assertRequestPermission(input, opts);
    const created = this.requests.create(input, { now, by: opts.by ?? input.requesterId ?? 'system' });
    if (created.deduplicated) {
      const existing = created.request;
      return { ok: true, deduplicated: true, code: 'OK', request: existing, invitation: this.invitations.list({ requestId: existing.requestId })[0] ?? null, formation: this.formations.list({ requestId: existing.requestId })[0] ?? null };
    }
    const rid = created.request.requestId;
    this.requests.transition(rid, HELP_STATUS.MATCHING, { by: 'system', note: 'matching candidates' });
    const agents = await this.agentsProvider();
    const chain = this.#chainFor(created.request);
    const match = findCandidates(this.requests.get(rid), agents, { excludeMemberIds: chain, maxCandidates: input.maxCandidates });
    const matched = this.requests.attachMatch(rid, { candidates: match.candidates, excluded: match.excluded });
    if (!match.ok) {
      this.requests.transition(rid, HELP_STATUS.FAILED, { by: 'system', note: 'no candidate', failureReason: 'NO_CANDIDATE' });
      this.#audit({ action: 'help.no_candidate', requestId: rid, parentTaskId: matched.parentTaskId });
      return { ok: false, code: 'NO_CANDIDATE', request: this.requests.get(rid), candidates: [], excluded: match.excluded };
    }
    const riskLevel = estimateRiskLevel(matched);
    const decision = evaluateInvitationPolicy({ riskLevel, policy: this.invitationPolicy });
    if (decision.action === 'forbid') {
      this.requests.transition(rid, HELP_STATUS.FAILED, { by: 'policy', note: 'policy forbid', failureReason: 'POLICY_FORBIDDEN' });
      throw new DynamicCollabError(`协作策略禁止该请求（风险等级 ${riskLevel}）`, { status: 403, code: 'POLICY_FORBIDDEN', field: 'request', details: { requestId: rid, riskLevel } });
    }
    this.requests.transition(rid, HELP_STATUS.INVITING, { by: 'system', note: `invite-first; risk=${riskLevel}` });
    const reqWithCandidates = this.requests.patch(rid, { riskLevel });
    const invitation = await this.#inviteNext(reqWithCandidates, { now });
    if (!invitation) {
      this.requests.transition(rid, HELP_STATUS.FAILED, { by: 'system', note: 'invite not created', failureReason: 'NO_CANDIDATE' });
      return { ok: false, code: 'NO_CANDIDATE', request: this.requests.get(rid), candidates: match.candidates, excluded: match.excluded };
    }
    if (decision.action === 'auto_accept') {
      const responded = this.invitations.respond(invitation.invitationId, 'ACCEPT', { by: 'policy:auto_accept', reason: decision.reason, now });
      const formation = await this.#formAfterAccept(responded.invitation, { by: 'policy:auto_accept' });
      return { ok: true, code: 'OK', autoAccepted: true, request: this.requests.get(rid), invitation: this.invitations.get(invitation.invitationId), formation, candidates: match.candidates, excluded: match.excluded };
    }
    return { ok: true, code: 'INVITING', autoAccepted: false, request: this.requests.get(rid), invitation: this.invitations.get(invitation.invitationId), candidates: match.candidates, excluded: match.excluded };
  }

  async #formAfterAccept(invitation, opts = {}) {
    const request = this.requests.get(invitation.requestId);
    if (request.status !== HELP_STATUS.INVITING) {
      if (request.status === HELP_STATUS.ACTIVE) return this.formations.list({ requestId: request.requestId })[0] ?? null;
      throw new DynamicCollabError(`请求状态 ${request.status} 不能创建编队`, { status: 409, code: 'BAD_TRANSITION', field: 'requestId' });
    }
    this.requests.transition(request.requestId, HELP_STATUS.FORMING, { by: opts.by ?? 'system', note: `invitation ${invitation.invitationId} accepted` });
    const agents = await this.agentsProvider();
    const member = (agents ?? []).find((a) => a.id === invitation.inviteeId);
    if (!member) {
      this.requests.transition(request.requestId, HELP_STATUS.FAILED, { by: 'system', note: 'accepted member missing from registry', failureReason: 'MEMBER_UNAVAILABLE' });
      throw new DynamicCollabError('接受邀请的成员已不在注册表中', { status: 409, code: 'MEMBER_UNAVAILABLE', field: 'inviteeId' });
    }
    const parent = this.#tryTask(request.parentTaskId);
    const depth = parent ? (Number(parent.helpDepth) || 0) + 1 : 1;
    const parentSnapshotRef = this.#parentSnapshotRef(parent);
    const formation = this.formations.createFromInvitation({ invitation, request, member, ownerId: request.requesterId, depth, tempRole: request.requestedTempRole, now: Date.now(), parentSnapshotRef });
    this.requests.patch(request.requestId, { formationId: formation.formationId });
    this.requests.transition(request.requestId, HELP_STATUS.ACTIVE, { by: opts.by ?? 'system', note: `dynamic formation ${formation.formationId} active` });
    this.#audit({ action: 'collab.formed', requestId: request.requestId, invitationId: invitation.invitationId, formationId: formation.formationId, memberId: member.id, depth, parentSnapshotId: formation.parentSnapshotRef?.snapshotId ?? null });
    return formation;
  }

  /** 邀请响应：ACCEPT → 建临时编队；REJECT/EXPIRED → 切下一候选人，无候选则结束 */
  async respondInvitation(invitationId, response, opts = {}) {
    const now = Number(opts.now) || Date.now();
    const inv0 = this.invitations.get(invitationId);
    const request = this.requests.get(inv0.requestId);
    if (HELP_TERMINAL.has(request.status)) {
      if (inv0.status === INVITATION_STATUS.PENDING) { try { this.invitations.cancel(invitationId, { by: opts.by ?? 'system', reason: 'request terminal' }); } catch { /* ignore */ } }
      throw new DynamicCollabError(`求助请求已是终态 ${request.status}，不能响应邀请`, { status: 409, code: 'REQUEST_TERMINAL', field: 'requestId' });
    }
    const { invitation, deduplicated } = this.invitations.respond(invitationId, response, { by: opts.by, reason: opts.reason, now });
    if (deduplicated) {
      const existingFormation = this.formations.list({ requestId: request.requestId })[0] ?? null;
      return { ok: true, deduplicated: true, request: this.requests.get(request.requestId), invitation, formation: existingFormation };
    }
    if (invitation.status === INVITATION_STATUS.ACCEPTED) {
      if (request.status === HELP_STATUS.INVITING) {
        const formation = await this.#formAfterAccept(invitation, { by: opts.by ?? invitation.respondedBy });
        return { ok: true, request: this.requests.get(request.requestId), invitation: this.invitations.get(invitationId), formation };
      }
      if (request.status === HELP_STATUS.ACTIVE) return { ok: true, request, invitation, formation: this.formations.list({ requestId: request.requestId })[0] ?? null };
      throw new DynamicCollabError(`请求状态 ${request.status} 不能接受邀请`, { status: 409, code: 'BAD_TRANSITION', field: 'requestId' });
    }
    // REJECTED：尝试下一候选人
    const next = await this.#inviteNext(request, { now });
    if (next) {
      return { ok: true, code: 'NEXT_CANDIDATE', request: this.requests.get(request.requestId), invitation: next, previousInvitation: invitation };
    }
    this.requests.transition(request.requestId, HELP_STATUS.FAILED, { by: 'system', note: 'all candidates rejected or unavailable', failureReason: 'ALL_CANDIDATES_REJECTED' });
    return { ok: false, code: 'NO_CANDIDATE', request: this.requests.get(request.requestId), invitation, previousInvitation: invitation };
  }

  /** 动态子任务派发（ACTIVE 编队 + 服务端权限/循环/预算/期限检查） */
  dispatchSubtask(input = {}, opts = {}) {
    const formationId = str(input.formationId, 120);
    const formation = this.formations.get(formationId);
    const request = this.requests.get(formation.requestId);
    if (request.status !== HELP_STATUS.ACTIVE || formation.status !== FORMATION_STATUS.ACTIVE) {
      throw new DynamicCollabError(`协作不在 ACTIVE 状态（request=${request.status}, formation=${formation.status}）`, { status: 409, code: 'COLLAB_NOT_ACTIVE', field: 'formationId' });
    }
    const chain = this.#chainFor(request);
    const assigneeId = str(input.assigneeId, 120);
    const units = Number(input.budgetUnits) > 0 ? Number(input.budgetUnits) : this.subtasks.maxBudgetUnitsPerSubtask;
    // 先做成员/权限校验再扣预算：避免被拒请求消耗预算
    const member = formation.members.find((m) => m.memberId === assigneeId);
    if (!member) throw new DynamicCollabError(`成员 ${assigneeId || '(空)'} 不在动态编队中`, { status: 403, code: 'SUBTASK_ASSIGNEE_NOT_IN_FORMATION', field: 'assigneeId' });
    if (member.revokedAt) throw new DynamicCollabError('临时授权已撤销', { status: 403, code: 'TEMP_PERMISSION_REVOKED', field: 'assigneeId' });
    if (chain.includes(assigneeId)) throw new DynamicCollabError(`循环求助拦截：${assigneeId} 已在请求链（${chain.join(' → ')}）中`, { status: 409, code: 'HELP_CYCLE', field: 'assigneeId' });
    // 幂等：已存在同幂等键直接返回，不扣预算
    const explicitKey = str(input.idempotencyKey, 200);
    const normInput = { ...input };
    if (explicitKey) {
      const dup = [...this.subtasks.subtasks.values()].find((s) => s.idempotencyKey === explicitKey);
      if (dup) return this.subtasks.dispatch(normInput, { formation, chain, now: opts.now });
    }
    this.formations.consumeBudget(formationId, units);
    let res;
    try {
      res = this.subtasks.dispatch(normInput, { formation: this.formations.get(formationId), chain, now: opts.now });
    } catch (e) {
      try { this.formations.releaseBudget(formationId, units); } catch { /* ignore */ }
      throw e;
    }
    this.#audit({ action: 'subtask.dispatched', requestId: request.requestId, formationId, subtaskId: res.subtask.subtaskId, assigneeId, engineTaskId: res.subtask.engineTaskId, deduplicated: res.deduplicated });
    return res;
  }

  syncSubtask(subtaskId) { return this.subtasks.syncFromEngine(subtaskId); }

  verifySubtask(subtaskId, opts = {}) {
    const s = this.subtasks.get(subtaskId);
    const res = this.subtasks.verifyResult(subtaskId, opts);
    this.#audit({ action: 'subtask.verified', subtaskId, formationId: s.formationId, accepted: Boolean(opts.accepted), by: opts.by });
    return res;
  }

  reworkSubtask(subtaskId, opts = {}) {
    const old = this.subtasks.get(subtaskId);
    const formation = this.formations.get(old.formationId);
    const request = this.requests.get(formation.requestId);
    if (request.status !== HELP_STATUS.ACTIVE || formation.status !== FORMATION_STATUS.ACTIVE) {
      throw new DynamicCollabError('协作不在 ACTIVE 状态，不能返工派发', { status: 409, code: 'COLLAB_NOT_ACTIVE', field: 'formationId' });
    }
    const reworkUnits = this.subtasks.maxBudgetUnitsPerSubtask;
    this.formations.consumeBudget(formation.formationId, reworkUnits);
    let res;
    try {
      res = this.subtasks.rework(subtaskId, { ...opts, formation: this.formations.get(formation.formationId), chain: this.#chainFor(request) });
    } catch (e) {
      try { this.formations.releaseBudget(formation.formationId, reworkUnits); } catch { /* ignore */ }
      throw e;
    }
    if (res?.deduplicated) {
      // 重复返工命中幂等：不重复扣预算、不重复记派发审计
      try { this.formations.releaseBudget(formation.formationId, reworkUnits); } catch { /* ignore */ }
      return res;
    }
    this.#audit({ action: 'subtask.rework_dispatched', oldSubtaskId: subtaskId, newSubtaskId: res.subtask.subtaskId, formationId: formation.formationId });
    return res;
  }

  pause(requestId, { by = 'operator', note = null } = {}) {
    const r = this.requests.get(requestId);
    const updated = this.requests.transition(requestId, HELP_STATUS.PAUSED, { by, note: note ?? 'paused' });
    for (const f of this.formations.list({ requestId, active: true })) {
      if (f.status === FORMATION_STATUS.ACTIVE) this.formations.pause(f.formationId, { by, note: note ?? 'paused' });
    }
    return { request: updated, formations: this.formations.list({ requestId }) };
  }

  async resume(requestId, { by = 'operator' } = {}) {
    const r = this.requests.get(requestId);
    if (r.status !== HELP_STATUS.PAUSED) throw new DynamicCollabError(`只有 PAUSED 请求可恢复（当前 ${r.status}）`, { status: 409, code: 'BAD_TRANSITION', field: 'requestId' });
    const formations = this.formations.list({ requestId });
    const now = Date.now();
    for (const f of formations) {
      if (f.status !== FORMATION_STATUS.PAUSED) continue;
      if (Date.parse(f.expiresAt) <= now) throw new DynamicCollabError('动态编队已过期，不能恢复（可取消/重新求助）', { status: 409, code: 'COLLAB_EXPIRED', field: 'formationId' });
      for (const m of f.members) if (m.revokedAt) throw new DynamicCollabError('临时授权已撤销，不能恢复', { status: 409, code: 'TEMP_PERMISSION_REVOKED', field: 'formationId' });
    }
    // 恢复前检查成员连接与权限有效期
    const agents = await this.agentsProvider();
    const usable = new Set((agents ?? []).filter((a) => ['connected', 'busy', 'available'].includes(String(a.status))).map((a) => a.id));
    for (const f of formations) {
      if (f.status !== FORMATION_STATUS.PAUSED) continue;
      for (const m of f.members) {
        if (!usable.has(m.memberId)) throw new DynamicCollabError(`成员 ${m.memberId} 当前不可用，不能恢复协作`, { status: 409, code: 'MEMBER_UNAVAILABLE', field: 'memberId' });
      }
    }
    for (const f of formations) if (f.status === FORMATION_STATUS.PAUSED) this.formations.resume(f.formationId, { by, note: 'resumed' });
    const updated = this.requests.transition(requestId, HELP_STATUS.ACTIVE, { by, note: 'resumed' });
    return { request: updated, formations: this.formations.list({ requestId }) };
  }

  async #finalizeEnd(requestId, targetStatus, { by = 'operator', reason = null, inFlight = 'cancel', skipSubtaskCancel = false } = {}) {
    const request = this.requests.get(requestId);
    if (HELP_TERMINAL.has(request.status)) {
      if (request.status === targetStatus) return { request, formations: this.formations.list({ requestId }) };
      throw new DynamicCollabError(`请求已是终态 ${request.status}`, { status: 409, code: 'ALREADY_TERMINAL', field: 'requestId' });
    }
    // 取消未响应的邀请
    for (const inv of this.invitations.list({ requestId, active: true })) {
      try { this.invitations.cancel(inv.invitationId, { by, reason: reason ?? `request ${targetStatus}` }); } catch { /* ignore */ }
    }
    const formations = this.formations.list({ requestId });
    for (const f of formations) {
      if (!skipSubtaskCancel && inFlight === 'cancel') this.subtasks.cancelForFormation(f.formationId, { by, reason: reason ?? `request ${targetStatus}`, inFlight: 'cancel' });
    }
    // 撤销临时授权（失败不得宣称完全结束）
    for (const f of formations) {
      if ([FORMATION_STATUS.COMPLETED, FORMATION_STATUS.FAILED, FORMATION_STATUS.CANCELLED, FORMATION_STATUS.EXPIRED].includes(f.status)) continue;
      const revoke = await this.formations.revokePermissions(f.formationId, { by, reason: reason ?? targetStatus, revokeHook: this.revokeHook });
      if (!revoke.ok) {
        this.requests.patch(requestId, { failureReason: 'REVOCATION_FAILED' });
        this.#audit({ action: 'collab.revoke_failed', requestId, formationId: f.formationId, alert: 'HIGH_PRIORITY_REVOCATION_FAILED', results: revoke.results });
        throw new DynamicCollabError('临时授权撤销失败，已记录高优先级告警，不能宣称协作已完全结束', { status: 500, code: 'REVOCATION_FAILED', field: 'formationId', details: revoke.results });
      }
      const fTarget = targetStatus === HELP_STATUS.COMPLETED ? FORMATION_STATUS.COMPLETED
        : targetStatus === HELP_STATUS.CANCELLED ? FORMATION_STATUS.CANCELLED
        : targetStatus === HELP_STATUS.EXPIRED ? FORMATION_STATUS.EXPIRED : FORMATION_STATUS.FAILED;
      this.formations.transition(f.formationId, fTarget, { by, note: reason ?? targetStatus, closeReason: reason ?? targetStatus });
    }
    const updated = this.requests.transition(requestId, targetStatus, { by, note: reason ?? targetStatus, failureReason: targetStatus === HELP_STATUS.COMPLETED ? null : (reason ?? targetStatus) });
    this.requests.patch(requestId, { formationIds: formations.map((f) => f.formationId), pendingCancel: null });
    this.#audit({ action: 'collab.end', requestId, status: targetStatus, by, reason: reason ?? null });
    return { request: this.requests.get(requestId), formations: this.formations.list({ requestId }) };
  }

  async complete(requestId, { by = 'operator', reason = null } = {}) {
    const request = this.requests.get(requestId);
    if (![HELP_STATUS.ACTIVE, HELP_STATUS.PAUSED].includes(request.status)) {
      throw new DynamicCollabError(`只有 ACTIVE/PAUSED 请求可完成（当前 ${request.status}）`, { status: 409, code: 'BAD_TRANSITION', field: 'requestId' });
    }
    const fids = this.formations.list({ requestId }).map((f) => f.formationId);
    const active = this.subtasks.list({ active: true }).filter((s) => fids.includes(s.formationId));
    if (active.length) {
      throw new DynamicCollabError(`仍有 ${active.length} 个子任务未完结（需先验证/返工/人工接管）`, { status: 409, code: 'SUBTASKS_ACTIVE', field: 'requestId', details: active.map((s) => ({ subtaskId: s.subtaskId, status: s.status })) });
    }
    return this.#finalizeEnd(requestId, HELP_STATUS.COMPLETED, { by, reason, skipSubtaskCancel: true });
  }

  async cancel(requestId, { by = 'operator', reason = null, inFlight = 'cancel' } = {}) {
    const request = this.requests.get(requestId);
    if (request.status === HELP_STATUS.CANCELLED) return { request, formations: this.formations.list({ requestId }), deduplicated: true };
    if (HELP_TERMINAL.has(request.status)) throw new DynamicCollabError(`请求已是终态 ${request.status}，不能取消`, { status: 409, code: 'ALREADY_TERMINAL', field: 'requestId' });
    if (inFlight === 'wait') {
      const fids = this.formations.list({ requestId }).map((f) => f.formationId);
      if (this.subtasks.inFlightCount(fids) > 0) {
        for (const inv of this.invitations.list({ requestId, active: true })) { try { this.invitations.cancel(inv.invitationId, { by, reason: reason ?? 'cancel requested' }); } catch { /* ignore */ } }
        const patched = this.requests.patch(requestId, { pendingCancel: { by: str(by, 120), reason: reason ? str(reason, 300) : null, at: nowIso() } });
        this.#audit({ action: 'collab.cancel_pending', requestId, by, inFlight: 'wait' });
        return { request: patched, formations: this.formations.list({ requestId }), pending: true };
      }
    }
    return { ...(await this.#finalizeEnd(requestId, HELP_STATUS.CANCELLED, { by, reason, inFlight })), deduplicated: false };
  }

  async fail(requestId, { by = 'system', reason = 'collaboration failed', inFlight = 'cancel' } = {}) {
    return this.#finalizeEnd(requestId, HELP_STATUS.FAILED, { by, reason, inFlight });
  }

  /** 周期推进：邀请过期→切候选/结束；请求过期；编队过期；子任务同步/超时；在途成员离线自动暂停；wait 取消收尾 */
  async tick({ now = Date.now() } = {}) {
    const summary = { expiredInvitations: [], nextInvitations: [], expiredRequests: [], expiredFormations: [], subtaskSync: [], timedOutSubtasks: [], offlinePaused: [], pendingCancelFinalized: [] };
    // 1) 邀请过期：对仍在 INVITING 的请求切下一候选或失败
    for (const inv of this.invitations.tickExpired(now)) {
      summary.expiredInvitations.push(inv.invitationId);
      let request;
      try { request = this.requests.get(inv.requestId); } catch { continue; }
      if (request.status !== HELP_STATUS.INVITING) continue;
      const pending = this.invitations.list({ requestId: request.requestId, active: true });
      if (pending.length) continue;
      const next = await this.#inviteNext(request, { now });
      if (next) summary.nextInvitations.push(next.invitationId);
      else {
        try { this.requests.transition(request.requestId, HELP_STATUS.FAILED, { by: 'system', note: 'invitation timeout, no more candidates', failureReason: 'NO_CANDIDATE' }); } catch { /* ignore */ }
      }
    }
    // 2) 请求超时（尚未结束的请求 → EXPIRED 收尾）
    for (const r of this.requests.tickExpired(now)) {
      summary.expiredRequests.push(r.requestId);
      try {
        for (const inv of this.invitations.list({ requestId: r.requestId, active: true })) { try { this.invitations.cancel(inv.invitationId, { by: 'system', reason: 'request expired' }); } catch { /* ignore */ } }
        const formations = this.formations.list({ requestId: r.requestId });
        for (const f of formations) {
          if ([FORMATION_STATUS.ACTIVE, FORMATION_STATUS.PAUSED].includes(f.status)) {
            const revoke = await this.formations.revokePermissions(f.formationId, { by: 'system', reason: 'request expired', revokeHook: this.revokeHook });
            if (!revoke.ok) { this.#audit({ action: 'collab.revoke_failed', requestId: r.requestId, formationId: f.formationId, alert: 'HIGH_PRIORITY_REVOCATION_FAILED' }); continue; }
            this.formations.transition(f.formationId, FORMATION_STATUS.EXPIRED, { by: 'system', note: 'request expired', closeReason: 'EXPIRED' });
          }
        }
      } catch { /* ignore */ }
    }
    // 3) 编队自身过期
    for (const f of this.formations.tickExpired(now)) {
      summary.expiredFormations.push(f.formationId);
      const r = this.requests.list({ active: true }).find((x) => x.requestId === f.requestId);
      if (r) {
        try { await this.#finalizeEnd(r.requestId, HELP_STATUS.EXPIRED, { by: 'system', reason: 'formation expired' }); } catch { /* ignore */ }
      }
    }
    // 4) 子任务同步与超时
    try {
      const st = this.subtasks.tick({ now });
      summary.subtaskSync = st.synced;
      summary.timedOutSubtasks = st.timedOut.map((s) => s.subtaskId);
    } catch { /* ignore */ }
    // 4.5) 在途成员健康轮询：执行中途成员掉线 → 自动暂停协作并告警（不伪造结果、不自动恢复）
    try {
      const candidates = [];
      for (const r of this.requests.list({ active: true })) {
        if (r.status !== HELP_STATUS.ACTIVE) continue;
        for (const f of this.formations.list({ requestId: r.requestId })) {
          if (f.status !== FORMATION_STATUS.ACTIVE) continue;
          const inFlight = this.subtasks.list({ active: true }).filter((s) => s.formationId === f.formationId && [SUBTASK_STATUS.DISPATCHED, SUBTASK_STATUS.RUNNING].includes(s.status));
          if (inFlight.length) candidates.push({ request: r, formation: f, subtasks: inFlight });
        }
      }
      if (candidates.length) {
        const agents = await this.agentsProvider();
        if (Array.isArray(agents) && agents.length) {
          const usable = new Set(agents.filter((a) => a.enabled !== false && ['connected', 'busy', 'available'].includes(String(a.status))).map((a) => a.id));
          for (const c of candidates) {
            const offline = [...new Set(c.subtasks.map((s) => s.assigneeId))].filter((id) => !usable.has(id));
            if (!offline.length) continue;
            try {
              this.pause(c.request.requestId, { by: 'system:health', note: `member offline: ${offline.join(', ')}` });
              const entry = {
                requestId: c.request.requestId,
                formationId: c.formation.formationId,
                members: offline,
                subtaskIds: c.subtasks.filter((s) => offline.includes(s.assigneeId)).map((s) => s.subtaskId),
              };
              summary.offlinePaused.push(entry);
              this.#audit({ action: 'collab.member_offline_paused', ...entry, alert: 'MEMBER_OFFLINE', by: 'system:health' });
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* 健康检查失败不影响 tick 其他步骤 */ }
    // 5) pendingCancel 收尾
    for (const r of this.requests.list({ active: true })) {
      if (!r.pendingCancel) continue;
      const fids = this.formations.list({ requestId: r.requestId }).map((f) => f.formationId);
      if (this.subtasks.inFlightCount(fids) === 0) {
        try {
          await this.#finalizeEnd(r.requestId, HELP_STATUS.CANCELLED, { by: r.pendingCancel.by, reason: r.pendingCancel.reason ?? 'cancel finalized', inFlight: 'wait' });
          summary.pendingCancelFinalized.push(r.requestId);
        } catch { /* ignore */ }
      }
    }
    return summary;
  }

  /** 给界面/HTTP 的只读快照（全部来自真实持久化状态；支持按 parentTaskId/requestId/subtaskId 过滤，供父 Agent 汇总） */
  snapshot({ limit = 50, parentTaskId = null, requestId = null, subtaskId = null } = {}) {
    const pid = parentTaskId ? String(parentTaskId) : null;
    const rid = requestId ? String(requestId) : null;
    const sid = subtaskId ? String(subtaskId) : null;
    let requests = this.requests.list({ limit: 10000, parentTaskId: pid || undefined });
    if (rid) requests = requests.filter((r) => r.requestId === rid);
    const requestIds = new Set(requests.map((r) => r.requestId));
    let formations = this.formations.list({ parentTaskId: pid || undefined, requestId: rid || undefined });
    const formationIds = new Set(formations.map((f) => f.formationId));
    let invitations = this.invitations.list().filter((i) => {
      if (rid) return i.requestId === rid;
      return !pid || requestIds.has(i.requestId);
    });
    let subtasks = this.subtasks.list().filter((s) => {
      if (pid && s.parentTaskId !== pid) return false;
      if (rid && !formationIds.has(s.formationId)) return false;
      if (sid && s.subtaskId !== sid) return false;
      return true;
    });
    if (sid) {
      // 单子任务查询连带返回其所属编队/请求，便于证据链一次取全
      const hit = subtasks[0];
      if (hit) {
        formations = formations.filter((f) => f.formationId === hit.formationId);
        requests = requests.filter((r) => r.requestId === formations[0]?.requestId);
        invitations = invitations.filter((i) => formations.some((f) => f.requestId === i.requestId));
      }
    }
    return {
      policy: clone(this.invitationPolicy),
      formationPolicy: clone(this.formations.policy),
      filters: { parentTaskId: pid, requestId: rid, subtaskId: sid },
      requests: requests.slice(0, limit),
      invitations: invitations.slice(0, limit),
      formations: formations.slice(0, limit),
      subtasks: subtasks.slice(0, limit),
      updatedAt: nowIso(),
    };
  }
}

export { HelpRequestError, InvitationError, DynamicFormationError, SubtaskError };