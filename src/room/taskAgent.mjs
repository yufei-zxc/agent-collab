/**
 * 发言任务桥：把房间的一个 pending 变成一张 workbench 单，产物回来后回写房间。
 *
 * 每次发言 = 一张任务，不复刻第二条派单通道：
 * 路由、探活、GUI 锁、机器验收、artifact、ledger 全部沿用 workbench 的。
 *
 * 私密信息只进发给本人的 prompt，绝不进 turns.jsonl 与公共事件。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildPrompt, parseAction } from './prompt.mjs';
import { WorkbenchError } from './workbenchClient.mjs';

/**
 * 交付契约：只写本回合允许的那一个形状。
 * 以前这里把投票、夜间、发言六种形状一次列出，Agent 得自己在里面挑，
 * 经常挑错还要重试；现在按 pending.allowedActions 只给合法的那几个。
 */
function deliveryContract(pending, light = false) {
  const allowed = pending?.allowedActions ?? [];
  if (light) {
    return `\n产物只写一个 JSON 对象（动作：${allowed.join('/')}），不要解释、围栏、「## 回报」。`;
  }
  return [
    '',
    '【交付契约】',
    '产物文件里只写一个 JSON 对象：不要解释、不要 Markdown 围栏、不要「## 回报」。',
    allowed.length ? `本回合动作只能是：${allowed.join(' / ')}；具体形状见上面的【输出格式】。` : '',
  ].filter(Boolean).join('\n');
}

/** 重试时追加的提示：告诉它上次为什么失败。 */
function retryHint(reason) {
  return `\n\n【上次失败】${reason}\n只输出 JSON，不要解释。`;
}

/**
 * 动作形状校验。
 * 只解析成功不够：当前只允许 vote 而 Agent 返回 speak 时，桥若直接交给引擎，
 * 引擎会拒，而 TaskAgent 不会用第二次尝试纠正，ledger 还会误记 accepted:true。
 */
export function validateActionShape(action, pending) {
  const allowed = pending?.allowedActions ?? [];
  if (!allowed.includes(action.action)) {
    return { ok: false, code: 'action_not_allowed', error: `动作 ${action.action} 不在允许集合 [${allowed.join(', ')}]` };
  }
  if (action.action === 'speak') {
    if (typeof action.content !== 'string' || !action.content.trim()) {
      return { ok: false, code: 'parse_failed', error: 'speak 的 content 必须是非空字符串' };
    }
    return { ok: true };
  }
  if (action.action === 'pass') return { ok: true };
  if (action.action === 'witch') {
    const modes = ['save', 'poison', 'pass'];
    if (!modes.includes(action.mode)) {
      return { ok: false, code: 'parse_failed', error: `witch 的 mode 必须是 ${modes.join('|')}，收到 ${action.mode}` };
    }
    if (action.mode !== 'pass' && (typeof action.targetId !== 'string' || !action.targetId.trim())) {
      return { ok: false, code: 'parse_failed', error: 'witch 用药时 targetId 必须是非空字符串' };
    }
    return { ok: true };
  }
  // vote / night_kill / seer_check 都要目标
  if (typeof action.targetId !== 'string' || !action.targetId.trim()) {
    return { ok: false, code: 'parse_failed', error: `${action.action} 的 targetId 必须是非空字符串` };
  }
  return { ok: true };
}

/** 房间 id 取短名，sessionLabel 有长度上限。 */
function shortId(roomId) {
  return String(roomId ?? 'room').slice(-12);
}

export class JsonlTurnLedger {
  constructor(dir) {
    this.dir = dir;
    this.path = join(dir, 'turns.jsonl');
    // 构造时故意不建目录：RoomStore.create 靠「目录不存在」判断房间是新的，
    // 这里先建会让它误报「房间已存在」。append 时再确保目录存在。
  }

  /**
   * 只记元数据。不记 view.private、不记角色、不记 prompt 原文——
   * 复盘时用 workbench 会话产物，权限由宿主控制。
   */
  append(entry) {
    const record = {
      at: entry.at,
      roomId: entry.roomId,
      round: entry.round,
      phase: entry.phase,
      actorId: entry.actorId,
      driverId: entry.driverId,
      sessionId: entry.sessionId ?? null,
      taskId: entry.taskId ?? null,
      accepted: entry.accepted ?? false,
      actionType: entry.actionType ?? null,
      attempt: entry.attempt ?? 1,
      error: entry.error ?? null,
    };
    // 目录在 append 时才确保：构造时不建，避免与 RoomStore.create 的「防覆盖」判断冲突
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.path, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }
}

export class WorkbenchTaskAgent {
  constructor({ id, driverId, client, ruleset, ledger = null, now = () => 0, maxAttempts = 2, conversationId = null, accountKey = null }) {
    this.id = id;
    this.driverId = driverId;
    this.client = client;
    // buildPrompt 要用规则集的 privateBrief/publicBrief，缺了会崩
    this.ruleset = ruleset;
    this.ledger = ledger;
    this.now = now;
    this.maxAttempts = maxAttempts;
    // 会话绑定：绑了就整场会都往同一个对话里说，不再每轮新开一个
    this.conversationId = conversationId;
    // 绑定对话所属的真实账号 key（如 workbuddy:<uid>）。驱动开绑定会话时会拿它和
    // 当前登录账号比对；缺省退回 driverId 只是旧行为兜底，真账号必须从这里传进来。
    this.accountKey = accountKey;
  }

