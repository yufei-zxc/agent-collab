/**
 * V2.3 WP-04：动态临时编队
 * - 只有邀请 ACCEPTED 后才能创建成员关系
 * - 类型固定 DYNAMIC，临时角色只存在本记录/快照中，绝不写入 RoleRegistry 或 config/teams.json
 * - 人数/招募次数/深度/期限/资源预算限制；创建时冻结成员/权限/策略快照
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeEventEnvelope } from './event-envelope.mjs';

export const FORMATION_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
});
const TERMINAL = new Set([FORMATION_STATUS.COMPLETED, FORMATION_STATUS.FAILED, FORMATION_STATUS.CANCELLED, FORMATION_STATUS.EXPIRED]);

export const DEFAULT_DYNAMIC_POLICY = Object.freeze({
  maxCollaboratorsPerRequest: 1,
  maxCollaboratorsPerParent: 3,
  maxDepth: 2,
  maxRecruitmentsPerParent: 3,
  defaultTtlMs: 30 * 60 * 1000,
  maxBudgetUnits: 20,
  allowMultiPosition: false,
});

export class DynamicFormationError extends Error {
  constructor(message, { status = 400, code = 'dynamic-formation-error', field = null, details = null } = {}) {
    super(message);
    this.name = 'DynamicFormationError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.details = details;
  }
}

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const deepFreeze = (o) => { if (o && typeof o === 'object') { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o); } return o; };
const nowIso = () => new Date().toISOString();
const str = (v, max) => String(v ?? '').trim().slice(0, max);

/** 临时角色模板（只在动态编队上下文内有效，不是永久职位） */
export function buildTempPermissions({ tempRole = 'collaborator', request = {}, policy = {} } = {}) {
  const role = String(tempRole || 'collaborator').toLowerCase();
  const tools = Array.isArray(request.requiredTools) ? request.requiredTools.map((x) => String(x).toLowerCase()) : [];
  const needReview = request.reason === 'NEED_REVIEW';
  const base = {
    canWriteFiles: false, canRunCommands: false, canCallAgents: false, canReviewOthers: false, canApprove: false, hasVeto: false,
  };
  if (role === 'executor' || role === 'dynamic-executor' || role === 'collaborator') {
    base.canWriteFiles = tools.includes('file-write') || tools.includes('file-read');
    base.canRunCommands = tools.includes('local-exec') || tools.includes('run-command');
  }
  if (role === 'reviewer' || role === 'dynamic-reviewer' || needReview) base.canReviewOthers = true;
  if (policy.allowNestedHelp === true) base.canCallAgents = true;
  return base;
}

export class DynamicFormationManager {
  constructor(opts = {}) {
    if (!opts.path) throw new Error('DynamicFormationManager 需要 path');
    this.path = opts.path;
    this.auditPath = opts.auditPath ?? opts.path.replace(/\.json$/i, '.jsonl');
    this.policy = { ...DEFAULT_DYNAMIC_POLICY, ...(opts.policy ?? {}) };
    /** @type {Map<string, object>} */
    this.formations = new Map();
    this.#load();
  }

