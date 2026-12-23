/**
 * 房间运行器：把引擎、规则集、持久化和 Agent 串起来。
 *
 * 引擎是纯函数，runner 负责「拿 view → 问 Agent → 提交动作」这个循环。
 * Agent 返回非法内容时必须留痕再抛错，不能把非法动作写进状态。
 */
import { createRoom, submitAction, viewFor, replay } from './engine.mjs';
import { buildPrompt, parseAction } from './prompt.mjs';

/**
 * 单轮硬上限。
 *
 * 这一层不判断「成员是不是慢」，只保证「房间一定会往下走」：Act 超过这个时长
 * 还没回来，就记一笔超时、用占位发言把这一席跳过。派单链路自己的 10 分钟 ×2 次
 * 重试仍然在，正常慢的情况轮不到这里；2026-12-08 那次是请求挂死（ledger 只到
 * `task.assigned`），客户端超时检查点根本没跑到，所以必须有这一道墙。
 */
export const DEFAULT_STEP_TIMEOUT_MS = 12 * 60_000;

/** 超时跳过的占位发言：公开历史里必须一眼能看出「这人没说话」，不能伪造内容。 */
export const TURN_TIMEOUT_PLACEHOLDER = '（超时未响应，本席跳过）';

/** 非超时失败（派单失败、CDP 超时、产物缺失）的占位发言。 */
export const TURN_FAILED_PLACEHOLDER = '（本席未响应，已跳过）';

/**
 * 连续多少席失败就判定环境不可用、中止整场。
 * 3 = 三个人各自失败一次，已经足够说明不是偶发；再往下跑只会产出一场空会。
 */
export const MAX_CONSECUTIVE_FAILURES = 3;

export class RoomRunner {
  constructor({ store, ruleset, agents, clock, onEvent, eventBus = null, random, roomId, stepTimeoutMs, onHeartbeat }) {
    this.store = store;
    this.ruleset = ruleset;
    this.agents = agents instanceof Map ? agents : new Map(Object.entries(agents ?? {}));
    this.clock = clock ?? (() => 0);
    this.onEvent = onEvent ?? (() => {});
    this.eventBus = eventBus ?? null;
    this.onHeartbeat = onHeartbeat ?? (() => {});
    this.random = random ?? (() => 0);
    this.roomId = roomId;
    this.stepTimeoutMs = Number.isFinite(stepTimeoutMs) ? stepTimeoutMs : DEFAULT_STEP_TIMEOUT_MS;
    // 超时记录：run() 的结果里带出去，服务端日志与 /api/room 都能读到「谁被跳过」
    this.timeouts = [];
    // 非超时失败同样要留痕：这次 r3 就是 CDP insertText 超时，不记下来就只剩一句「任务失败：无详情」
    this.failures = [];
    this.consecutiveFailures = 0;
    this.state = null;
    this.seq = 1;
  }

