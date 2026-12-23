/**
 * 核心二统一发言桥：把会议室回合调度接到共享底座的 invokeAgent + ResourceLockManager + EventBus。
 *
 * 设计约束：
 *  - 不新建第二套派单或锁实现：直接复用 src/core/invoke.mjs；
 *  - 不引入具体厂商假设：仅依赖驱动统一接口与可选 resourceKey 配置；
 *  - 超时或未确认停止（unknown）绝不盲目重试，直接上抛交由 RoomRunner 留痕并跳过该席，避免卡死整场会议。
 */
import { invokeAgent } from '../core/invoke.mjs';
import { lastActionObject, parseAction } from './prompt.mjs';
import { validateActionShape } from './taskAgent.mjs';

const PLACEHOLDER_CONTENT = '你的发言';

function extractAction(text, mode) {
  const raw = String(text ?? '');
  if (mode === 'inline') {
    const last = lastActionObject(raw);
    if (last?.ok) return { ok: true, action: last.action };
  }
  try {
    return { ok: true, action: parseAction(raw) };
  } catch {
    const fallback = lastActionObject(raw);
    if (fallback?.ok) return { ok: true, action: fallback.action };
    return { ok: false, error: '输出里没有合法动作 JSON' };
  }
}

export class InvokeRoomAgent {
  constructor({
    id,
    driver,
    driverId = null,
    ruleset = null,
    sessionsRoot = null,
    locks = null,
    resourceKey = null,
    eventBus = null,
    mode = 'task',
    timeoutMs = 90_000,
    pollIntervalMs = 40,
    maxAttempts = 2,
    conversationRef = null,
    ledger = null,
    now = () => Date.now(),
  }) {
    if (!id) throw new Error('InvokeRoomAgent 需要 id');
    this.id = id;
    this.driver = driver ?? null;
    this.driverId = driverId ?? driver?.id ?? id;
    this.ruleset = ruleset;
    this.sessionsRoot = sessionsRoot;
    this.locks = locks;
    this.resourceKey = resourceKey;
    this.eventBus = eventBus;
    this.mode = mode === 'inline' ? 'inline' : 'task';
    this.timeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 90_000;
    this.pollIntervalMs = Math.max(20, Number(pollIntervalMs) || 40);
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 2);
    this.conversationRef = conversationRef;
    this.ledger = ledger;
    this.now = now;
  }

  async act({ prompt, view, pending }) {
    const roomId = String(view?.room?.id ?? 'room');
    const round = Number(view?.room?.round ?? 0);
    const actorId = String(pending?.actorId ?? this.id);
    const allowed = pending?.allowedActions ?? [];
    let lastError = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const retryNote = lastError ? `\n\n【上次失败】${lastError}\n只输出一个合法 JSON 对象，不要解释。` : '';
      const contract = this.mode === 'task' && allowed.length
        ? `\n只输出一个 JSON 对象（允许动作：${allowed.join(' / ')}），不要解释或附加闲聊。`
        : '';
      const fullPrompt = `${prompt}${contract}${retryNote}`;
      const taskId = `room-${roomId}-r${round}-${actorId}-a${attempt}`;

      const res = await invokeAgent(
        this.driver,
        {
          agentId: this.driverId,
          taskId,
          title: `会议室 ${roomId} 第 ${round} 轮 ${actorId}`,
          prompt: fullPrompt,
          timeoutMs: this.timeoutMs,
          mode: this.mode,
          conversationRef: this.conversationRef,
        },
        {
          sessionsRoot: this.sessionsRoot,
          sessionId: `room-${roomId}`,
          resourceKey: this.resourceKey,
          locks: this.locks,
          pollIntervalMs: this.pollIntervalMs,
          events: this.eventBus,
        },
      );

      if (res.status === 'timeout') {
        lastError = res.error?.message ?? '调用超时';
        this.#record({ view, pending, taskId, attempt, accepted: false, error: lastError, actionType: null });
        const err = new Error(lastError);
        err.code = 'agent_timeout';
        throw err;
      }

      if (res.status === 'unknown') {
        lastError = res.error?.message ?? '超时且未确认停止（锁已置为 unknown）';
        this.#record({ view, pending, taskId, attempt, accepted: false, error: lastError, actionType: null });
        const err = new Error(lastError);
        err.code = 'delivery_unknown';
        throw err;
      }

      if (res.status !== 'succeeded') {
        lastError = `${res.error?.code ?? 'invoke_failed'}：${res.error?.message ?? '成员执行失败'}`;
        this.#record({ view, pending, taskId, attempt, accepted: false, error: lastError, actionType: null });
        if (res.error?.code === 'RESOURCE_LOCK_UNKNOWN' || attempt >= this.maxAttempts) {
          const err = new Error(lastError);
          err.code = res.error?.code ?? 'agent_failed';
          throw err;
        }
        continue;
      }

      const parsed = extractAction(res.text, this.mode);
      if (!parsed.ok) {
        lastError = `parse_failed：${parsed.error}`;
        this.#record({ view, pending, taskId, attempt, accepted: false, error: lastError, actionType: null });
        if (attempt >= this.maxAttempts) {
          const err = new Error(lastError);
          err.code = 'parse_failed';
          throw err;
        }
        continue;
      }

      const action = parsed.action;
      if (action.action === 'speak' && String(action.content ?? '').trim() === PLACEHOLDER_CONTENT) {
        lastError = 'parse_failed：回复仅为示例占位文案，没有真实发言';
        this.#record({ view, pending, taskId, attempt, accepted: false, error: lastError, actionType: action.action });
        if (attempt >= this.maxAttempts) {
          const err = new Error(lastError);
          err.code = 'parse_failed';
          throw err;
        }
        continue;
      }

      const shape = validateActionShape(action, pending);
      if (!shape.ok) {
        lastError = `${shape.code}：${shape.error}`;
        this.#record({ view, pending, taskId, attempt, accepted: false, error: lastError, actionType: action.action });
        if (attempt >= this.maxAttempts) {
          const err = new Error(lastError);
          err.code = shape.code;
          throw err;
        }
        continue;
      }

      this.#record({
        view,
        pending,
        taskId,
        attempt,
        accepted: true,
        error: null,
        actionType: action.action,
      });
      return action;
    }

    const err = new Error(`尝试 ${this.maxAttempts} 次仍失败：${lastError}`);
    err.code = 'agent_failed';
    throw err;
  }

  #record({ view, pending, taskId, attempt, accepted, error, actionType }) {
    if (!this.ledger || typeof this.ledger.append !== 'function') return null;
    try {
      return this.ledger.append({
        at: this.now(),
        roomId: view?.room?.id ?? null,
        round: view?.room?.round ?? 0,
        phase: view?.room?.phase ?? null,
        actorId: pending?.actorId ?? this.id,
        driverId: this.driverId,
        sessionId: view?.room?.id ? `room-${view.room.id}` : null,
        taskId,
        accepted,
        actionType,
        attempt,
        error,
      });
    } catch {
      return null;
    }
  }
}
