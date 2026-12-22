/**
 * V2.3 WP-03：邀请与响应管理
 * 状态：PENDING → ACCEPTED / REJECTED / EXPIRED / CANCELLED
 * - 重复响应幂等；过期/取消后响应 409；只有 ACCEPTED 才能进入动态编队
 * - 邀请发送通过可注入 transport（面板侧可接通知渠道或任务通道；测试用记录型 transport）
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { makeEventEnvelope } from './event-envelope.mjs';

export const INVITATION_STATUS = Object.freeze({
  PENDING: 'PENDING',
  ACCEPTED: 'ACCEPTED',
  REJECTED: 'REJECTED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
});
const TERMINAL = new Set(Object.values(INVITATION_STATUS).filter((s) => s !== INVITATION_STATUS.PENDING));

export class InvitationError extends Error {
  constructor(message, { status = 400, code = 'invitation-error', field = null, details = null } = {}) {
    super(message);
    this.name = 'InvitationError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.details = details;
  }
}

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const nowIso = () => new Date().toISOString();
const str = (v, max) => String(v ?? '').trim().slice(0, max);

/** 按协作风险决定自动接受 / 人工审批 / 禁止协作 */
export function evaluateInvitationPolicy({ riskLevel = 'low', policy = {} } = {}) {
  const forbiddenLevels = Array.isArray(policy.forbiddenRiskLevels) ? policy.forbiddenRiskLevels : [];
  if (policy.forbidden === true || forbiddenLevels.includes(riskLevel)) return { action: 'forbid', reason: '策略禁止该风险等级的协作' };
  const autoLevels = Array.isArray(policy.autoAcceptRiskLevels) ? policy.autoAcceptRiskLevels : ['low'];
  if (policy.autoAccept === true && autoLevels.includes(riskLevel)) return { action: 'auto_accept', reason: `自动接受策略覆盖 ${riskLevel} 风险` };
  return { action: 'require_approval', reason: '默认需要人工审批/受邀成员明确响应' };
}

/** 根据请求必需能力/工具估计风险等级（只做粗粒度策略分流） */
export function estimateRiskLevel(req = {}) {
  const tools = Array.isArray(req.requiredTools) ? req.requiredTools.map((t) => String(t).toLowerCase()) : [];
  const caps = Array.isArray(req.requiredCapabilities) ? req.requiredCapabilities.map((c) => String(c).toLowerCase()) : [];
  const all = [...tools, ...caps];
  if (all.some((x) => ['admin', 'delete', 'write-prod', 'deploy', 'production'].includes(x))) return 'high';
  if (req.reason === 'NEED_REVIEW' || all.includes('code-review') || all.includes('testing')) return 'medium';
  return 'low';
}

export class InvitationManager {
  constructor(opts = {}) {
    if (!opts.path) throw new Error('InvitationManager 需要 path');
    this.path = opts.path;
    this.auditPath = opts.auditPath ?? opts.path.replace(/\.json$/i, '.jsonl');
    this.defaultTtlMs = Math.max(1000, Number(opts.defaultTtlMs) || 60 * 1000);
    this.allowParallel = opts.allowParallel === true; // 首期默认单人优先
    this.maxParallelPerRequest = Math.max(1, Number(opts.maxParallelPerRequest) || 1);
    this.transport = typeof opts.transport === 'function' ? opts.transport : null;
    /** @type {Map<string, object>} */
    this.invitations = new Map();
    this.#load();
  }