  /**
   * 统一事件派发：兼容旧 onEvent，同时按最小保序信封发往共享 EventBus（含 roomId / round / 递增 seq）。
   * 任一回调或订阅者抛错均严格隔离，绝不打崩会议室推进。
   */
  #emitEvents(events) {
    for (const e of events) {
      try { this.onEvent(e); } catch { /* 外部监听抛错不影响房间推进 */ }
      if (this.eventBus && typeof this.eventBus.emit === 'function') {
        try {
          this.eventBus.emit({
            type: `room.${e.type}`,
            roomId: this.roomId,
            round: e.round ?? 0,
            seq: e.seq,
            phase: e.phase ?? null,
            actorId: e.actorId ?? null,
            at: e.at,
            payload: e.payload,
          });
        } catch { /* EventBus/Hook 异常严格隔离 */ }
      }
    }
  }

  /** 给一次 Act 套墙钟上限。不传上限或传 0 就退化成原来的「无限等」。 */
  #race(promise, actorId) {
    const ms = this.stepTimeoutMs;
    if (!ms || ms <= 0) return promise;
    let timer = null;
    // 心跳：慢但不超时的情况也要让界面知道「还活着」，否则用户只能看到转圈
    const heartbeat = setInterval(() => {
      try {
        this.onHeartbeat({ kind: 'turn.waiting', roomId: this.roomId, actorId, at: this.clock() });
      } catch { /* 心跳失败不影响会议 */ }
    }, 15_000);
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error(`Agent ${actorId} 超过 ${ms}ms 未响应`);
        e.code = 'agent_timeout';
        e.retryable = false;
        reject(e);
      }, ms);
      // 定时器不能 unref：等的时候必须让事件循环活着，否则「等待」会变成「进程静默退出」
    });
    return Promise.race([promise, guard]).finally(() => {
      if (timer) clearTimeout(timer);
      clearInterval(heartbeat);
    });
  }

  /** 超时跳过：记一笔、发心跳、用占位发言把这一席推进过去，绝不能把整场会留成 running。 */
  #skipTimedOutTurn(pending) {
    const record = {
      actorId: pending.actorId,
      at: this.clock(),
      round: this.state?.round ?? 0,
      phase: this.state?.phase ?? null,
      actionType: pending.actionType ?? 'speak',
    };
    this.timeouts.push(record);
    try {
      this.onHeartbeat({ kind: 'turn.timeout', roomId: this.roomId, ...record });
    } catch { /* 通知失败不影响推进 */ }
    return this.submit({
      action: 'speak',
      content: TURN_TIMEOUT_PLACEHOLDER,
      actorId: pending.actorId,
      timeout: true,
    });
  }

  /**
   * 非超时失败（派单失败 / CDP 超时 / 产物缺失 / 输出不合法）同样跳过。
   * 失败原因必须带进快照，否则用户只看到一句「任务失败：无详情」（这次 r3 就是）。
   */
  #skipFailedTurn(pending, error) {
    const record = {
      actorId: pending.actorId,
      at: this.clock(),
      round: this.state?.round ?? 0,
      phase: this.state?.phase ?? null,
      code: error?.code ?? 'agent_failed',
      message: error?.message ?? String(error),
    };
    this.failures.push(record);
    this.consecutiveFailures += 1;
    try {
      this.onHeartbeat({ kind: 'turn.failed', roomId: this.roomId, ...record });
    } catch { /* 通知失败不影响推进 */ }
    return this.submit({
      action: 'speak',
      content: TURN_FAILED_PLACEHOLDER,
      actorId: pending.actorId,
      failed: true,
      reason: record.code,
    });
  }

  /** 开局：规则集产出首批事件，落盘并建立状态。 */
  start({ topic, participants, config = {} }) {
    const now = this.clock();
    const { state, events } = createRoom({
      ruleset: this.ruleset,
      topic,
      participants,
      config,
      random: this.random,
      now,
      roomId: this.roomId,
    });
    this.state = state;
    this.seq = events.length + 1;
    if (this.store) {
      this.store.create(this.roomId, {
        id: this.roomId,
        topic,
        rulesetId: this.ruleset.id,
        seed: config.seed ?? null,
        createdAt: now,
        // 轮次配置落 meta：房间页要显示「讨论几轮 + 复盘几轮」，审计也要能复现
        config: state.config,
        // driverId 必须落 meta：重启/续跑/审计时要知道哪个座位由哪个成员扮演
        // driverId 来自 moderator 事件的 driverMap：审计「哪个座位由哪个成员扮演」
        participants: state.participants.map((p) => ({
          id: p.id, name: p.name, seat: p.seat, persona: p.persona, title: p.title ?? '',
          driverId: state.internal?.driverMap?.[p.id] ?? p.driverId ?? null,
        })),
      }, events);
    }
    this.#emitEvents(events);
    return { state, events };
  }

  /** 从已落盘的房间恢复：回放事件重建状态，不重新发牌。 */
  resume(roomId) {
    const { events } = this.store.load(roomId);
    this.state = replay(events, this.ruleset);
    this.seq = events.length + 1;
    this.roomId = roomId;
    return this.state;
  }

  /** 让当前 pending 的 Agent 行动一次。 */
  async step() {
    const pending = this.state?.pending;
    if (!pending) return { done: true, reason: 'no-pending' };
    const agent = this.agents.get(pending.actorId);
    if (!agent) throw new Error(`没有为 ${pending.actorId} 注册 Agent`);

    const view = viewFor(this.state, this.ruleset, pending.actorId);
    view.viewerId = pending.actorId;
    const prompt = buildPrompt(view, this.ruleset);

    let action;
    try {
      // 先挂一个吞异常的回调：超时之后这次 Act 还会自己跑完或失败，但已经没人 await 它了
      const actPromise = Promise.resolve().then(() => agent.act({ prompt, view, pending }));
      actPromise.catch(() => {});
      const raw = await this.#race(actPromise, pending.actorId);
      action = typeof raw === 'string' ? parseAction(raw) : raw;
    } catch (error) {
      // 超时不是「非法输出」：不写 action.rejected，而是用占位发言把这一席跳过，
      // 让房间一定能走到终局。原始失败原因留在 this.timeouts 与心跳里。
      if (error?.code === 'agent_timeout') return this.#skipTimedOutTurn(pending);
      // 一次失败不能让整场会停在 running——2026-12-08 两起事故都出在这：
      // 上行是请求挂死，下行是 UI 驱动 CDP 超时。两者都表现为「房间永远 running、没人收尾」。
      // 先把当前这一席用占位跳过，让轮次继续；连续失败太多次说明环境坏了，才真的中止。
      if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        const dead = new Error(`连续 ${this.consecutiveFailures} 席失败，环境不可用：${error.message}`);
        dead.code = error.code ?? 'agent_failed';
        dead.retryable = false;
        dead.cause = error;
        throw dead;
      }
      // 非法输出仍然留痕：写一条 action.rejected，审计能看到「这一席不是没说话，是说了不合法」
      if (error?.code !== 'parse_failed' && typeof error?.code === 'string' && error.code !== 'agent_timeout') {
        try {
          const rejected = submitAction(this.state, this.ruleset, pending.actorId, { action: 'invalid' }, {
            now: this.clock(),
            seq: this.seq,
          });
          this.state = rejected.state;
          this.seq = rejected.nextSeq;
          if (this.store) this.store.append(this.roomId, rejected.events);
          this.#emitEvents(rejected.events);
        } catch { /* 留痕失败不阻塞推进 */ }
      }
      return this.#skipFailedTurn(pending, error);
    }

    action.actorId = pending.actorId;
    return this.submit(action);
  }

  /** 外部直接提交当前 pending 的动作。 */
  submit(action) {
    const actorId = action.actorId ?? this.state?.pending?.actorId;
    const result = submitAction(this.state, this.ruleset, actorId, action, {
      now: this.clock(),
      seq: this.seq,
    });
    this.state = result.state;
    this.seq = result.nextSeq;
    // 只要真的推进了一手，连续失败计数就归零：偶发失败不该把整场会判死
    if (!action.failed && !action.timeout) this.consecutiveFailures = 0;
    if (this.store) this.store.append(this.roomId, result.events);
    this.#emitEvents(result.events);
    return result;
  }

  /** 跑到终局或步数上限。步数上限是硬保险，防止规则集写错导致死循环。 */
  async run({ maxSteps = 500 } = {}) {
    let steps = 0;
    while (this.state.status === 'running' && steps < maxSteps) {
      if (!this.state.pending) break;
      await this.step();
      steps += 1;
    }
    return {
      steps,
      status: this.state.status,
      winner: this.state.winner,
      reason: this.state.endedReason,
      // 谁被超时跳过：服务端日志、/api/room、复盘结论都要能引用这个事实
      timeouts: this.timeouts.slice(),
      // 谁是真失败（派单失败 / CDP 超时等），失败原因不能只剩一句「无详情」
      failures: this.failures.slice(),
    };
  }
}

/** 按预置动作序列行动；序列用完就按 fallback 行动。确定性测试与演示都用它。 */
export class ScriptedAgent {
  constructor({ id, script = [], fallback = null }) {
    this.id = id;
    this.script = [...script];
    this.fallback = fallback;
    this.calls = 0;
  }

  async act({ view, pending }) {
    this.calls += 1;
    const next = this.script.shift();
    if (next !== undefined) return typeof next === 'function' ? next({ view, pending }) : next;
    if (this.fallback) return this.fallback({ view, pending, id: this.id });
    throw new Error(`ScriptedAgent ${this.id} 的脚本用完了`);
  }
}

/** 传一个函数就是 Agent，测试里最常用。 */
export class FunctionAgent {
  constructor({ id, fn }) {
    this.id = id;
    this.fn = fn;
  }

  async act(ctx) {
    return this.fn(ctx);
  }
}