  #load() {
    try {
      if (!existsSync(this.path)) return;
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      for (const f of raw.formations ?? []) if (f?.formationId) this.formations.set(f.formationId, f);
    } catch { /* ignore */ }
  }

  #persist() {
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: nowIso(), formations: [...this.formations.values()] }, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  #audit(event) {
    try {
      const dir = dirname(this.auditPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const f = event.formationId ? this.formations.get(String(event.formationId)) : null;
      const parentTaskId = event.parentTaskId ?? f?.parentTaskId ?? null;
      const fields = {
        scope: 'dynamic-formation',
        ...event,
        parentTaskId,
        taskId: parentTaskId ?? event.taskId ?? null,
        traceId: event.traceId ?? parentTaskId ?? null,
        actor: event.actor ?? event.by ?? 'system',
        aggregateType: event.aggregateType ?? 'dynamic_formation',
        aggregateId: event.aggregateId ?? event.formationId ?? null,
      };
      appendFileSync(this.auditPath, JSON.stringify(makeEventEnvelope(event.action ?? 'formation.event', fields)) + '\n', 'utf8');
    } catch { /* ignore */ }
  }

  get(formationId) {
    const f = this.formations.get(String(formationId ?? ''));
    if (!f) throw new DynamicFormationError(`动态编队不存在：${formationId}`, { status: 404, code: 'FORMATION_NOT_FOUND', field: 'formationId' });
    return clone(f);
  }

  list(filter = {}) {
    const out = [];
    for (const f of this.formations.values()) {
      if (filter.parentTaskId && f.parentTaskId !== filter.parentTaskId) continue;
      if (filter.requestId && f.requestId !== filter.requestId) continue;
      if (filter.status && f.status !== filter.status) continue;
      if (filter.active === true && TERMINAL.has(f.status)) continue;
      out.push(clone(f));
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return out;
  }

  /** 成员快照只读自调用方传入的 Registry 视图，不改写任何成员/职位/固定编队文件 */
  createFromInvitation({ invitation, request, member, ownerId, policyOverrides = {}, tempRole = null, depth = 0, now = Date.now(), parentSnapshotRef = null }) {
    if (!invitation || invitation.status !== 'ACCEPTED') {
      throw new DynamicFormationError('只有已接受的邀请才能创建动态编队成员关系', { status: 409, code: 'INVITATION_NOT_ACCEPTED', field: 'invitation' });
    }
    if (!request?.requestId) throw new DynamicFormationError('request 必填', { code: 'MISSING_REQUEST', field: 'request' });
    if (!member?.id) throw new DynamicFormationError('member 必填', { code: 'MISSING_MEMBER', field: 'member' });
    // P4-05：邀请必须属于当前请求与当前成员，且未过期（旧测试的合成邀请缺字段时保持兼容）
    if (invitation.requestId && String(invitation.requestId) !== String(request.requestId)) {
      throw new DynamicFormationError('邀请与求助请求不匹配，拒绝创建动态编队', { status: 409, code: 'INVITATION_REQUEST_MISMATCH', field: 'invitation' });
    }
    if (invitation.inviteeId && String(invitation.inviteeId) !== String(member.id)) {
      throw new DynamicFormationError('邀请对象与成员不匹配，拒绝创建动态编队', { status: 409, code: 'INVITATION_MEMBER_MISMATCH', field: 'invitation' });
    }
    if (invitation.expiresAt) {
      const invExp = Date.parse(invitation.expiresAt);
      if (Number.isFinite(invExp) && now >= invExp) {
        throw new DynamicFormationError('邀请已过期，不能创建动态编队', { status: 409, code: 'INVITATION_EXPIRED', field: 'invitation' });
      }
    }
    const policy = { ...this.policy, ...policyOverrides };
    const parentTaskId = String(request.parentTaskId);
    const allActive = [...this.formations.values()].filter((f) => !TERMINAL.has(f.status));

    // 同一请求默认最多 1 名协作者
    const forRequest = allActive.filter((f) => f.requestId === request.requestId);
    const membersForRequest = forRequest.reduce((n, f) => n + f.members.length, 0);
    if (membersForRequest + 1 > Math.max(1, Number(policy.maxCollaboratorsPerRequest))) {
      throw new DynamicFormationError(`单次求助协作者数量超限（上限 ${policy.maxCollaboratorsPerRequest}）`, { status: 409, code: 'COLLABORATOR_LIMIT_EXCEEDED', field: 'requestId' });
    }
    // 单父任务总协作者上限（含历史未释放？按全部动态记录计，防无限招募）
    const allForParent = [...this.formations.values()].filter((f) => f.parentTaskId === parentTaskId);
    const totalParent = allForParent.reduce((n, f) => n + f.members.length, 0);
    if (totalParent + 1 > Math.max(1, Number(policy.maxCollaboratorsPerParent))) {
      throw new DynamicFormationError(`单任务动态协作者总人数超限（上限 ${policy.maxCollaboratorsPerParent}）`, { status: 409, code: 'COLLABORATOR_TOTAL_LIMIT', field: 'requestId' });
    }
    if (allForParent.length + 1 > Math.max(1, Number(policy.maxRecruitmentsPerParent))) {
      throw new DynamicFormationError(`单任务招募次数超限（上限 ${policy.maxRecruitmentsPerParent}）`, { status: 409, code: 'RECRUIT_LIMIT_EXCEEDED', field: 'requestId' });
    }
    const effDepth = Number(depth) || 0;
    if (effDepth > Math.max(0, Number(policy.maxDepth))) {
      throw new DynamicFormationError(`协作深度超限（上限 ${policy.maxDepth}）`, { status: 409, code: 'COLLAB_DEPTH_EXCEEDED', field: 'depth' });
    }
    // 同一父任务同成员只允许一个活动关系
    if (allActive.some((f) => f.parentTaskId === parentTaskId && f.members.some((m) => m.memberId === member.id))) {
      throw new DynamicFormationError(`成员 ${member.id} 已在该父任务的动态编队中`, { status: 409, code: 'MEMBER_ALREADY_IN_FORMATION', field: 'memberId' });
    }
    const ttl = Math.max(1000, Number(policy.defaultTtlMs) || DEFAULT_DYNAMIC_POLICY.defaultTtlMs);
    const deadline = Date.parse(request.deadline ?? '');
    const expiresAtMs = Number.isFinite(deadline) ? Math.min(deadline, now + ttl) : now + ttl;
    if (expiresAtMs <= now) throw new DynamicFormationError('父任务/协作期限已过期，不能创建动态编队', { status: 409, code: 'COLLAB_EXPIRED', field: 'deadline' });
    const at = nowIso();
    const formationId = `df-${now.toString(36)}-${randomUUID().slice(0, 6)}`;
    const resolvedTempRole = str(tempRole || request.requestedTempRole || 'collaborator', 80);
    const tempPermissions = buildTempPermissions({ tempRole: resolvedTempRole, request, policy });
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    // P4-05：临时授权快照写清来源、签发时间与过期时间，便于审计与恢复时校验
    const permissionSnapshot = deepFreeze(clone({
      source: 'invitation',
      invitationId: invitation.invitationId ?? null,
      requestId: request.requestId,
      parentTaskId,
      issuedAt: at,
      expiresAt: expiresAtIso,
      tempRole: resolvedTempRole,
      permissions: tempPermissions,
    }));
    const capabilities = member.capabilities && typeof member.capabilities === 'object' ? { ...member.capabilities } : {};
    const policySnapshot = deepFreeze(clone({
      ...policy,
      requestId: request.requestId,
      parentTaskId,
      maxCollaboratorsPerRequest: policy.maxCollaboratorsPerRequest,
      maxCollaboratorsPerParent: policy.maxCollaboratorsPerParent,
      maxRecruitmentsPerParent: policy.maxRecruitmentsPerParent,
      maxDepth: policy.maxDepth,
      maxBudgetUnits: policy.maxBudgetUnits,
      frozenAt: at,
    }));
    const memberSnapshot = deepFreeze(clone({
      memberId: String(member.id), name: member.name ?? String(member.id), kind: member.kind ?? null,
      capabilities, statusAtJoin: member.status ?? null,
    }));
    // P3-07：引用父任务的 formation snapshot（只存不可变引用，不复制/不写回父任务快照与长期模板）
    const parentSnapshot = parentSnapshotRef && typeof parentSnapshotRef === 'object' && parentSnapshotRef.snapshotId
      ? deepFreeze(clone({
          sessionId: parentSnapshotRef.sessionId ?? null,
          snapshotId: String(parentSnapshotRef.snapshotId),
          revision: Number(parentSnapshotRef.revision) || null,
          schemaVersion: Number(parentSnapshotRef.schemaVersion) || null,
          formationId: parentSnapshotRef.formationId ?? null,
          formationName: parentSnapshotRef.formationName ?? null,
          formationVersion: parentSnapshotRef.formationVersion ?? null,
          createdAt: parentSnapshotRef.createdAt ?? null,
        }))
      : null;
    const formation = {
      formationId,
      parentTaskId,
      requestId: request.requestId,
      ownerId: str(ownerId || request.requesterId, 120),
      type: 'DYNAMIC',
      status: FORMATION_STATUS.ACTIVE,
      depth: effDepth,
      members: [{
        memberId: String(member.id),
        name: member.name ?? String(member.id),
        tempRole: resolvedTempRole,
        invitationId: invitation.invitationId,
        joinedAt: at,
        temporaryPermissions: tempPermissions,
        permissionSnapshot,
        capabilitiesSnapshot: clone(capabilities),
        snapshot: memberSnapshot,
        revokedAt: null,
        releasedAt: null,
      }],
      policySnapshot,
      budget: { limit: Math.max(1, Number(policy.maxBudgetUnits) || DEFAULT_DYNAMIC_POLICY.maxBudgetUnits), used: 0 },
      contextSnapshot: clone({
        taskDescription: request.taskDescription, expectedOutput: request.expectedOutput,
        requiredCapabilities: request.requiredCapabilities ?? [], requiredTools: request.requiredTools ?? [],
      }),
      parentSnapshotRef: parentSnapshot,
      createdAt: at,
      updatedAt: at,
      expiresAt: expiresAtIso,
      pausedAt: null,
      closedAt: null,
      closeReason: null,
      revocations: [],
      history: [{ at, from: null, to: FORMATION_STATUS.ACTIVE, by: 'system', note: 'created-from-accepted-invitation' }],
    };
    this.formations.set(formationId, formation);
    this.#persist();
    this.#audit({ action: 'formation.create', formationId, parentTaskId, requestId: request.requestId, ownerId: formation.ownerId, memberId: formation.members[0].memberId, tempRole: resolvedTempRole, depth: effDepth, parentSnapshotId: parentSnapshot?.snapshotId ?? null });
    return clone(formation);
  }

  transition(formationId, to, { by = 'system', note = null, closeReason = undefined } = {}) {
    const f = this.formations.get(String(formationId ?? ''));
    if (!f) throw new DynamicFormationError(`动态编队不存在：${formationId}`, { status: 404, code: 'FORMATION_NOT_FOUND', field: 'formationId' });
    const target = String(to ?? '').toUpperCase();
    const allowedMap = {
      ACTIVE: ['PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED'],
      PAUSED: ['ACTIVE', 'FAILED', 'CANCELLED', 'EXPIRED', 'COMPLETED'],
      COMPLETED: [], FAILED: [], CANCELLED: [], EXPIRED: [],
    };
    if (!(allowedMap[f.status] ?? []).includes(target)) {
      throw new DynamicFormationError(`非法动态编队状态迁移：${f.status} → ${target}`, { status: 409, code: 'BAD_TRANSITION', field: 'status', details: { from: f.status, to: target } });
    }
    const at = nowIso();
    const from = f.status;
    f.status = target;
    f.updatedAt = at;
    if (target === 'PAUSED') f.pausedAt = at;
    if (target === 'ACTIVE' && from === 'PAUSED') f.pausedAt = null;
    if (TERMINAL.has(target)) { f.closedAt = at; f.closeReason = closeReason !== undefined ? closeReason : (note ?? null); }
    f.history = f.history ?? [];
    f.history.push({ at, from, to: target, by: str(by, 120), note: note ? str(note, 300) : null });
    this.#persist();
    this.#audit({ action: 'formation.transition', formationId: f.formationId, from, to: target, by: str(by, 120), note: note ? str(note, 300) : null });
    return clone(f);
  }

  pause(formationId, opts = {}) { return this.transition(formationId, FORMATION_STATUS.PAUSED, opts); }
  resume(formationId, opts = {}) { return this.transition(formationId, FORMATION_STATUS.ACTIVE, opts); }

  /** 撤销临时授权：逐个成员标记 revokedAt；可注入 revokeHook 模拟失败（失败必须如实记录） */
  async revokePermissions(formationId, { by = 'system', reason = 'collaboration-ended', revokeHook = null } = {}) {
    const f = this.formations.get(String(formationId ?? ''));
    if (!f) throw new DynamicFormationError(`动态编队不存在：${formationId}`, { status: 404, code: 'FORMATION_NOT_FOUND', field: 'formationId' });
    const at = nowIso();
    const results = [];
    let okAll = true;
    for (const m of f.members) {
      try {
        if (typeof revokeHook === 'function') await revokeHook(clone(m), clone(f));
        m.revokedAt = at;
        m.releasedAt = at;
        m.temporaryPermissions = { canWriteFiles: false, canRunCommands: false, canCallAgents: false, canReviewOthers: false, canApprove: false, hasVeto: false };
        if (m.permissionSnapshot) m.permissionSnapshot = deepFreeze(clone({ ...m.permissionSnapshot, revokedAt: at }));
        results.push({ memberId: m.memberId, tempRole: m.tempRole, ok: true, revokedAt: at });
      } catch (e) {
        okAll = false;
        results.push({ memberId: m.memberId, tempRole: m.tempRole, ok: false, revokedAt: null, error: String(e?.message ?? e).slice(0, 300) });
      }
    }
    f.revocations = [...(f.revocations ?? []), { at, by: str(by, 120), reason: str(reason, 300), ok: okAll, results }];
    f.updatedAt = at;
    this.#persist();
    this.#audit({ action: 'formation.revoke', formationId, ok: okAll, results, alert: okAll ? null : 'HIGH_PRIORITY_REVOCATION_FAILED' });
    return { ok: okAll, results };
  }

  tickExpired(now = Date.now()) {
    const expired = [];
    for (const f of this.formations.values()) {
      if (TERMINAL.has(f.status)) continue;
      const exp = Date.parse(f.expiresAt);
      if (Number.isFinite(exp) && now >= exp) {
        try { expired.push(this.transition(f.formationId, FORMATION_STATUS.EXPIRED, { by: 'system', note: 'ttl-expired', closeReason: 'EXPIRED' })); } catch { /* ignore */ }
      }
    }
    return expired;
  }

  consumeBudget(formationId, units = 1) {
    const f = this.formations.get(String(formationId ?? ''));
    if (!f) throw new DynamicFormationError(`动态编队不存在：${formationId}`, { status: 404, code: 'FORMATION_NOT_FOUND', field: 'formationId' });
    const n = Math.max(0, Number(units) || 0);
    if (f.budget.used + n > f.budget.limit) {
      throw new DynamicFormationError(`资源预算超限（已用 ${f.budget.used}/${f.budget.limit}）`, { status: 409, code: 'BUDGET_EXCEEDED', field: 'formationId' });
    }
    f.budget.used += n;
    f.updatedAt = nowIso();
    this.#persist();
    return { ...f.budget };
  }

  /** 预扣后的派发若被服务端校验拒绝，退回预算，避免被拒请求消耗额度 */
  releaseBudget(formationId, units = 1) {
    const f = this.formations.get(String(formationId ?? ''));
    if (!f) return null;
    const n = Math.max(0, Number(units) || 0);
    f.budget.used = Math.max(0, f.budget.used - n);
    f.updatedAt = nowIso();
    this.#persist();
    return { ...f.budget };
  }
}