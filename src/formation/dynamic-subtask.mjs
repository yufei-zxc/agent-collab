/**
 * V2.3 WP-05：动态子任务派发与结果回传
 * - 复用现有 TaskEngine / MCP 通信通道，不新增第二套任务执行器
 * - 服务端派发前权限检查、最小必要上下文、幂等键、唯一 ID
 * - 结构化结果校验 + 父任务负责人验证（不得只凭 COMPLETED 视为可信）
 * - 退回返工、失败、超时、人工接管
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { makeEventEnvelope } from './event-envelope.mjs';

export const SUBTASK_STATUS = Object.freeze({
  DISPATCHED: 'DISPATCHED',
  RUNNING: 'RUNNING',
  RESULT_RECEIVED: 'RESULT_RECEIVED',
  VERIFIED: 'VERIFIED',
  RETURNED: 'RETURNED',
  REWORKED: 'REWORKED',
  NEEDS_ATTENTION: 'NEEDS_ATTENTION',
  FAILED: 'FAILED',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
});
const TERMINAL = new Set([SUBTASK_STATUS.VERIFIED, SUBTASK_STATUS.CANCELLED, SUBTASK_STATUS.REWORKED]);
const IN_FLIGHT = new Set([SUBTASK_STATUS.DISPATCHED, SUBTASK_STATUS.RUNNING]);
// P4-09：失败分支的可重试规则（可重试 = 允许 rework 新建子任务；取消等不可重试）
const RETRYABLE_ERROR_CODES = new Set([
  'SUBTASK_TIMEOUT', 'MEMBER_REPORTED_FAILED', 'MEMBER_NEED_REWORK', 'RESULT_NOT_STRUCTURED', 'RESULT_BAD_STATUS',
  'RESULT_MISSING_SUMMARY', 'RESULT_INCOMPLETE', 'RESULT_ARTIFACT_UNREADABLE', 'RESULT_HASH_MISMATCH', 'RESULT_BLOCKED',
  'RESULT_OWNERSHIP_MISMATCH', 'RESULT_ENVELOPE_MISSING', 'ENGINE_TASK_MISSING', 'NEEDS_ATTENTION', 'MANUAL_TAKEOVER',
]);

export class SubtaskError extends Error {
  constructor(message, { status = 400, code = 'subtask-error', field = null, details = null } = {}) {
    super(message);
    this.name = 'SubtaskError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.details = details;
  }
}

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const nowIso = () => new Date().toISOString();
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const list = (v, maxItems = 20, maxLen = 120) => (Array.isArray(v) ? v.map((x) => str(x, maxLen)).filter(Boolean).slice(0, maxItems) : []);

const TOOL_PERMISSION_MAP = {
  'file-write': 'canWriteFiles',
  'file-read': 'canWriteFiles',
  'local-exec': 'canRunCommands',
  'run-command': 'canRunCommands',
  'call-agents': 'canCallAgents',
  'review': 'canReviewOthers',
};

/**
 * 从引擎输出中提取 JSON 对象。
 * 真实客户端（GUI driver）的产物协议是「把结果写入产物文件 + 末尾追加 `## 回报` 段」，
 * 引擎输出 = 聊天文本 + `---` + 产物文件内容，因此需要先剥离 `## 回报` 段，
 * 再依次尝试整体解析、代码围栏解析与括号配对扫描。
 */
function extractJsonObject(text) {
  let body = String(text ?? '');
  const reportIdx = body.lastIndexOf('## 回报');
  if (reportIdx > 0) body = body.slice(0, reportIdx);
  const trimmed = body.trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* try next */ }
  }
  for (let start = body.indexOf('{'); start >= 0; start = body.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < body.length; i += 1) {
      const ch = body[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(body.slice(start, i + 1));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
          } catch { /* try next start */ }
          break;
        }
      }
    }
  }
  return null;
}

function normalizeStructuredResult(task, engineResult) {
  let out = String(engineResult?.output ?? '');
  let parsed = extractJsonObject(out);
  if (!parsed && engineResult?.resultPath && existsSync(engineResult.resultPath)) {
    try {
      const full = readFileSync(engineResult.resultPath, 'utf8');
      if (full && full !== out) { out = full; parsed = extractJsonObject(full); }
    } catch { /* ignore */ }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const blocked = out.match(/(?:^|\n)\s*BLOCKED\s*[:：]\s*([^\n]+)/);
    if (blocked) {
      return { ok: false, error: { code: 'RESULT_BLOCKED', message: `成员报告阻塞：${blocked[1].trim().slice(0, 200)}` }, parsed: null };
    }
    return { ok: false, error: { code: 'RESULT_NOT_STRUCTURED', message: '子任务结果必须是 JSON 对象（status/summary/artifacts）' }, parsed: null };
  }
  const status = String(parsed.status ?? '').toUpperCase();
  if (!['COMPLETED', 'FAILED', 'NEED_REWORK'].includes(status)) {
    return { ok: false, error: { code: 'RESULT_BAD_STATUS', message: `结果 status 非法：${parsed.status ?? '(空)'}` }, parsed };
  }
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  if (!summary) return { ok: false, error: { code: 'RESULT_MISSING_SUMMARY', message: '结果缺少 summary' }, parsed };
  const artifacts = Array.isArray(parsed.artifacts) ? parsed.artifacts.map((a) => (typeof a === 'string' ? a : a?.path)).filter((a) => typeof a === 'string' && a.trim()) : [];
  return {
    ok: true,
    parsed: {
      status,
      summary: summary.slice(0, 2000),
      artifacts: artifacts.slice(0, 50),
      evidence: parsed.evidence != null ? clone(parsed.evidence) : null,
    },
  };
}

