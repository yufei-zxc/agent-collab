/**
 * 失败熔断（纯内存，零 IO）。
 *
 * 为什么需要：workbuddy-ui 的积分余额只在头像菜单里，点开才看得到，
 * 只读探测拿不到（证据见 sessions/20261206090439-workbench/artifacts/report.md）。
 * 于是「积分耗尽」在派单前不可判，探活照样报 ok，路由会反复选中它、连续必败。
 *
 * 对策：第一次因额度失败后，把该成员在内存里熔断一段时间，
 * 路由按硬约束淘汰它，冷却到期自动解除。
 *
 * 纪律：
 *  - 只存内存，绝不写 config/collab.json，绝不做持久化禁用；进程重启即全部清空。
 *  - 不碰 driver 内部实现，只在 controller / router 层消费。
 *  - 到期判定用「读时惰性过期」，不起定时器，避免留下悬挂 handle 拖住进程退出。
 */

/** 额度类失败的识别模式（大小写不敏感）。 */
export const CREDIT_FAILURE_RE = /积分|额度|credits|insufficient|quota/i;

/** 默认冷却 30 分钟。 */
export const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * 解析冷却时长：显式入参 > 环境变量 > 默认。
 * 非法值（负数、NaN、0）一律回落默认，避免「0 毫秒冷却」把熔断变成摆设。
 */
export function resolveCooldownMs(explicit, env = process.env) {
  for (const v of [explicit, env?.AGENT_COLLAB_CIRCUIT_COOLDOWN_MS]) {
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return DEFAULT_COOLDOWN_MS;
}

export class CircuitBreaker {
  #tripped = new Map(); // driverId -> {reason, trippedAt, expiresAt, cooldownMs, hits}

  constructor(opts = {}) {
    this.cooldownMs = resolveCooldownMs(opts.cooldownMs, opts.env);
    this.pattern = opts.pattern instanceof RegExp ? opts.pattern : CREDIT_FAILURE_RE;
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  }

  /**
   * 记一次失败。只有失败信息匹配额度模式才熔断；其它失败不影响路由。
   * @returns {{tripped: boolean, matched: boolean, state: object|null}}
   */
  noteFailure(driverId, reason) {
    const text = typeof reason === 'string' ? reason : (reason?.message ?? String(reason ?? ''));
    if (!driverId || !this.pattern.test(text)) return { tripped: false, matched: false, state: null };
    const t = this.now();
    const prev = this.#tripped.get(driverId);
    const state = {
      driverId,
      reason: text.slice(0, 300),
      trippedAt: prev?.trippedAt ?? t,
      expiresAt: t + this.cooldownMs,
      cooldownMs: this.cooldownMs,
      hits: (prev?.hits ?? 0) + 1,
    };
    this.#tripped.set(driverId, state);
    return { tripped: true, matched: true, state: this.stateOf(driverId) };
  }

  /**
   * 成功一次即解除自动熔断：额度恢复后不该继续罚它。
   * 手动熔断不解除：那是人下的判断，熔断之前就在跑的任务跑成功，说明不了额度已恢复，
   * 只能等冷却到期或手动解除。
   */
  noteSuccess(driverId) {
    if (this.#tripped.get(driverId)?.manual === true) return false;
    return this.#tripped.delete(driverId);
  }

  /** 读时惰性过期：到期即删，不需要重启也不需要定时器。 */
  stateOf(driverId) {
    const s = this.#tripped.get(driverId);
    if (!s) return null;
    const remainingMs = s.expiresAt - this.now();
    if (remainingMs <= 0) {
      this.#tripped.delete(driverId);
      return null;
    }
    return {
      tripped: true,
      reason: s.reason,
      trippedAt: new Date(s.trippedAt).toISOString(),
      expiresAt: new Date(s.expiresAt).toISOString(),
      cooldownMs: s.cooldownMs,
      remainingMs,
      hits: s.hits,
      manual: s.manual === true,
    };
  }

  isTripped(driverId) {
    return this.stateOf(driverId) !== null;
  }

  /** 供 /api/drivers 展示：未熔断的成员返回 {tripped:false}，字段恒在，前端不用判 undefined。 */
  describe(driverId) {
    return this.stateOf(driverId) ?? { tripped: false };
  }

  /**
   * 手动熔断：不等这个成员自己失败一次，由人立刻把它挡住一段时间。
   * 用途是已知的额度不足或行为异常。与自动熔断共用状态和到期规则，解除同样走 reset。
   * @returns {object|null} 熔断后的状态；driverId 为空时返回 null
   */
  trip(driverId, reason, cooldownMs) {
    if (!driverId) return null;
    const n = Number(cooldownMs);
    const ms = Number.isFinite(n) && n > 0 ? Math.floor(n) : this.cooldownMs;
    const t = this.now();
    const why = typeof reason === 'string' ? reason.trim().slice(0, 200) : '';
    this.#tripped.set(driverId, {
      driverId,
      reason: `手动熔断：${why || '未填写原因'}`,
      trippedAt: t,
      expiresAt: t + ms,
      cooldownMs: ms,
      hits: 1,
      manual: true,
    });
    return this.stateOf(driverId);
  }

  list() {
    const out = [];
    for (const id of [...this.#tripped.keys()]) {
      const s = this.stateOf(id);
      if (s) out.push({ driverId: id, ...s });
    }
    return out;
  }

  /** 解除熔断（手动或到期后的清理都走这里）。不写盘。不带 driverId 时解除全部。 */
  reset(driverId) {
    if (driverId === undefined) { this.#tripped.clear(); return true; }
    return this.#tripped.delete(driverId);
  }
}