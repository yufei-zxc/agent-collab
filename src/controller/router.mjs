/**
 * 能力路由 —— 纯函数，不碰 IO，便于单测和「为什么派给他」的可追溯。
 *
 * 三因子（对应方案 P2）：
 *   1. 能力匹配度 fit      —— 声明能力的加权覆盖度（缺能力直接淘汰，不靠分数兜）
 *   2. 可用性 availability —— 探活状态 × 并发余量 × 近期负载（避免把所有活堆给同一个人）
 *   3. 成本 cost           —— 相对成本指数，最便宜者得满分，其余按比例打折
 *
 * 硬约束先行、打分只用于「都合格的候选之间排序」：
 * 分数再高也不能掩盖「不会做」「连不上」「已占满」这三类硬伤。
 */
import { normalizeRequirements } from '../protocol/task.mjs';

// 需求归一化属于任务协议，这里转出方便路由调用方少一个 import 路径
export { normalizeRequirements };

export const DEFAULT_WEIGHTS = { fit: 0.6, availability: 0.25, cost: 0.15 };

/** 未探活的成员可用但降权：既不至于因「没探活」而无人接单，也不该和有把握的成员同分。 */
const UNPROBED_FACTOR = 0.75;
/** 连得上但额度无法核实（creditProbe=ui-menu-only）的降权系数。
 *  比未探活更重：未探活至少是「不知道能不能连」，这里是「明知有钱没钱看不见」。
 *  取 0.6 而不是 0：降权是让它排到后面，不是禁用；真正耗尽由 CircuitBreaker 硬淘汰。 */
const CREDIT_UNVERIFIED_FACTOR = 0.6;

/**
 * 公平性罚分的上界与半衰负载。
 *
 * 为什么要有上界（2026-12-04 实测修正）：
 * 旧式 fairness = 1/(1+load) 里 load 是「累计派单数」，只增不减。
 * 做完一单 load=1 → fairness 0.5 → availability 罚分 0.25×0.5 = 0.125，
 * 而 file-write 0.95 与 0.90 的能力差只值 0.6×0.05 = 0.03。
 * 罚分是能力差的 4.2 倍，于是「谁更能干」被「谁刚干过」压过去：
 * 连派第二单会从 workbuddy-ui(0.97) 掉到 0.845，被 doubao(0.94) 抢走。
 * 证据见 scripts/probe-load-fairness.mjs。
 *
 * 现在改成有界衰减：fairness = 1 - MAX_PENALTY × load/(load+HALF)。
 * 罚分最大 0.25×0.1 = 0.025 < 0.03，**永远压不过能力差**，
 * 只在能力与成本同分时起摊派作用——这才是公平性该管的事。
 * 累计负载因此不再有害：它饱和于 0.90，不会随进程运行时长无限衰减。
 */
export const FAIRNESS_MAX_PENALTY = 0.1;
export const FAIRNESS_HALF_LOAD = 3;

const clamp01 = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.min(1, Math.max(0, n));
};

const round4 = (v) => Math.round(v * 10000) / 10000;

/**
 * 把成员声明的能力归一化为 Map<能力名, 等级0..1>。
 * 兼容三种写法，老配置不用改：
 *   ['file-write']                       → 全部 1.0
 *   [{ id: 'file-write', level: 0.7 }]   → 按声明
 *   { 'file-write': 0.7 }                → 按声明
 */
export function normalizeCapabilities(raw) {
  const out = new Map();
  if (!raw) return out;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        if (item) out.set(item, 1);
      } else if (item && typeof item === 'object' && item.id) {
        out.set(String(item.id), clamp01(item.level));
      }
    }
    return out;
  }
  if (typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (key) out.set(key, clamp01(value));
    }
  }
  return out;
}

/**
 * 把任务需求归一化：['file-write'] 或 [{id, weight, minLevel}]。
 * minLevel 默认 0 —— 即「有这项能力即可」，与 P1 行为一致；关键任务可显式抬高。
 * 实现放在 protocol/task.mjs（任务协议的形状归协议层管），此处仅转出。
 */