function checkArtifactsExist(artifacts, workspaceRoot) {
  const missing = [];
  for (const a of artifacts ?? []) {
    const p = isAbsolute(a) ? a : join(workspaceRoot, a);
    if (!existsSync(p)) missing.push(a);
  }
  return missing;
}

function resolveArtifactPath(artifact, workspaceRoot) {
  return isAbsolute(artifact) ? artifact : join(workspaceRoot, artifact);
}

/** P4-07：计算产物证据（路径 + 大小 + sha256），失败时返回缺失/不可读证据而不是编造哈希 */
export function collectArtifactEvidence(artifacts, workspaceRoot) {
  const evidence = [];
  const failures = [];
  for (const artifact of artifacts ?? []) {
    const resolvedPath = resolveArtifactPath(artifact, workspaceRoot);
    try {
      if (!existsSync(resolvedPath)) { failures.push({ path: artifact, code: 'RESULT_INCOMPLETE', message: `产物不存在：${artifact}` }); continue; }
      const st = statSync(resolvedPath);
      if (!st.isFile()) { failures.push({ path: artifact, code: 'RESULT_ARTIFACT_UNREADABLE', message: `产物不是普通文件：${artifact}` }); continue; }
      const sha256 = createHash('sha256').update(readFileSync(resolvedPath)).digest('hex');
      evidence.push({ path: artifact, resolvedPath, size: st.size, sha256 });
    } catch (e) {
      failures.push({ path: artifact, code: 'RESULT_ARTIFACT_UNREADABLE', message: `产物不可读：${artifact}（${e?.message ?? e}）` });
    }
  }
  return { ok: failures.length === 0, artifacts: evidence, failures };
}

/** 重新核对 ResultEnvelope 的归属与产物哈希，防止接收后被替换或串到别的子任务 */
export function verifyResultEnvelope(envelope, expected, workspaceRoot) {
  if (!envelope || typeof envelope !== 'object') {
    return { ok: false, error: { code: 'RESULT_ENVELOPE_MISSING', message: '缺少 ResultEnvelope，需人工处理' } };
  }
  const bindings = [['taskId', expected.taskId], ['subtaskId', expected.subtaskId], ['assigneeId', expected.assigneeId]];
  for (const [key, want] of bindings) {
    if (want != null && envelope[key] !== want) {
      return { ok: false, error: { code: 'RESULT_OWNERSHIP_MISMATCH', message: `结果归属校验失败：${key} 期望 ${want}，实际 ${envelope[key] ?? '(空)'}`, field: key } };
    }
  }
  if (expected.attemptId != null && envelope.attemptId !== expected.attemptId) {
    return { ok: false, error: { code: 'RESULT_OWNERSHIP_MISMATCH', message: `结果归属校验失败：attemptId 期望 ${expected.attemptId}，实际 ${envelope.attemptId ?? '(空)'}`, field: 'attemptId' } };
  }
  const artifacts = Array.isArray(envelope.artifacts) ? envelope.artifacts : [];
  for (const a of artifacts) {
    const resolvedPath = resolveArtifactPath(String(a.path ?? ''), workspaceRoot);
    if (!a.path || !existsSync(resolvedPath)) {
      return { ok: false, error: { code: 'RESULT_INCOMPLETE', message: `产物缺失：${a.path ?? '(空)'}`, missing: [a.path] } };
    }
    try {
      const st = statSync(resolvedPath);
      if (!st.isFile()) return { ok: false, error: { code: 'RESULT_ARTIFACT_UNREADABLE', message: `产物不是普通文件：${a.path}` } };
      const actual = createHash('sha256').update(readFileSync(resolvedPath)).digest('hex');
      if (actual !== a.sha256) {
        return { ok: false, error: { code: 'RESULT_HASH_MISMATCH', message: `产物哈希不一致：${a.path}`, path: a.path, expected: a.sha256, actual } };
      }
    } catch (e) {
      return { ok: false, error: { code: 'RESULT_ARTIFACT_UNREADABLE', message: `产物不可读：${a.path}（${e?.message ?? e}）` } };
    }
  }
  return { ok: true };
}

export class SubtaskManager {
  constructor(opts = {}) {
    if (!opts.path) throw new Error('SubtaskManager 需要 path');
    if (!opts.engine) throw new Error('SubtaskManager 需要 engine（TaskEngine）');
    this.path = opts.path;
    this.auditPath = opts.auditPath ?? opts.path.replace(/\.json$/i, '.jsonl');
    this.engine = opts.engine;
    this.workspaceRoot = opts.workspaceRoot ?? process.cwd();
    this.defaultTimeoutMs = Math.max(1000, Number(opts.defaultTimeoutMs) || 5 * 60 * 1000);
    this.maxReworks = Math.max(0, Number(opts.maxReworks) || 3);
    this.maxBudgetUnitsPerSubtask = Math.max(1, Number(opts.budgetUnitsPerSubtask) || 1);
    /** @type {Map<string, object>} */
    this.subtasks = new Map();
    this.#load();
  }

