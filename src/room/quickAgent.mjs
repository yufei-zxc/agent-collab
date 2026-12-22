/**
 * 快聊发言桥（inline-capture 快通道）。
 *
 * 与 WorkbenchTaskAgent 的根本差别：发言不是一张 workbench 任务。
 * 直接把精简 prompt 打进成员 GUI 的绑定会话，读聊天回复文本，提取 JSON 落账——
 * 无产物文件、无机器验收、无派单-轮询-验收生命周期。单轮下限≈app 短回复响应时间。
 *
 * 提取用 lastActionObject：抓回的新增页面文本里先有提示词回显（含示例形状），
 * 后有助手真实回复，取最后一个合法动作 JSON 才是助手刚说的那句。
 *
 * 私密信息只进发给本人的 prompt；快聊是 speak-only、无隐藏角色，不触碰隔离。
 */
import { lastActionObject } from './prompt.mjs';
import { validateActionShape } from './taskAgent.mjs';

/** 提示词里的示例占位内容：助手若只回显了示例没真说话，不能当成有效发言。 */
const PLACEHOLDER_CONTENT = '你的发言';

export class QuickAgent {
  constructor({
    id, driverId, driver, ruleset, ledger = null, now = () => 0,
    conversationRef = null, captureTimeoutMs = 90_000, maxAttempts = 2,
  }) {
    this.id = id;
    this.driverId = driverId;
    this.driver = driver;
    this.ruleset = ruleset;
    this.ledger = ledger;
    this.now = now;
    this.conversationRef = conversationRef;
    this.captureTimeoutMs = captureTimeoutMs;
    this.maxAttempts = maxAttempts;
  }

  async act({ prompt, view, pending }) {
    if (!this.driver || typeof this.driver.inlineCapture !== 'function') {
      const e = new Error(`成员 ${this.driverId} 不支持 inline-capture，不能走快聊`);
      e.code = 'agent_failed';
      throw e;
    }
    let lastError = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      let captured;
      try {
        captured = await this.driver.inlineCapture({
          prompt,
          conversationRef: this.conversationRef,
          timeoutMs: this.captureTimeoutMs,
        });
      } catch (error) {
        lastError = `capture_failed：${error.message}`;
        this.#record({ view, pending, attempt, accepted: false, error: lastError, actionType: null });
        if (attempt >= this.maxAttempts) {
          const e = new Error(lastError);
          e.code = 'agent_failed';
          throw e;
        }
        continue;
      }
      if (!captured || captured.ok === false) {
        lastError = `capture_failed：${captured?.reason ?? '无回复'}`;
        this.#record({ view, pending, attempt, accepted: false, error: lastError, actionType: null });
        if (attempt >= this.maxAttempts) {
          const e = new Error(lastError);
          e.code = 'agent_failed';
          throw e;
        }
        continue;
      }

      const extracted = lastActionObject(captured.text ?? '');
      if (!extracted.ok) {
        lastError = 'parse_failed：回复里没有合法动作 JSON';
        this.#record({ view, pending, attempt, accepted: false, error: lastError, actionType: null });
        if (attempt >= this.maxAttempts) {
          const e = new Error(lastError);
          e.code = 'parse_failed';
          throw e;
        }
        continue;
      }
      const action = extracted.action;
      // 助手只回显了提示词示例、没真说话：content 还是占位文案，判无效
      if (action.action === 'speak' && String(action.content ?? '').trim() === PLACEHOLDER_CONTENT) {
        lastError = 'parse_failed：回复只是提示词示例占位，没有真实发言';
        this.#record({ view, pending, attempt, accepted: false, error: lastError, actionType: action.action });
        if (attempt >= this.maxAttempts) {
          const e = new Error(lastError);
          e.code = 'parse_failed';
          throw e;
        }
        continue;
      }
      const shape = validateActionShape(action, pending);
      if (!shape.ok) {
        lastError = `${shape.code}：${shape.error}`;
        this.#record({ view, pending, attempt, accepted: false, error: lastError, actionType: action.action });
        if (attempt >= this.maxAttempts) {
          const e = new Error(lastError);
          e.code = shape.code;
          throw e;
        }
        continue;
      }

      this.#record({
        view, pending, attempt, accepted: true, error: null,
        actionType: action.action, elapsedMs: captured.elapsedMs ?? null,
      });
      return action;
    }
    const e = new Error(`尝试 ${this.maxAttempts} 次仍失败：${lastError}`);
    e.code = 'agent_failed';
    throw e;
  }

  #record({ view, pending, attempt, accepted, error, actionType, elapsedMs = null }) {
    if (!this.ledger) return null;
    return this.ledger.append({
      at: this.now(),
      roomId: view.room.id,
      round: view.room.round,
      phase: view.room.phase,
      actorId: pending.actorId,
      driverId: this.driverId,
      mode: 'quick',
      sessionId: null,
      taskId: null,
      accepted,
      actionType,
      attempt,
      elapsedMs,
      error,
    });
  }
}