export function normalizeWeights(raw) {
  const w = { ...DEFAULT_WEIGHTS, ...(raw ?? {}) };
  const fit = Number.isFinite(Number(w.fit)) ? Math.max(0, Number(w.fit)) : DEFAULT_WEIGHTS.fit;
  const availability = Number.isFinite(Number(w.availability)) ? Math.max(0, Number(w.availability)) : DEFAULT_WEIGHTS.availability;
  const cost = Number.isFinite(Number(w.cost)) ? Math.max(0, Number(w.cost)) : DEFAULT_WEIGHTS.cost;
  const sum = fit + availability + cost;
  if (sum <= 0) return { ...DEFAULT_WEIGHTS };
  return { fit: fit / sum, availability: availability / sum, cost: cost / sum };
}

/**
 * 排名候选成员。
 *
 * @param {object} opts
 * @param {object} opts.task 规范化任务
 * @param {Array} opts.drivers
 * @param {(id: string) => ({ok: boolean, detail?: string}|null)} [opts.healthOf] 探活缓存查询
 * @param {(id: string) => number} [opts.loadOf] 累计派单数（公平性）
 * @param {(id: string) => number} [opts.inFlightOf] 当前在执行数（并发上限）
 * @param {{maxConcurrent?: number, weights?: object}} [opts.policy]
 * @returns {{picked: object|null, ranked: Array, rejected: Array, weights: object}}
 */