  #load() {
    try {
      if (!existsSync(this.path)) return;
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      for (const s of raw.subtasks ?? []) if (s?.subtaskId) this.subtasks.set(s.subtaskId, s);
    } catch { /* ignore */ }
  }

  #persist() {
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: nowIso(), subtasks: [...this.subtasks.values()] }, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  #audit(event) {
    try {
      const dir = dirname(this.auditPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const sid = event.subtaskId ?? event.newSubtaskId ?? event.oldSubtaskId ?? null;
      const s = sid ? this.subtasks.get(String(sid)) : null;
      const oldSub = event.oldSubtaskId ? this.subtasks.get(String(event.oldSubtaskId)) : null;
      const parentTaskId = event.parentTaskId ?? s?.parentTaskId ?? oldSub?.parentTaskId ?? null;
      const fields = {
        scope: 'dynamic-subtask',
        ...event,
        parentTaskId,
        taskId: event.taskId ?? parentTaskId ?? null,
        traceId: event.traceId ?? parentTaskId ?? null,
        actor: event.actor ?? event.by ?? 'system',
        aggregateType: event.aggregateType ?? 'dynamic_subtask',
        aggregateId: event.aggregateId ?? sid ?? event.formationId ?? null,
      };
      appendFileSync(this.auditPath, JSON.stringify(makeEventEnvelope(event.action ?? 'subtask.event', fields)) + '\n', 'utf8');
    } catch { /* ignore */ }
  }

  /** P1-3：把动态子任务结构化结果校验结果回写为引擎任务的质量证据 formatValid（真实机器数据源） */
  #recordFormatEvidence(engineTaskId, valid) {
    try {
      if (!engineTaskId || typeof this.engine?.recordQualityEvidence !== 'function') return;
      const cur = typeof this.engine.get === 'function' ? this.engine.get(engineTaskId) : null;
      if (cur?.result?.meta?.formatValid === valid) return;
      this.engine.recordQualityEvidence(engineTaskId, { formatValid: valid === true }, {
        by: 'system:dynamic',
        source: valid === true ? 'dynamic-subtask:structured-result-valid' : 'dynamic-subtask:structured-result-invalid',
      });
    } catch { /* 质量证据回写失败不影响子任务主流程 */ }
  }

  get(subtaskId) {
    const s = this.subtasks.get(String(subtaskId ?? ''));
    if (!s) throw new SubtaskError(`子任务不存在：${subtaskId}`, { status: 404, code: 'SUBTASK_NOT_FOUND', field: 'subtaskId' });
    return clone(s);
  }

  list(filter = {}) {
    const out = [];
    for (const s of this.subtasks.values()) {
      if (filter.formationId && s.formationId !== filter.formationId) continue;
      if (filter.parentTaskId && s.parentTaskId !== filter.parentTaskId) continue;
      if (filter.assigneeId && s.assigneeId !== filter.assigneeId) continue;
      if (filter.status && s.status !== filter.status) continue;
      if (filter.active === true && !IN_FLIGHT.has(s.status) && s.status !== SUBTASK_STATUS.RESULT_RECEIVED && s.status !== SUBTASK_STATUS.RETURNED && s.status !== SUBTASK_STATUS.NEEDS_ATTENTION) continue;
      out.push(clone(s));
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return out;
  }

  #checkPermission(formation, member, { allowedTools, objective }) {
    const caps = member.capabilitiesSnapshot ?? member.snapshot?.capabilities ?? {};
    const perms = member.temporaryPermissions ?? {};
    for (const tool of allowedTools) {
      const lv = typeof caps[tool] === 'number' ? caps[tool] : 0;
      if (!(lv > 0)) {
        throw new SubtaskError(`服务端权限检查失败：成员 ${member.memberId} 不具备工具能力 ${tool}`, { status: 403, code: 'SUBTASK_PERMISSION_DENIED', field: 'allowedTools', details: { tool } });
      }
      const permKey = TOOL_PERMISSION_MAP[tool];
      if (permKey && perms[permKey] === false) {
        throw new SubtaskError(`服务端权限检查失败：临时角色 ${member.tempRole} 未被授予 ${permKey}（工具 ${tool}）`, { status: 403, code: 'SUBTASK_PERMISSION_DENIED', field: 'allowedTools', details: { tool, permKey } });
      }
    }
    if (typeof objective !== 'string' || !objective.trim()) throw new SubtaskError('objective 必填', { field: 'objective', code: 'MISSING_OBJECTIVE' });
  }

  /**
   * 派发子任务：服务端检查 → 最小上下文 → engine.ask（幂等键唯一，防重复派发副作用）
   * opts: { formation, chain?: string[], budgetUnits?: number, now?: number }
   */
  dispatch(input = {}, opts = {}) {
    const formation = opts.formation;
    if (!formation?.formationId) throw new SubtaskError('dispatch 需要 formation', { status: 500, code: 'MISSING_FORMATION_CONTEXT' });
    if (formation.status === 'PAUSED') throw new SubtaskError('动态编队已暂停，不能派发新子任务', { status: 409, code: 'FORMATION_PAUSED', field: 'formationId' });
    if (formation.status !== 'ACTIVE') throw new SubtaskError(`动态编队状态 ${formation.status}，不能派发子任务`, { status: 409, code: 'FORMATION_NOT_ACTIVE', field: 'formationId' });
    const assigneeId = str(input.assigneeId, 120);
    const member = formation.members.find((m) => m.memberId === assigneeId);
    if (!member) throw new SubtaskError(`成员 ${assigneeId || '(空)'} 不在动态编队 ${formation.formationId} 中`, { status: 403, code: 'SUBTASK_ASSIGNEE_NOT_IN_FORMATION', field: 'assigneeId' });
    if (member.revokedAt) throw new SubtaskError('该成员的临时授权已撤销，不能派发', { status: 403, code: 'TEMP_PERMISSION_REVOKED', field: 'assigneeId' });
    const objective = str(input.objective, 2000);
    if (!objective) throw new SubtaskError('objective（子任务目标）必填', { field: 'objective', code: 'MISSING_OBJECTIVE' });
    const expectedOutput = str(input.expectedOutput, 1000);
    if (!expectedOutput) throw new SubtaskError('expectedOutput（预期输出）必填', { field: 'expectedOutput', code: 'MISSING_EXPECTED_OUTPUT' });
    const inputRefs = list(input.inputRefs, 20, 300);
    const allowedTools = list(input.allowedTools, 10, 60).map((x) => x.toLowerCase());
    const forbiddenActions = list(input.forbiddenActions, 20, 200);
    // 循环求助：被派发者已在请求链中则拒绝
    const chain = (opts.chain ?? []).map(String);
    if (chain.includes(assigneeId)) {
      throw new SubtaskError(`循环求助拦截：成员 ${assigneeId} 已在请求链（${chain.join(' → ')}）中`, { status: 409, code: 'HELP_CYCLE', field: 'assigneeId' });
    }
    this.#checkPermission(formation, member, { allowedTools, objective });

    const atIso = nowIso();
    const now = Number(opts.now) || Date.now();
    const explicitKey = str(input.idempotencyKey, 200);
    const autoKey = createHash('sha256').update(`${formation.formationId}|${formation.parentTaskId}|${assigneeId}|${objective}|${expectedOutput}`).digest('hex').slice(0, 24);
    const idempotencyKey = explicitKey || `auto:${autoKey}`;
    const existing = [...this.subtasks.values()].find((s) => s.idempotencyKey === idempotencyKey);
    if (existing) {
      this.#audit({ action: 'subtask.dispatch.deduplicated', subtaskId: existing.subtaskId, formationId: existing.formationId, idempotencyKey });
      return { subtask: clone(existing), deduplicated: true };
    }
    const deadlineMs = input.deadline != null
      ? Date.parse(String(input.deadline))
      : now + (Number(input.timeoutMs) > 0 ? Math.min(Number(input.timeoutMs), 60 * 60 * 1000) : this.defaultTimeoutMs);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= now) throw new SubtaskError('子任务期限无效或已过期', { code: 'BAD_DEADLINE', field: 'deadline' });

    // 最小必要上下文：只含目标/输入引用/预期输出/工具边界，不传播父任务完整 prompt/历史/凭据
    const minimalContext = {
      subtaskId: null, // filled below before engine.ask? keep separate
      formationId: formation.formationId,
      parentTaskId: formation.parentTaskId,
      objective, inputRefs, expectedOutput,
      allowedTools, forbiddenActions,
      resultSchema: { status: 'COMPLETED | FAILED | NEED_REWORK', summary: '非空摘要（任务要求的正文/结论写在这里）', artifacts: ['实际产物文件绝对路径（没有则空数组）'], evidence: '可选证据' },
      instruction: '只完成上述子任务，不要读取未提供的上下文或凭据；产物文件的内容必须按 resultSchema 返回一个 JSON 对象（summary 中写结论/正文，artifacts 填实际产物路径），不要只写说明文。',
    };
    const subtaskId = `ds-${now.toString(36)}-${randomUUID().slice(0, 6)}`;
    minimalContext.subtaskId = subtaskId;
    const prompt = [
      `【V2.3 动态子任务】${objective}`,
      `预期输出：${expectedOutput}`,
      inputRefs.length ? `输入引用：${inputRefs.join('、')}` : '输入引用：无（仅本子任务说明）',
      allowedTools.length ? `允许工具：${allowedTools.join('、')}` : '允许工具：无（仅文本回答，不得调用工具）',
      forbiddenActions.length ? `禁止操作：${forbiddenActions.join('；')}` : '禁止操作：不得访问无关文件/凭据',
      '【产物文件内容格式（强约束）】',
      '- 驱动要求你把结果写入产物文件；该文件的内容必须是一个可解析的 JSON 对象，不要写 Markdown 标题、代码围栏或额外说明文字。',
      '- JSON 结构：{"status":"COMPLETED|FAILED|NEED_REWORK","summary":"<非空摘要；任务要求的正文/结论写在这里>","artifacts":["<实际产出的文件绝对路径，没有则为空数组>"],"evidence":{<可选证据>}}',
      '- status 只能是 COMPLETED / FAILED / NEED_REWORK；summary 必须非空；artifacts 必须是数组（没有产物就填 []）。',
      '- 若驱动在文件末尾追加 `## 回报` 段，可照常保留；但 JSON 对象本身必须完整（从 { 开始到 } 结束）且可被 JSON.parse 解析。',
      '- 无法完成时把 status 设为 FAILED 并在 summary 说明原因；不要用纯文本说明代替 JSON。',
    ].join('\n');
    const permissionSnapshot = {
      capturedAt: atIso,
      memberId: member.memberId,
      memberName: member.name ?? member.memberId,
      roleId: `dynamic:${member.tempRole}`,
      roleName: `临时角色（${member.tempRole}）`,
      capabilities: { ...(member.capabilitiesSnapshot ?? {}) },
      allowedRoles: null,
      permissions: { ...(member.temporaryPermissions ?? {}) },
    };
    const timeoutMs = Math.max(1000, Math.min(deadlineMs - now, 60 * 60 * 1000));
    let res;
    try {
      res = this.engine.ask({
        idempotencyKey: `v23-subtask:${subtaskId}`,
        requesterId: formation.ownerId || 'dynamic-collab',
        targetMemberId: assigneeId,
        targetRoleId: `dynamic:${member.tempRole}`,
        title: `动态子任务：${objective.slice(0, 60)}`,
        prompt,
        context: JSON.stringify(minimalContext),
        traceId: formation.parentTaskId,
        timeoutMs,
        permissionSnapshot,
      });
    } catch (e) {
      throw new SubtaskError(`子任务派发失败：${e?.message ?? e}`, { status: e?.status ?? 502, code: e?.code ?? 'SUBTASK_DISPATCH_FAILED', field: 'subtask' });
    }
    const engineTaskId = res.task?.taskId ?? null;
    const engineAttemptId = res.task?.currentAttemptId ?? null;
    const subtask = {
      subtaskId,
      parentTaskId: formation.parentTaskId,
      formationId: formation.formationId,
      assigneeId,
      tempRole: member.tempRole,
      objective,
      inputRefs,
      expectedOutput,
      allowedTools,
      forbiddenActions,
      status: SUBTASK_STATUS.DISPATCHED,
      idempotencyKey,
      engineTaskId,
      engineAttemptId,
      attempts: 1,
      reworkOf: input.reworkOf ?? null,
      createdAt: atIso,
      updatedAt: atIso,
      startedAt: null,
      finishedAt: null,
      deadline: new Date(deadlineMs).toISOString(),
      resultRef: null,
      result: null,
      resultEnvelope: null,
      verification: null,
      error: null,
      history: [{ at: atIso, from: null, to: SUBTASK_STATUS.DISPATCHED, by: 'system', note: `engineTaskId=${engineTaskId}` }],
    };
    this.subtasks.set(subtaskId, subtask);
    this.#persist();
    this.#audit({ action: 'subtask.dispatch', subtaskId, formationId: formation.formationId, parentTaskId: formation.parentTaskId, assigneeId, engineTaskId, idempotencyKey, allowedTools, reworkOf: subtask.reworkOf });
    return { subtask: clone(subtask), deduplicated: false };
  }

  #transition(s, to, { by = 'system', note = null, error = undefined } = {}) {
    const at = nowIso();
    const from = s.status;
    s.status = to;
    s.updatedAt = at;
    if (IN_FLIGHT.has(to) && !s.startedAt) s.startedAt = at;
    if ([SUBTASK_STATUS.VERIFIED, SUBTASK_STATUS.CANCELLED, SUBTASK_STATUS.FAILED, SUBTASK_STATUS.TIMEOUT, SUBTASK_STATUS.RETURNED, SUBTASK_STATUS.REWORKED, SUBTASK_STATUS.NEEDS_ATTENTION].includes(to)) s.finishedAt = at;
    if (error !== undefined) s.error = error && typeof error === 'object' && error.code && error.retryable === undefined
      ? { ...error, retryable: RETRYABLE_ERROR_CODES.has(String(error.code)) }
      : error;
    s.history = s.history ?? [];
    s.history.push({ at, from, to, by: str(by, 120), note: note ? str(note, 300) : null });
    this.#persist();
    this.#audit({ action: 'subtask.transition', subtaskId: s.subtaskId, formationId: s.formationId, from, to, by: str(by, 120), note: note ? str(note, 300) : null, error: s.error?.code ?? null });
    return clone(s);
  }

  /** 从引擎同步子任务状态；返回最新子任务 */
  syncFromEngine(subtaskId) {
    const s = this.subtasks.get(String(subtaskId ?? ''));
    if (!s) throw new SubtaskError(`子任务不存在：${subtaskId}`, { status: 404, code: 'SUBTASK_NOT_FOUND', field: 'subtaskId' });
    if (!s.engineTaskId) return clone(s);
    if ([SUBTASK_STATUS.VERIFIED, SUBTASK_STATUS.RETURNED, SUBTASK_STATUS.REWORKED, SUBTASK_STATUS.FAILED, SUBTASK_STATUS.TIMEOUT, SUBTASK_STATUS.CANCELLED, SUBTASK_STATUS.NEEDS_ATTENTION].includes(s.status)) return clone(s);
    let task;
    try { task = this.engine.get(s.engineTaskId); } catch { task = null; }
    if (!task) {
      if (IN_FLIGHT.has(s.status)) this.#transition(s, SUBTASK_STATUS.NEEDS_ATTENTION, { by: 'system', note: 'engine task missing after restart', error: { code: 'ENGINE_TASK_MISSING', message: '服务重启后找不到对应引擎任务，需人工处理' } });
      return clone(s);
    }
    if (task.taskId !== s.engineTaskId) {
      return this.#transition(s, SUBTASK_STATUS.NEEDS_ATTENTION, { by: 'system', note: 'engine task ownership mismatch', error: { code: 'RESULT_OWNERSHIP_MISMATCH', message: `引擎任务归属不匹配：期望 ${s.engineTaskId}，实际 ${task.taskId}` } });
    }
    const latestAttemptId = task.result?.attemptId ?? task.currentAttemptId ?? s.engineAttemptId ?? null;
    if (latestAttemptId && latestAttemptId !== s.engineAttemptId) {
      s.engineAttemptId = latestAttemptId;
      s.updatedAt = nowIso();
      this.#persist();
    }
    if (task.status === 'queued' || task.status === 'waiting_approval') {
      if (s.status !== SUBTASK_STATUS.DISPATCHED) this.#transition(s, SUBTASK_STATUS.DISPATCHED, { by: 'engine', note: `engine=${task.status}` });
      return clone(s);
    }
    if (task.status === 'running') {
      if (s.status !== SUBTASK_STATUS.RUNNING) this.#transition(s, SUBTASK_STATUS.RUNNING, { by: 'engine', note: 'engine=running' });
      return clone(s);
    }
    if (task.status === 'cancelled') {
      return this.#transition(s, SUBTASK_STATUS.CANCELLED, { by: 'engine', note: 'engine=cancelled', error: task.error ?? { code: 'CANCELLED', message: '子任务已取消' } });
    }
    if (task.status === 'timeout') {
      return this.#transition(s, SUBTASK_STATUS.TIMEOUT, { by: 'engine', note: 'engine=timeout', error: task.error ?? { code: 'TIMEOUT', message: '子任务超时' } });
    }
    if (task.status === 'failed') {
      return this.#transition(s, SUBTASK_STATUS.FAILED, { by: 'engine', note: 'engine=failed', error: task.error ?? { code: 'FAILED', message: '子任务执行失败' } });
    }
    if (task.status === 'succeeded') {
      let engineResult;
      try { engineResult = this.engine.getResult(s.engineTaskId, { limit: 20000 }); } catch { engineResult = { output: '' }; }
      const parsed = normalizeStructuredResult(task, engineResult);
      if (!parsed.ok) {
        if (parsed.error?.code !== 'RESULT_BLOCKED') this.#recordFormatEvidence(s.engineTaskId, false);
        return this.#transition(s, SUBTASK_STATUS.NEEDS_ATTENTION, { by: 'system', note: 'invalid structured result', error: parsed.error });
      }
      this.#recordFormatEvidence(s.engineTaskId, true);
      const artifacts = parsed.parsed.artifacts ?? [];
      const evidence = collectArtifactEvidence(artifacts, this.workspaceRoot);
      if (!evidence.ok) {
        const first = evidence.failures[0] ?? { code: 'RESULT_INCOMPLETE', message: '产物缺失' };
        return this.#transition(s, SUBTASK_STATUS.NEEDS_ATTENTION, {
          by: 'system', note: 'artifact missing or unreadable',
          error: { code: first.code, message: first.message, missing: evidence.failures.filter((f) => f.code === 'RESULT_INCOMPLETE').map((f) => f.path), failures: evidence.failures },
        });
      }
      const attemptId = task.result?.attemptId ?? task.currentAttemptId ?? s.engineAttemptId ?? null;
      if (attemptId && attemptId !== s.engineAttemptId) {
        s.engineAttemptId = attemptId;
        s.updatedAt = nowIso();
      }
      const resultEnvelope = {
        schemaVersion: 1,
        taskId: s.engineTaskId,
        subtaskId: s.subtaskId,
        attemptId,
        assigneeId: s.assigneeId,
        status: parsed.parsed.status,
        summary: parsed.parsed.summary,
        structuredResult: clone(parsed.parsed),
        artifacts: evidence.artifacts,
        evidence: parsed.parsed.evidence != null ? clone(parsed.parsed.evidence) : null,
        generatedAt: nowIso(),
      };
      s.result = parsed.parsed;
      s.resultEnvelope = resultEnvelope;
      s.resultRef = JSON.stringify({ engineTaskId: s.engineTaskId, attemptId, summary: parsed.parsed.summary.slice(0, 300), artifacts: evidence.artifacts });
      s.updatedAt = nowIso();
      this.#persist();
      this.#audit({ action: 'subtask.result', subtaskId: s.subtaskId, formationId: s.formationId, engineTaskId: s.engineTaskId, attemptId, resultStatus: parsed.parsed.status, artifacts: evidence.artifacts });
      if (parsed.parsed.status === 'FAILED') {
        return this.#transition(s, SUBTASK_STATUS.FAILED, { by: 'member', note: 'member reported FAILED', error: { code: 'MEMBER_REPORTED_FAILED', message: parsed.parsed.summary } });
      }
      if (parsed.parsed.status === 'NEED_REWORK') {
        return this.#transition(s, SUBTASK_STATUS.RETURNED, { by: 'member', note: 'member requested rework', error: { code: 'MEMBER_NEED_REWORK', message: parsed.parsed.summary } });
      }
      return this.#transition(s, SUBTASK_STATUS.RESULT_RECEIVED, { by: 'engine', note: 'structured result received' });
    }
    return clone(s);
  }

  /** 父任务负责人验证结果：accepted=true → VERIFIED；false → RETURNED（可 rework）；禁止被派发者自审 */
  verifyResult(subtaskId, { accepted, by, reason = null, evidence = null } = {}) {
    const s = this.subtasks.get(String(subtaskId ?? ''));
    if (!s) throw new SubtaskError(`子任务不存在：${subtaskId}`, { status: 404, code: 'SUBTASK_NOT_FOUND', field: 'subtaskId' });
    const verifier = str(by, 120);
    if (!verifier) throw new SubtaskError('验证人 by 必填', { code: 'MISSING_VERIFIER', field: 'by' });
    if (verifier === s.assigneeId) throw new SubtaskError('子任务执行者不能验证自己的结果', { status: 403, code: 'SELF_VERIFY_FORBIDDEN', field: 'by' });
    if (s.status !== SUBTASK_STATUS.RESULT_RECEIVED) {
      throw new SubtaskError(`只有 RESULT_RECEIVED 状态可验证（当前 ${s.status}）`, { status: 409, code: 'SUBTASK_NOT_VERIFIABLE', field: 'subtaskId' });
    }
    // P4-07：验收前再次机器校验结果归属与产物哈希；失败进入 NEEDS_ATTENTION，不能放行成 VERIFIED
    const integrity = verifyResultEnvelope(s.resultEnvelope, {
      taskId: s.engineTaskId, subtaskId: s.subtaskId, attemptId: s.engineAttemptId, assigneeId: s.assigneeId,
    }, this.workspaceRoot);
    if (!integrity.ok) {
      const err = integrity.error;
      this.#transition(s, SUBTASK_STATUS.NEEDS_ATTENTION, { by: 'system', note: 'result envelope integrity failed', error: err });
      throw new SubtaskError(err.message, { status: 409, code: err.code, field: err.field ?? 'resultEnvelope', details: err });
    }
    const at = nowIso();
    s.verification = { by: verifier, accepted: Boolean(accepted), reason: reason ? str(reason, 300) : null, evidence: evidence != null ? clone(evidence) : null, at };
    this.#persist();
    this.#audit({ action: 'subtask.verify', subtaskId, formationId: s.formationId, by: verifier, accepted: Boolean(accepted), reason: s.verification.reason });
    return this.#transition(s, accepted ? SUBTASK_STATUS.VERIFIED : SUBTASK_STATUS.RETURNED, { by: verifier, note: accepted ? 'verified' : `returned: ${reason ?? ''}`.trim() });
  }

  rework(subtaskId, { by, reason = null, objective = null, expectedOutput = null, idempotencyKey = null, timeoutMs = null, formation = null, chain = [] } = {}) {
    const old = this.subtasks.get(String(subtaskId ?? ''));
    if (!old) throw new SubtaskError(`子任务不存在：${subtaskId}`, { status: 404, code: 'SUBTASK_NOT_FOUND', field: 'subtaskId' });
    if (old.status === SUBTASK_STATUS.REWORKED) {
      const child = [...this.subtasks.values()].find((x) => x.reworkOf === old.subtaskId && (!idempotencyKey || x.idempotencyKey === idempotencyKey));
      if (child) return { subtask: clone(child), deduplicated: true };
    }
    if (![SUBTASK_STATUS.RETURNED, SUBTASK_STATUS.FAILED, SUBTASK_STATUS.TIMEOUT, SUBTASK_STATUS.NEEDS_ATTENTION].includes(old.status)) {
      throw new SubtaskError(`当前状态 ${old.status} 不允许退回返工`, { status: 409, code: 'SUBTASK_NOT_RETURNABLE', field: 'subtaskId' });
    }
    const priorAttempts = [...this.subtasks.values()].filter((x) => x.subtaskId === old.subtaskId || x.reworkOf === old.subtaskId).length;
    if (priorAttempts > this.maxReworks) {
      throw new SubtaskError(`返工次数超限（上限 ${this.maxReworks}）`, { status: 409, code: 'REWORK_LIMIT_EXCEEDED', field: 'subtaskId' });
    }
    if (!formation) throw new SubtaskError('rework 需要 formation', { status: 500, code: 'MISSING_FORMATION_CONTEXT' });
    const newObjective = objective ? `${objective}` : `${old.objective}\n【返工要求】${reason || '按上一轮反馈修正'}`;
    // 返工必须获得新的执行时限：旧子任务可能已过期（NEEDS_ATTENTION/TIMEOUT），
    // 若沿用旧 deadline 会只剩 1s，导致返工任务秒超时；旧时限过短时回退到默认子任务时限。
    const oldDuration = Date.parse(old.deadline) - Date.parse(old.createdAt);
    const inherited = Number.isFinite(oldDuration) && oldDuration > 0 ? oldDuration : 0;
    const freshTimeoutMs = Number(timeoutMs) > 0
      ? Math.min(Number(timeoutMs), 60 * 60 * 1000)
      : Math.min(Math.max(inherited, this.defaultTimeoutMs), 60 * 60 * 1000);
    const out = this.dispatch({
      formationId: formation.formationId,
      assigneeId: old.assigneeId,
      objective: newObjective,
      inputRefs: old.inputRefs,
      expectedOutput: expectedOutput || old.expectedOutput,
      allowedTools: old.allowedTools,
      forbiddenActions: old.forbiddenActions,
      idempotencyKey: idempotencyKey || undefined,
      reworkOf: old.subtaskId,
      timeoutMs: freshTimeoutMs,
    }, { formation, chain });
    if (!out.deduplicated) {
      // 旧子任务被新返工子任务取代：转 REWORKED 退出 active 集合，否则 complete() 会永远报 SUBTASKS_ACTIVE
      this.#transition(old, SUBTASK_STATUS.REWORKED, { by: str(by, 120) || 'system', note: `reworked into ${out.subtask.subtaskId}` });
    }
    this.#audit({ action: 'subtask.rework', oldSubtaskId: old.subtaskId, newSubtaskId: out.subtask.subtaskId, by: str(by, 120), reason: reason ? str(reason, 300) : null });
    return out;
  }

  takeOver(subtaskId, { by = 'operator', reason = null } = {}) {
    const s = this.subtasks.get(String(subtaskId ?? ''));
    if (!s) throw new SubtaskError(`子任务不存在：${subtaskId}`, { status: 404, code: 'SUBTASK_NOT_FOUND', field: 'subtaskId' });
    if (TERMINAL.has(s.status)) throw new SubtaskError(`子任务已终态 ${s.status}`, { status: 409, code: 'SUBTASK_ALREADY_TERMINAL', field: 'subtaskId' });
    return this.#transition(s, SUBTASK_STATUS.NEEDS_ATTENTION, { by, note: reason ? `manual takeover: ${reason}` : 'manual takeover', error: { code: 'MANUAL_TAKEOVER', message: reason || '人工接管' } });
  }

  cancelForFormation(formationId, { by = 'system', reason = 'formation ended', inFlight = 'cancel' } = {}) {
    const affected = [];
    for (const s of this.subtasks.values()) {
      if (s.formationId !== formationId) continue;
      if (!IN_FLIGHT.has(s.status)) continue;
      if (inFlight === 'wait') { affected.push({ subtaskId: s.subtaskId, action: 'wait' }); continue; }
      if (s.engineTaskId) { try { this.engine.cancel(s.engineTaskId, { by, note: reason }); } catch { /* 可能已终态 */ } }
      // P2-09：立即把在途子任务落入终态 CANCELLED，不等下一次 tick，避免父任务取消后仍留活动子任务。
      this.#transition(s, SUBTASK_STATUS.CANCELLED, { by, note: reason, error: { code: 'CANCELLED', message: reason } });
      affected.push({ subtaskId: s.subtaskId, action: 'cancel' });
    }
    return affected;
  }

  /** 期限扫描 + 引擎状态同步；返回 {synced, timedOut} */
  tick({ now = Date.now() } = {}) {
    const synced = [];
    const timedOut = [];
    for (const s of [...this.subtasks.values()]) {
      if (!IN_FLIGHT.has(s.status) && s.status !== SUBTASK_STATUS.RESULT_RECEIVED) continue;
      if (s.status === SUBTASK_STATUS.RESULT_RECEIVED) continue;
      let cur;
      try { cur = this.syncFromEngine(s.subtaskId); } catch { cur = this.get(s.subtaskId); }
      synced.push({ subtaskId: cur.subtaskId, status: cur.status });
      if (IN_FLIGHT.has(cur.status) && Date.parse(cur.deadline) <= now) {
        if (cur.engineTaskId) { try { this.engine.cancel(cur.engineTaskId, { by: 'system', note: 'subtask deadline exceeded' }); } catch { /* ignore */ } }
        const stored = this.subtasks.get(cur.subtaskId);
        timedOut.push(this.#transition(stored, SUBTASK_STATUS.TIMEOUT, { by: 'system', note: 'deadline exceeded', error: { code: 'SUBTASK_TIMEOUT', message: '子任务超过期限，已终止并转人工/返工处理' } }));
      }
    }
    return { synced, timedOut };
  }

  activeCount(formationId) {
    return [...this.subtasks.values()].filter((s) => s.formationId === formationId && (IN_FLIGHT.has(s.status) || s.status === SUBTASK_STATUS.RESULT_RECEIVED)).length;
  }

  /** 仅统计在途（DISPATCHED/RUNNING）子任务数；formationIds 可为字符串或数组 */
  inFlightCount(formationIds) {
    const set = new Set((Array.isArray(formationIds) ? formationIds : [formationIds]).map(String));
    return [...this.subtasks.values()].filter((s) => set.has(s.formationId) && IN_FLIGHT.has(s.status)).length;
  }

  markInterruptedNeedsAttention({ by = 'system' } = {}) {
    const marked = [];
    for (const s of this.subtasks.values()) {
      if (!IN_FLIGHT.has(s.status)) continue;
      let task = null;
      try { task = s.engineTaskId ? this.engine.get(s.engineTaskId) : null; } catch { task = null; }
      // P4-10：queued / waiting_approval 的引擎任务仍会被 TaskEngine 恢复调度，子任务保持 DISPATCHED，不误标人工
      if (task && ['queued', 'waiting_approval'].includes(task.status)) continue;
      // 已成功的引擎任务直接补同步结果，避免把可对账的成功结果标成人工
      if (task && task.status === 'succeeded') {
        try { marked.push(this.syncFromEngine(s.subtaskId)); continue; } catch { /* 落到人工处理 */ }
      }
      marked.push(this.#transition(s, SUBTASK_STATUS.NEEDS_ATTENTION, { by, note: 'service restart recovery: in-flight subtask needs attention', error: { code: 'NEEDS_ATTENTION', message: '服务重启时子任务仍在途，无法确认结果，已标记人工处理' } }));
    }
    return marked;
  }
}