  /**
   * 组一张单。
   * 不传 planId / role：房间玩家不是三位置方案里的执行或审查，套错会派错人。
   * 不传 workspace / allowedPaths：本轮 Agent 只写自己的发言产物，不改项目文件。
   */
  buildPayload({ view, pending }) {
    const room = view.room;
    const prompt = buildPrompt(view, this.ruleset);
    const phaseName = typeof this.ruleset?.phaseName === 'function' ? this.ruleset.phaseName(room.phase) : room.phase;
    const task = {
      // 标题给人看：不写 night.wolves 这种内部 id，一眼能看出这轮是什么事、轮到谁
      title: `会议厅 第${room.round}轮 ${phaseName}｜${pending.actorId}`,
      brief: prompt + deliveryContract(pending, Boolean(this.ruleset?.lightPrompt)),
      permissionNeeded: 'write',
      requiredCapabilities: ['file-write'],
      deadlineMs: 600000,
      acceptance: {
        minBytes: 20,
        mustContain: ['action'],
      },
    };
    // 绑定会话：整场会复用同一个对话。accountKey 用绑定对话所属的真实账号 key
    // （server 从成员绑定里取）；驱动会拿它和当前登录账号比对，不一致就拒开。
    // 旧版直接取 driverId，对 workbuddy 这种账号 key 带 uid 的成员永远对不上。
    if (this.conversationId) {
      task.conversationRef = {
        driverId: this.driverId,
        accountKey: this.accountKey || this.driverId,
        conversationId: this.conversationId,
      };
    }
    return {
      objective: `会议厅 ${room.id}：${room.topic}`,
      sessionLabel: `room-${shortId(room.id)}-r${room.round}-${pending.actorId}`,
      driverId: this.driverId,
      // 真成员才排除 mock；mock 成员自己就是用来演练的
      excludeMocks: !String(this.driverId).startsWith('mock'),
      autoReview: false,
      skipDiscussion: true,
      tasks: [task],
    };
  }

  async act({ view, pending }) {
    let lastError = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const payload = this.buildPayload({ view, pending });
      if (attempt > 1 && lastError) {
        payload.tasks[0].brief += retryHint(lastError);
      }

      let outcome = null;
      try {
        outcome = await this.client.runTurn(payload);
      } catch (error) {
        lastError = `${error.code ?? 'unknown'}：${error.message}`;
        const retryable = error instanceof WorkbenchError ? error.retryable : false;
        this.#record({ view, pending, attempt, accepted: false, error: lastError, sessionId: null, taskId: null, actionType: null });
        // needs_approval 不重试：那是人该拍板的事，桥不替人批准
        if (!retryable || attempt >= this.maxAttempts) throw error;
        continue;
      }

      let action = null;
      try {
        action = parseAction(outcome.text);
      } catch (error) {
        lastError = `parse_failed：${error.message}`;
        this.#record({ view, pending, attempt, accepted: false, error: lastError, sessionId: outcome.sessionId, taskId: outcome.taskId, actionType: null });
        if (attempt >= this.maxAttempts) {
          throw new WorkbenchError('parse_failed', lastError, { retryable: false, detail: outcome });
        }
        continue;
      }

      // 能解析不等于合法：动作类型与形状必须对得上当前 pending，否则引擎会拒，
      // 而桥就失去了一次纠正机会，ledger 还会误记成功。
      const shape = validateActionShape(action, pending);
      if (!shape.ok) {
        lastError = `${shape.code}：${shape.error}`;
        this.#record({ view, pending, attempt, accepted: false, error: lastError, sessionId: outcome.sessionId, taskId: outcome.taskId, actionType: action.action });
        if (attempt >= this.maxAttempts) {
          throw new WorkbenchError(shape.code, shape.error, { retryable: false, detail: { action, outcome } });
        }
        continue;
      }

      this.#record({
        view, pending, attempt, accepted: true, error: null,
        sessionId: outcome.sessionId, taskId: outcome.taskId, actionType: action.action,
      });
      return action;
    }
    throw new WorkbenchError('exhausted', `尝试 ${this.maxAttempts} 次仍失败：${lastError}`, { retryable: false });
  }

  #record({ view, pending, attempt, accepted, error, sessionId, taskId, actionType }) {
    if (!this.ledger) return null;
    return this.ledger.append({
      at: this.now(),
      roomId: view.room.id,
      round: view.room.round,
      phase: view.room.phase,
      actorId: pending.actorId,
      driverId: this.driverId,
      sessionId,
      taskId,
      accepted,
      actionType,
      attempt,
      error,
    });
  }
}
