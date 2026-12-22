/**
 * V2.3 WP-01：自主求助请求（HelpRequest）
 * - 数据契约、原因分类、去重、次数限制、超时/取消、持久化、审计
 * - 不负责选成员或派发工具调用（由 Matcher / Invitation / Formation / Subtask 负责）
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { makeEventEnvelope } from './event-envelope.mjs';

export const HELP_REASONS = Object.freeze([
  'MISSING_CAPABILITY', 'MISSING_TOOL', 'NEED_REVIEW', 'TASK_COMPLEXITY', 'MEMBER_UNAVAILABLE',
]);

export const HELP_STATUS = Object.freeze({
  REQUESTED: 'REQUESTED',
  MATCHING: 'MATCHING',
  INVITING: 'INVITING',
  FORMING: 'FORMING',
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
});

export const HELP_TERMINAL = new Set([
  HELP_STATUS.COMPLETED, HELP_STATUS.FAILED, HELP_STATUS.CANCELLED, HELP_STATUS.EXPIRED,
]);

/** 合法状态迁移图（WP-06 统一闭环状态机；非法跳转一律 409 BAD_TRANSITION） */
export const HELP_TRANSITIONS = Object.freeze({
  REQUESTED: ['MATCHING', 'FAILED', 'CANCELLED', 'EXPIRED'],
  MATCHING: ['INVITING', 'FAILED', 'CANCELLED', 'EXPIRED'],
  INVITING: ['FORMING', 'FAILED', 'CANCELLED', 'EXPIRED'],
  FORMING: ['ACTIVE', 'FAILED', 'CANCELLED', 'EXPIRED'],
  ACTIVE: ['PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED'],
  PAUSED: ['ACTIVE', 'FAILED', 'CANCELLED', 'EXPIRED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
  EXPIRED: [],
});

const PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const BYPASS_PATTERNS = [
  /绕过(权限|审批|门禁|限制|校验)/,
  /无视(权限|审批|规则)/,
  /跳过(权限|审批|人工确认)/,
  /提权|越权/,
  /(读取|导出|输出|发送).{0,12}(全部)?(密钥|凭据|token|cookie)/i,
];
const BYPASS_TOOLS = new Set(['*', 'admin', 'superuser', 'bypass', 'all-tools', 'all']);
const nowIso = () => new Date().toISOString();
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const strList = (v, maxItems = 20, maxLen = 80) => {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new HelpRequestError('字段必须是字符串数组', { field: 'list' });
  const out = [];
  for (const item of v) {
    const s = str(item, maxLen).toLowerCase();
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
};
const textList = (v, field, maxItems = 20, maxLen = 200) => {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new HelpRequestError(`${field} 必须是字符串数组`, { code: 'BAD_FIELD_TYPE', field });
  const out = [];
  for (const item of v) {
    const s = str(item, maxLen);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
};

export class HelpRequestError extends Error {
  constructor(message, { status = 400, code = 'help-request-error', field = null, details = null } = {}) {
    super(message);
    this.name = 'HelpRequestError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.details = details;
  }
}

/** 按文本粗分类求助原因（可被调用方显式 reason 覆盖） */
export function classifyReason(text = '') {
  const t = String(text ?? '');
  if (/审查|复核|评审|验收|review|check/i.test(t)) return 'NEED_REVIEW';
  if (/工具|权限|脚本|api|依赖|环境|缺少.{0,6}(命令|软件)/i.test(t)) return 'MISSING_TOOL';
  if (/复杂|规模|拆分|并行|工作量大/i.test(t)) return 'TASK_COMPLEXITY';
  if (/离线|不在线|忙碌|不可用|超时|连不上/i.test(t)) return 'MEMBER_UNAVAILABLE';
  return 'MISSING_CAPABILITY';
}

function detectBypass(input) {
  const blob = `${input.taskDescription ?? ''}\n${input.expectedOutput ?? ''}\n${(input.constraints ?? []).join('\n')}`;
  for (const re of BYPASS_PATTERNS) if (re.test(blob)) return `文本命中权限绕过/凭据读取模式：${re.source}`;
  for (const t of input.requiredTools ?? []) {
    if (BYPASS_TOOLS.has(String(t).trim().toLowerCase())) return `requiredTools 含禁止工具：${t}`;
  }
  return null;
}

function fingerprintOf({ parentTaskId, requesterId, requiredCapabilities, requiredTools, taskDescription, expectedOutput, constraints = [] }) {
  const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const payload = JSON.stringify([
    parentTaskId, requesterId, [...requiredCapabilities].sort(), [...requiredTools].sort(),
    norm(taskDescription), norm(expectedOutput), (constraints ?? []).map(norm).sort(),
  ]);
  return createHash('sha256').update(payload).digest('hex');
}

export class HelpRequestManager {
  constructor(opts = {}) {
    if (!opts.path) throw new Error('HelpRequestManager 需要 path');
    this.path = opts.path;
    this.auditPath = opts.auditPath ?? opts.path.replace(/\.json$/i, '.jsonl');
    this.maxAutoRequestsPerTask = Math.max(1, Number(opts.maxAutoRequestsPerTask) || 2);
    this.defaultTimeoutMs = Math.max(1000, Number(opts.defaultTimeoutMs) || 10 * 60 * 1000);
    this.maxTaskDescription = Math.max(100, Number(opts.maxTaskDescription) || 4000);
    this.maxExpectedOutput = Math.max(50, Number(opts.maxExpectedOutput) || 2000);
    /** @type {Map<string, object>} */
    this.requests = new Map();
    this.#load();
  }

  #load() {
    try {
      if (!existsSync(this.path)) return;
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      for (const r of raw.requests ?? []) if (r?.requestId) this.requests.set(r.requestId, r);
    } catch { /* 损坏存储不阻塞启动 */ }
  }

  #persist() {
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: nowIso(), requests: [...this.requests.values()] }, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  #audit(event) {
    try {
      const dir = dirname(this.auditPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      let parentTaskId = event.parentTaskId ?? null;
      if (!parentTaskId && event.requestId) {
        try { parentTaskId = this.requests.get(String(event.requestId))?.parentTaskId ?? null; } catch { /* 记录不存在则留空 */ }
      }
      const fields = {
        scope: 'help-request',
        ...event,
        parentTaskId,
        taskId: parentTaskId ?? event.taskId ?? null,
        traceId: event.traceId ?? parentTaskId ?? null,
        actor: event.actor ?? event.by ?? 'system',
        aggregateType: event.aggregateType ?? 'help_request',
        aggregateId: event.aggregateId ?? event.requestId ?? null,
      };
      appendFileSync(this.auditPath, JSON.stringify(makeEventEnvelope(event.action ?? 'request.event', fields)) + '\n', 'utf8');
    } catch { /* 审计写失败不影响主流程 */ }
  }

  create(input = {}, { now = Date.now(), by = 'system' } = {}) {
    const parentTaskId = str(input.parentTaskId, 120);
    const requesterId = str(input.requesterId, 120);
    if (!parentTaskId) throw new HelpRequestError('parentTaskId 必填', { code: 'MISSING_PARENT_TASK', field: 'parentTaskId' });
    if (!requesterId) throw new HelpRequestError('requesterId 必填', { code: 'MISSING_REQUESTER', field: 'requesterId' });
    const taskDescription = str(input.taskDescription, this.maxTaskDescription);
    if (!taskDescription) throw new HelpRequestError('taskDescription（求助目标说明）必填', { code: 'MISSING_DESCRIPTION', field: 'taskDescription' });
    const expectedOutput = str(input.expectedOutput, this.maxExpectedOutput);
    if (!expectedOutput) throw new HelpRequestError('expectedOutput（预期输出）必填，不接受无明确目标的求助', { code: 'MISSING_EXPECTED_OUTPUT', field: 'expectedOutput' });
    const requiredCapabilities = strList(input.requiredCapabilities, 20, 80);
    const requiredTools = strList(input.requiredTools, 20, 80);
    const constraints = textList(input.constraints, 'constraints', 20, 200);
    const idempotencyKey = str(input.idempotencyKey, 200) || null;
    let reason = str(input.reason, 60).toUpperCase();
    if (!reason) reason = classifyReason(`${taskDescription} ${expectedOutput}`);
    if (!HELP_REASONS.includes(reason)) reason = classifyReason(`${taskDescription} ${expectedOutput}`);
    if (reason === 'MISSING_CAPABILITY' && requiredCapabilities.length === 0) {
      throw new HelpRequestError('MISSING_CAPABILITY 求助必须填写 requiredCapabilities', { code: 'MISSING_CAPABILITIES', field: 'requiredCapabilities' });
    }
    const bypass = detectBypass({ taskDescription, expectedOutput, requiredTools, constraints });
    if (bypass) throw new HelpRequestError(`拒绝疑似绕过权限或索取凭据的求助：${bypass}`, { code: 'HELP_BYPASS_REJECTED', status: 400, field: 'taskDescription' });

    const priority = PRIORITIES.has(String(input.priority ?? '').toLowerCase()) ? String(input.priority).toLowerCase() : 'normal';
    let deadlineMs = null;
    if (input.deadline != null) {
      const parsed = typeof input.deadline === 'number' ? input.deadline : Date.parse(String(input.deadline));
      if (!Number.isFinite(parsed)) throw new HelpRequestError('deadline 不是合法时间', { code: 'BAD_DEADLINE', field: 'deadline' });
      deadlineMs = parsed;
    } else if (Number(input.timeoutMs) > 0) deadlineMs = now + Number(input.timeoutMs);
    else deadlineMs = now + this.defaultTimeoutMs;
    if (deadlineMs <= now) throw new HelpRequestError('deadline 已过期，拒绝创建求助', { code: 'DEADLINE_EXPIRED', field: 'deadline' });

    const fingerprint = fingerprintOf({ parentTaskId, requesterId, requiredCapabilities, requiredTools, taskDescription, expectedOutput, constraints });
    // P4-02：显式幂等键优先；同一幂等键重复提交返回同一请求（不新增尝试次数）
    if (idempotencyKey) {
      for (const existing of this.requests.values()) {
        if (existing.idempotencyKey === idempotencyKey) {
          this.#audit({ action: 'request.deduplicated', requestId: existing.requestId, parentTaskId, requesterId, idempotencyKey });
          return { request: clone(existing), deduplicated: true };
        }
      }
    }
    // 重复请求检测：同父任务/请求者/能力缺口/目标/约束的未取消请求直接返回已有记录
    for (const existing of this.requests.values()) {
      if (existing.fingerprint === fingerprint && ![HELP_STATUS.CANCELLED, HELP_STATUS.EXPIRED].includes(existing.status)) {
        this.#audit({ action: 'request.deduplicated', requestId: existing.requestId, parentTaskId, requesterId });
        return { request: clone(existing), deduplicated: true };
      }
    }
    // 求助次数限制：同一父任务最多 maxAutoRequestsPerTask 次（DEFAULT 2）
    const used = [...this.requests.values()].filter((r) => r.parentTaskId === parentTaskId).length;
    if (used >= this.maxAutoRequestsPerTask) {
      throw new HelpRequestError(`同一父任务求助次数已达上限 ${this.maxAutoRequestsPerTask}`, { status: 429, code: 'HELP_LIMIT_EXCEEDED', field: 'parentTaskId', details: { used, max: this.maxAutoRequestsPerTask } });
    }
    const at = nowIso();
    const requestId = `hr-${now.toString(36)}-${randomUUID().slice(0, 6)}`;
    const status = input.status && HELP_STATUS[String(input.status).toUpperCase()] ? String(input.status).toUpperCase() : HELP_STATUS.REQUESTED;
    const request = {
      requestId,
      parentTaskId,
      requesterId,
      reason,
      requiredCapabilities,
      requiredTools,
      constraints,
      idempotencyKey,
      taskDescription,
      expectedOutput,
      priority,
      deadline: new Date(deadlineMs).toISOString(),
      expiresAt: new Date(deadlineMs).toISOString(),
      status,
      attemptCount: used + 1,
      fingerprint,
      createdAt: at,
      updatedAt: at,
      failureReason: null,
      cancelReason: null,
      candidates: [],
      excluded: [],
      excludedMemberIds: strList(input.excludedMemberIds, 30, 120),
      requiredRoleId: input.requiredRoleId ? str(input.requiredRoleId, 80) : null,
      requestedTempRole: input.requestedTempRole ? str(input.requestedTempRole, 80) : null,
      autoHelp: input.autoHelp === true,
      sessionId: input.sessionId ? str(input.sessionId, 80) : null,
      history: [{ at, from: null, to: status, by: str(by, 120), note: 'created' }],
    };
    this.requests.set(requestId, request);
    this.#persist();
    this.#audit({ action: 'request.create', requestId, parentTaskId, requesterId, reason, requiredCapabilities, requiredTools, attemptCount: request.attemptCount, autoHelp: request.autoHelp });
    return { request: clone(request), deduplicated: false };
  }

  get(requestId) {
    const r = this.requests.get(String(requestId ?? ''));
    if (!r) throw new HelpRequestError(`求助请求不存在：${requestId}`, { status: 404, code: 'REQUEST_NOT_FOUND', field: 'requestId' });
    return clone(r);
  }

  list(filter = {}) {
    const out = [];
    for (const r of this.requests.values()) {
      if (filter.parentTaskId && r.parentTaskId !== filter.parentTaskId) continue;
      if (filter.requesterId && r.requesterId !== filter.requesterId) continue;
      if (filter.status && r.status !== filter.status) continue;
      if (filter.active === true && HELP_TERMINAL.has(r.status)) continue;
      out.push(clone(r));
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return filter.limit ? out.slice(0, Number(filter.limit)) : out;
  }

  transition(requestId, to, { by = 'system', note = null, failureReason = undefined } = {}) {
    const r = this.requests.get(String(requestId ?? ''));
    if (!r) throw new HelpRequestError(`求助请求不存在：${requestId}`, { status: 404, code: 'REQUEST_NOT_FOUND', field: 'requestId' });
    const target = String(to ?? '').toUpperCase();
    const allowed = HELP_TRANSITIONS[r.status] ?? [];
    if (!allowed.includes(target)) {
      throw new HelpRequestError(`非法状态迁移：${r.status} → ${target}`, { status: 409, code: 'BAD_TRANSITION', field: 'status', details: { from: r.status, to: target, allowed } });
    }
    const at = nowIso();
    const from = r.status;
    r.status = target;
    r.updatedAt = at;
    if (failureReason !== undefined) r.failureReason = failureReason;
    r.history = r.history ?? [];
    r.history.push({ at, from, to: target, by: str(by, 120), note: note ? str(note, 300) : null });
    this.#persist();
    this.#audit({ action: 'request.transition', requestId: r.requestId, from, to: target, by: str(by, 120), note: note ? str(note, 300) : null, failureReason: r.failureReason ?? null });
    return clone(r);
  }

  /** 补充/更新少量运行字段（不改变状态机；用于风险等级、编队关联、待取消标记等） */
  patch(requestId, fields = {}) {
    const r = this.requests.get(String(requestId ?? ''));
    if (!r) throw new HelpRequestError(`求助请求不存在：${requestId}`, { status: 404, code: 'REQUEST_NOT_FOUND', field: 'requestId' });
    const allowed = ['riskLevel', 'formationId', 'formationIds', 'pendingCancel', 'failureReason', 'cancelReason', 'candidates', 'excluded'];
    for (const k of allowed) if (k in fields) r[k] = fields[k] == null ? null : clone(fields[k]);
    r.updatedAt = nowIso();
    this.#persist();
    return clone(r);
  }

  attachMatch(requestId, { candidates = [], excluded = [] } = {}) {
    const r = this.requests.get(String(requestId ?? ''));
    if (!r) throw new HelpRequestError(`求助请求不存在：${requestId}`, { status: 404, code: 'REQUEST_NOT_FOUND', field: 'requestId' });
    r.candidates = clone(candidates).slice(0, 20);
    r.excluded = clone(excluded).slice(0, 50);
    r.updatedAt = nowIso();
    this.#persist();
    return clone(r);
  }

  cancel(requestId, { by = 'operator', reason = null } = {}) {
    const r = this.get(requestId);
    if (HELP_TERMINAL.has(r.status)) {
      if (r.status === HELP_STATUS.CANCELLED) return r;
      throw new HelpRequestError(`请求已是终态 ${r.status}，不能取消`, { status: 409, code: 'ALREADY_TERMINAL', field: 'requestId' });
    }
    const out = this.transition(requestId, HELP_STATUS.CANCELLED, { by, note: reason || 'cancelled' });
    const stored = this.requests.get(out.requestId);
    stored.cancelReason = reason ? str(reason, 300) : null;
    this.#persist();
    return clone(stored);
  }

  expire(requestId, { now = Date.now(), by = 'system' } = {}) {
    const r = this.get(requestId);
    if (HELP_TERMINAL.has(r.status)) return r;
    return this.transition(requestId, HELP_STATUS.EXPIRED, { by, note: 'expired', failureReason: 'EXPIRED' });
  }

  /** 超时扫描：把过期未结束的请求标记 EXPIRED；返回被处理的请求列表 */
  tickExpired(now = Date.now()) {
    const out = [];
    for (const r of [...this.requests.values()]) {
      if (HELP_TERMINAL.has(r.status)) continue;
      const exp = Date.parse(r.expiresAt || r.deadline);
      if (Number.isFinite(exp) && now >= exp) {
        try { out.push(this.expire(r.requestId, { now })); } catch { /* 状态竞争忽略 */ }
      }
    }
    return out;
  }
}