  #load() {
    try {
      if (!existsSync(this.path)) return;
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      for (const inv of raw.invitations ?? []) if (inv?.invitationId) this.invitations.set(inv.invitationId, inv);
    } catch { /* ignore */ }
  }

  #persist() {
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: nowIso(), invitations: [...this.invitations.values()] }, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  #audit(event) {
    try {
      const dir = dirname(this.auditPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const inv = event.invitationId ? this.invitations.get(String(event.invitationId)) : null;
      const traceId = event.traceId ?? inv?.traceId ?? null;
      const fields = {
        scope: 'invitation',
        ...event,
        taskId: event.taskId ?? traceId ?? null,
        traceId,
        actor: event.actor ?? event.by ?? 'system',
        aggregateType: event.aggregateType ?? 'invitation',
        aggregateId: event.aggregateId ?? event.invitationId ?? event.requestId ?? null,
      };
      appendFileSync(this.auditPath, JSON.stringify(makeEventEnvelope(event.action ?? 'invitation.event', fields)) + '\n', 'utf8');
    } catch { /* ignore */ }
  }

  setTransport(fn) { this.transport = typeof fn === 'function' ? fn : null; }

  get(invitationId) {
    const inv = this.invitations.get(String(invitationId ?? ''));
    if (!inv) throw new InvitationError(`邀请不存在：${invitationId}`, { status: 404, code: 'INVITATION_NOT_FOUND', field: 'invitationId' });
    return clone(inv);
  }

  list(filter = {}) {
    const out = [];
    for (const inv of this.invitations.values()) {
      if (filter.requestId && inv.requestId !== filter.requestId) continue;
      if (filter.inviteeId && inv.inviteeId !== filter.inviteeId) continue;
      if (filter.status && inv.status !== filter.status) continue;
      if (filter.active === true && inv.status !== INVITATION_STATUS.PENDING) continue;
      out.push(clone(inv));
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return out;
  }

  create(input = {}, { now = Date.now() } = {}) {
    const requestId = str(input.requestId, 120);
    const inviteeId = str(input.inviteeId, 120);
    const requesterId = str(input.requesterId, 120);
    if (!requestId) throw new InvitationError('requestId 必填', { code: 'MISSING_REQUEST', field: 'requestId' });
    if (!inviteeId) throw new InvitationError('inviteeId 必填', { code: 'MISSING_INVITEE', field: 'inviteeId' });
    if (!requesterId) throw new InvitationError('requesterId 必填', { code: 'MISSING_REQUESTER', field: 'requesterId' });
    if (inviteeId === requesterId) throw new InvitationError('不能邀请请求者本人', { status: 409, code: 'INVITE_SELF', field: 'inviteeId' });
    const idempotencyKey = str(input.idempotencyKey, 200) || `inv:${requestId}:${inviteeId}`;
    const existingByKey = [...this.invitations.values()].find((x) => x.idempotencyKey === idempotencyKey);
    if (existingByKey) return { invitation: clone(existingByKey), deduplicated: true };
    const active = [...this.invitations.values()].filter((x) => x.requestId === requestId && x.status === INVITATION_STATUS.PENDING);
    const limit = this.allowParallel ? this.maxParallelPerRequest : 1;
    if (active.length >= limit) {
      throw new InvitationError(`同一请求已有 ${active.length} 个待响应邀请（单人优先上限 ${limit}）`, { status: 409, code: 'INVITE_LIMIT', field: 'requestId' });
    }
    let expiresAtMs = now + this.defaultTtlMs;
    if (input.expiresAt != null) {
      const parsed = typeof input.expiresAt === 'number' ? input.expiresAt : Date.parse(String(input.expiresAt));
      if (!Number.isFinite(parsed)) throw new InvitationError('expiresAt 不是合法时间', { code: 'BAD_EXPIRES_AT', field: 'expiresAt' });
      expiresAtMs = Math.min(parsed, now + Math.max(this.defaultTtlMs, 24 * 3600 * 1000));
    } else if (Number(input.ttlMs) > 0) expiresAtMs = now + Math.max(100, Math.min(Number(input.ttlMs), 24 * 3600 * 1000));
    if (expiresAtMs <= now) throw new InvitationError('邀请过期时间必须晚于当前时间', { code: 'BAD_EXPIRES_AT', field: 'expiresAt' });
    const at = nowIso();
    const invitationId = `inv-${now.toString(36)}-${randomUUID().slice(0, 6)}`;
    const invitation = {
      invitationId,
      requestId,
      inviteeId,
      requesterId,
      status: INVITATION_STATUS.PENDING,
      createdAt: at,
      updatedAt: at,
      expiresAt: new Date(expiresAtMs).toISOString(),
      respondedAt: null,
      responseReason: null,
      respondedBy: null,
      idempotencyKey,
      traceId: str(input.traceId, 120) || null,
      delivery: { attempted: false, ok: null, channel: null, at: null, detail: null, error: null },
      policy: input.policy ? clone(input.policy) : null,
      riskLevel: input.riskLevel ?? null,
      history: [{ at, from: null, to: INVITATION_STATUS.PENDING, by: 'system', note: 'created' }],
    };
    this.invitations.set(invitationId, invitation);
    this.#persist();
    this.#audit({ action: 'invite.create', invitationId, requestId, inviteeId, requesterId, expiresAt: invitation.expiresAt, idempotencyKey });
    return { invitation: clone(invitation), deduplicated: false };
  }

  /** 发送邀请（调用可注入 transport 记录真实投递结果；失败不静默吞掉） */
  async send(invitationId, payload = {}) {
    const inv = this.invitations.get(String(invitationId ?? ''));
    if (!inv) throw new InvitationError(`邀请不存在：${invitationId}`, { status: 404, code: 'INVITATION_NOT_FOUND', field: 'invitationId' });
    if (inv.status !== INVITATION_STATUS.PENDING) throw new InvitationError(`邀请不在待响应状态（${inv.status}）`, { status: 409, code: 'INVITATION_NOT_PENDING', field: 'invitationId' });
    const at = nowIso();
    let result;
    if (!this.transport) {
      result = { ok: true, channel: 'loopback-record', detail: '未配置外部 transport，仅记录待响应' };
    } else {
      try {
        const r = await this.transport(clone({ ...inv, ...payload }));
        result = r && typeof r === 'object' ? { ok: r.ok !== false, channel: r.channel ?? 'custom', detail: r.detail ?? null, error: r.error ?? null } : { ok: true, channel: 'custom', detail: null, error: null };
      } catch (e) {
        result = { ok: false, channel: 'custom', detail: null, error: String(e?.message ?? e).slice(0, 300) };
      }
    }
    inv.delivery = { attempted: true, ...result, at };
    inv.updatedAt = at;
    this.#persist();
    this.#audit({ action: 'invite.send', invitationId: inv.invitationId, requestId: inv.requestId, inviteeId: inv.inviteeId, ok: result.ok, channel: result.channel, error: result.error ?? null });
    if (!result.ok) throw new InvitationError(`邀请发送失败：${result.error ?? 'transport error'}`, { status: 502, code: 'INVITATION_SEND_FAILED', field: 'invitationId', details: inv.delivery });
    return { invitation: clone(inv), delivery: clone(inv.delivery) };
  }

  /** 响应邀请：ACCEPT / REJECT（别名 ACCEPTED / REJECTED） */
  respond(invitationId, response, { by = null, reason = null, now = Date.now() } = {}) {
    const inv = this.invitations.get(String(invitationId ?? ''));
    if (!inv) throw new InvitationError(`邀请不存在：${invitationId}`, { status: 404, code: 'INVITATION_NOT_FOUND', field: 'invitationId' });
    const raw = String(response ?? '').trim().toUpperCase();
    const target = raw === 'ACCEPT' || raw === 'ACCEPTED' ? INVITATION_STATUS.ACCEPTED : (raw === 'REJECT' || raw === 'REJECTED' ? INVITATION_STATUS.REJECTED : null);
    if (!target) throw new InvitationError('response 只能是 ACCEPT / REJECT', { code: 'BAD_RESPONSE', field: 'response' });
    if (inv.status === target) return { invitation: clone(inv), deduplicated: true };
    if (TERMINAL.has(inv.status)) {
      throw new InvitationError(`邀请已处于 ${inv.status}，不能再次响应为 ${target}`, { status: 409, code: 'INVITATION_ALREADY_RESPONDED', field: 'invitationId' });
    }
    const exp = Date.parse(inv.expiresAt);
    if (Number.isFinite(exp) && now > exp) {
      const at = nowIso();
      inv.status = INVITATION_STATUS.EXPIRED;
      inv.updatedAt = at;
      inv.history.push({ at, from: INVITATION_STATUS.PENDING, to: INVITATION_STATUS.EXPIRED, by: 'system', note: 'expired-before-response' });
      this.#persist();
      this.#audit({ action: 'invite.expire', invitationId: inv.invitationId, requestId: inv.requestId, inviteeId: inv.inviteeId });
      throw new InvitationError('邀请已过期，不能响应', { status: 409, code: 'INVITATION_EXPIRED', field: 'invitationId' });
    }
    const at = nowIso();
    const from = inv.status;
    inv.status = target;
    inv.updatedAt = at;
    inv.respondedAt = at;
    inv.responseReason = reason ? str(reason, 300) : null;
    inv.respondedBy = by ? str(by, 120) : inv.inviteeId;
    inv.history.push({ at, from, to: target, by: inv.respondedBy, note: inv.responseReason });
    this.#persist();
    this.#audit({ action: 'invite.respond', invitationId: inv.invitationId, requestId: inv.requestId, inviteeId: inv.inviteeId, response: target, by: inv.respondedBy, reason: inv.responseReason });
    return { invitation: clone(inv), deduplicated: false };
  }

  cancel(invitationId, { by = 'operator', reason = null } = {}) {
    const inv = this.invitations.get(String(invitationId ?? ''));
    if (!inv) throw new InvitationError(`邀请不存在：${invitationId}`, { status: 404, code: 'INVITATION_NOT_FOUND', field: 'invitationId' });
    if (inv.status === INVITATION_STATUS.CANCELLED) return clone(inv);
    if (TERMINAL.has(inv.status)) throw new InvitationError(`邀请已是终态 ${inv.status}，不能取消`, { status: 409, code: 'INVITATION_ALREADY_RESPONDED', field: 'invitationId' });
    const at = nowIso();
    inv.status = INVITATION_STATUS.CANCELLED;
    inv.updatedAt = at;
    inv.responseReason = reason ? str(reason, 300) : null;
    inv.history.push({ at, from: INVITATION_STATUS.PENDING, to: INVITATION_STATUS.CANCELLED, by: str(by, 120), note: inv.responseReason });
    this.#persist();
    this.#audit({ action: 'invite.cancel', invitationId: inv.invitationId, requestId: inv.requestId, inviteeId: inv.inviteeId, by: str(by, 120), reason: inv.responseReason });
    return clone(inv);
  }

  /** 超时扫描：PENDING 且 now >= expiresAt → EXPIRED */
  tickExpired(now = Date.now()) {
    const expired = [];
    for (const inv of this.invitations.values()) {
      if (inv.status !== INVITATION_STATUS.PENDING) continue;
      const exp = Date.parse(inv.expiresAt);
      if (Number.isFinite(exp) && now >= exp) {
        const at = nowIso();
        inv.status = INVITATION_STATUS.EXPIRED;
        inv.updatedAt = at;
        inv.history.push({ at, from: INVITATION_STATUS.PENDING, to: INVITATION_STATUS.EXPIRED, by: 'system', note: 'ttl-expired' });
        expired.push(clone(inv));
        this.#audit({ action: 'invite.expire', invitationId: inv.invitationId, requestId: inv.requestId, inviteeId: inv.inviteeId });
      }
    }
    if (expired.length) this.#persist();
    return expired;
  }

  /** 拒绝/过期后选择下一候选人（跳过已尝试/已排除者） */
  pickNextCandidate(candidates = [], attemptedIds = []) {
    const tried = new Set(attemptedIds.map(String));
    return candidates.find((c) => c?.memberId && !tried.has(String(c.memberId))) ?? null;
  }
}

export function invitationFingerprint(requestId, inviteeId) {
  return createHash('sha256').update(`${requestId}:${inviteeId}`).digest('hex').slice(0, 16);
}