export function rankCandidates(opts) {
  const {
    task,
    drivers = [],
    healthOf = () => null,
    loadOf = () => 0,
    inFlightOf = () => 0,
    policy = {},
    excludeKinds = [],
    excludeDriverIds = [],
    preferDriverId = null,
    circuitOf = () => null,
  } = opts;

  const weights = normalizeWeights(policy.weights);
  const maxConcurrent = Number.isFinite(Number(policy.maxConcurrent)) ? Number(policy.maxConcurrent) : 0;
  const requirements = normalizeRequirements(task?.requiredCapabilities);
  const totalWeight = requirements.reduce((s, r) => s + r.weight, 0);

  const rejected = [];
  const candidates = [];

  // 硬约束 0：调用方显式排除的成员类型（真实派单排除 mock，只有链路测试才放开）。
  // 放在最前面：被排除的成员连「候选」都不算，不进打分，也不抢 minCost 基准。
  const excluded = Array.isArray(excludeKinds) ? excludeKinds : [];
  const excludedIds = Array.isArray(excludeDriverIds) ? excludeDriverIds : [];

  for (const driver of drivers) {
    if (excluded.length && excluded.includes(driver.kind)) {
      rejected.push({ driverId: driver.id, reason: `已排除：kind=${driver.kind}` });
      continue;
    }
    // 并行调度用：这一轮已经被别的任务占住的成员，不能再被挑一次
    if (excludedIds.includes(driver.id)) {
      rejected.push({ driverId: driver.id, reason: '本轮已占用（并行调度）' });
      continue;
    }
    const caps = normalizeCapabilities(driver.capabilities);

    // 硬约束 0.5：已熔断的成员一律不派。
    // 额度耗尽这类失败在派单前探不出来（余额只在头像菜单里），探活会一直报 ok，
    // 不熔断就会反复选中它、连续必败。放在能力判定之前，理由才不会被「缺能力」盖掉。
    const circuit = circuitOf(driver.id) ?? null;
    if (circuit?.tripped) {
      const mins = Math.max(1, Math.ceil((circuit.remainingMs ?? 0) / 60000));
      rejected.push({
        driverId: driver.id,
        reason: `已熔断：额度类失败（${circuit.reason ?? '积分/额度不足'}），冷却剩余约 ${mins} 分钟`,
      });
      continue;
    }

    // 硬约束 1：能力必须齐备
    const missing = requirements.filter((r) => !caps.has(r.id));
    if (missing.length) {
      rejected.push({ driverId: driver.id, reason: `缺能力：${missing.map((m) => m.id).join('、')}` });
      continue;
    }
    // 硬约束 2：能力等级不能低于任务要求
    const tooLow = requirements.filter((r) => (caps.get(r.id) ?? 0) < r.minLevel);
    if (tooLow.length) {
      rejected.push({
        driverId: driver.id,
        reason: `能力不足：${tooLow.map((r) => `${r.id} ${caps.get(r.id) ?? 0}<${r.minLevel}`).join('、')}`,
      });
      continue;
    }

    // 硬约束 3：探活失败不派单（宁可不做，也不要派给一个连不上的成员）
    const health = healthOf(driver.id) ?? null;
    if (health && health.ok === false) {
      rejected.push({ driverId: driver.id, reason: `探活失败：${health.detail ?? '不可用'}` });
      continue;
    }

    // 硬约束 4：并发已满（顺序执行时不会触发，为并行预留）
    const inFlight = inFlightOf(driver.id) ?? 0;
    if (maxConcurrent > 0 && inFlight >= maxConcurrent) {
      rejected.push({ driverId: driver.id, reason: `并发已满（${inFlight}/${maxConcurrent}）` });
      continue;
    }

    const fit = totalWeight > 0
      ? requirements.reduce((s, r) => s + r.weight * (caps.get(r.id) ?? 0), 0) / totalWeight
      : 1;

    // 硬约束 3.5：额度不可核实（creditProbe=ui-menu-only）不是「失败」，但绝不能和「已证实有钱」同分。
    // 用户的原话是「积分空了照样亮绿灯」——绿灯骗的不是眼睛，是路由：它按满分把这个成员塞进派单。
    // 这里只降权、不禁选：真正耗尽时 CircuitBreaker 仍会硬淘汰，这里负责「别把未知当已知」。
    const creditUnknown = health?.ok === true && health.creditProbe === 'ui-menu-only';

    const healthFactor = health?.ok === true
      ? (creditUnknown ? CREDIT_UNVERIFIED_FACTOR : 1)
      : UNPROBED_FACTOR;
    const headroom = maxConcurrent > 0 ? Math.max(0, 1 - inFlight / maxConcurrent) : 1;
    const load = Math.max(0, Number(loadOf(driver.id)) || 0);
    // 有界衰减：同分时摊派，但绝不压过能力差（详见 FAIRNESS_MAX_PENALTY 注释）
    const fairness = 1 - FAIRNESS_MAX_PENALTY * (load / (load + FAIRNESS_HALF_LOAD));
    const availability = healthFactor * headroom * fairness;

    const cost = Number.isFinite(Number(driver.cost)) && Number(driver.cost) > 0 ? Number(driver.cost) : 1;

    candidates.push({ driver, caps, fit, availability, healthFactor, headroom, fairness, load, inFlight, cost, health });
  }

  if (!candidates.length) {
    return { picked: null, ranked: [], rejected, weights, maxConcurrent };
  }

  const minCost = Math.min(...candidates.map((c) => c.cost));
  for (const c of candidates) {
    c.costScore = minCost / c.cost;
    c.score = weights.fit * c.fit + weights.availability * c.availability + weights.cost * c.costScore;
  }

  // 指定成员只改排序，不绕硬约束：它仍须通过能力、探活、并发三道关，
  // 过不了的成员压根不在 candidates 里，这里自然选不上它。
  const prefer = preferDriverId ? String(preferDriverId) : null;
  candidates.sort((a, b) => {
    if (prefer) {
      const ap = String(a.driver.id) === prefer ? 1 : 0;
      const bp = String(b.driver.id) === prefer ? 1 : 0;
      if (ap !== bp) return bp - ap;
    }
    return b.score - a.score
      || a.cost - b.cost
      || String(a.driver.id).localeCompare(String(b.driver.id));
  });

  const ranked = candidates.map((c) => ({
    driverId: c.driver.id,
    score: round4(c.score),
    fit: round4(c.fit),
    availability: round4(c.availability),
    cost: c.cost,
    costScore: round4(c.costScore),
    capabilityLevels: Object.fromEntries([...c.caps.entries()].map(([k, v]) => [k, round4(v)])),
    health: c.health?.ok === undefined ? '未探活' : (c.health.ok ? 'ok' : 'fail'),
    note: `${c.driver.id}：fit ${round4(c.fit)} × ${weights.fit} + avail ${round4(c.availability)} × ${weights.availability}`
      + ` + cost ${round4(c.costScore)} × ${weights.cost} = ${round4(c.score)}`,
  }));

  const top = candidates[0];
  return {
    picked: {
      driver: top.driver,
      score: round4(top.score),
      fit: round4(top.fit),
      availability: round4(top.availability),
      cost: top.cost,
      health: top.health,
    },
    ranked,
    rejected,
    weights,
    maxConcurrent,
  };
}
