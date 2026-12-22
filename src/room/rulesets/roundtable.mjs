/**
 * 圆桌规则集：2–5 人围绕同一议题轮流讨论，最后追加总结轮。
 *
 * 轮次结构：
 *  - 讨论轮：discussionRounds 轮，默认 2，最少 1，最多 5；
 *  - 总结轮：reviewRounds 轮，默认 1，最少 1，最多 3，每轮只由总结人一人发言。
 * 总轮数 = discussionRounds + reviewRounds。
 *
 * 不淘汰、不投票、不分阵营。总结轮仍是 speak，但只有 summarizer 一个座位有动作：
 * 2–5 人各复盘一遍是浪费轮次，讨论已经说完了，收尾该由一个人收。
 * 总结人不填时默认最后一位入座的人。
 */
import { RoomEngineError } from '../engine.mjs';

export const ROUNDTABLE_MIN_PLAYERS = 2;
export const ROUNDTABLE_MAX_PLAYERS = 5;
export const ROUNDTABLE_MIN_DISCUSSION_ROUNDS = 1;
export const ROUNDTABLE_MAX_DISCUSSION_ROUNDS = 5;
export const ROUNDTABLE_MIN_REVIEW_ROUNDS = 1;
export const ROUNDTABLE_MAX_REVIEW_ROUNDS = 3;

function intInRange(value, min, max, field) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new RoomEngineError(`${field} 必须是 ${min}–${max} 的整数：${value}`, 'config');
  }
  return n;
}

/**
 * 总结人：必须是本房间的参与者；不填默认最后一位。
 * 只做成员校验，不在这里改轮次——总结人是谁不影响总轮数。
 */
function resolveSummarizer(raw, order) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value) {
    if (!order.includes(value)) {
      throw new RoomEngineError(`总结人必须是本房间的参与者：${value}`, 'config');
    }
    return value;
  }
  return order.length ? order[order.length - 1] : null;
}

/** 从 config 解析轮次；maxRounds 保留为 discussionRounds 的旧别名。 */
export function resolveRounds(config = {}) {
  const discussionRaw = config.discussionRounds ?? config.maxRounds ?? 2;
  const discussionRounds = intInRange(
    discussionRaw,
    ROUNDTABLE_MIN_DISCUSSION_ROUNDS,
    ROUNDTABLE_MAX_DISCUSSION_ROUNDS,
    'discussionRounds（maxRounds）',
  );
  const reviewRounds = intInRange(
    config.reviewRounds ?? 1,
    ROUNDTABLE_MIN_REVIEW_ROUNDS,
    ROUNDTABLE_MAX_REVIEW_ROUNDS,
    'reviewRounds',
  );
  return { discussionRounds, reviewRounds, totalRounds: discussionRounds + reviewRounds };
}

export const roundtable = {
  id: 'roundtable',
  name: '圆桌讨论',
  lightPrompt: true,
  minPlayers: ROUNDTABLE_MIN_PLAYERS,
  maxPlayers: ROUNDTABLE_MAX_PLAYERS,

  create({ topic, participants, config = {}, roomId }) {
    const count = Array.isArray(participants) ? participants.length : 0;
    if (count < ROUNDTABLE_MIN_PLAYERS || count > ROUNDTABLE_MAX_PLAYERS) {
      throw new RoomEngineError(
        `圆桌人数必须是 ${ROUNDTABLE_MIN_PLAYERS}–${ROUNDTABLE_MAX_PLAYERS} 人：现在 ${count} 人`,
        'players',
      );
    }

    const rounds = resolveRounds(config);

    // driverId 只给主持人：公开事件带了就等于公布「谁扮演谁」
    const driverMap = Object.fromEntries(participants.map((p) => [p.id, p.driverId ?? null]));
    const seats = participants.map((p, i) => ({
      id: p.id,
      name: p.name ?? p.id,
      seat: p.seat ?? i + 1,
      persona: p.persona ?? '',
      // 职位是展示信息（席位卡要显示「名字 + 职位」），不参与任何规则判定
      title: p.title ?? '',
    }));
    const order = seats.slice().sort((a, b) => a.seat - b.seat).map((p) => p.id);
    // 主席：席位职位写「主席」的那一位，默认由管理层坐。
    // 主席不参与讨论轮轮流发言，只收尾——他要是在讨论轮里也要抢话，那不是主持是加塞。
    const chair = seats.find((s) => s.title === '主席')?.id ?? null;
    const discussOrder = chair ? order.filter((id) => id !== chair) : order;
    const summarizer = resolveSummarizer(config.summarizer ?? chair, order);
    const storedConfig = {
      ...rounds,
      // 旧字段保留在公开 config 里，旧客户端仍能读到「讨论轮数」
      maxRounds: rounds.discussionRounds,
      // 总结人与主席是展示信息（房间页要标出「谁主持、谁收尾」），不参与规则判定以外的任何事
      summarizer,
      chair,
    };
    const events = [
      {
        type: 'room.created',
        audience: 'all',
        payload: {
          roomId,
          topic,
          rulesetId: 'roundtable',
          config: storedConfig,
          participants: seats,
        },
      },
      // 发言顺序属于内部状态：单独走 moderator 事件，不进公开 payload
      {
        type: 'room.internal',
        audience: 'moderator',
        payload: { internal: { order, turnIndex: 0, driverMap, summarizer, chair } },
      },
      {
        type: 'room.started',
        audience: 'all',
        round: 1,
        phase: 'opening',
        payload: { round: 1, phase: 'opening', pending: null },
      },
      {
        type: 'phase.changed',
        audience: 'all',
        round: 1,
        phase: 'discussion',
        payload: {
          round: 1,
          phase: 'discussion',
          pending: { actorId: discussOrder[0] ?? order[0], actionType: 'speak', allowedActions: ['speak'] },
          internalPatch: { turnIndex: 0 },
        },
      },
    ];
    return { events };
  },

  /** 归约后重算 pending：状态里存的是「轮到第几个」，真正的 actor 由 order 算出来。 */
  rehydrate(state) {
    const rounds = resolveRounds(state.config ?? {});
    const round = state.round || 1;

    if (state.status !== 'running') return { ...state, pending: null };
    if (round > rounds.totalRounds) {
      return { ...state, pending: null, status: 'ended', endedReason: 'reviewComplete', winner: null };
    }
    if (state.phase !== 'discussion' && state.phase !== 'review') {
      return { ...state, pending: null };
    }

    const { order = [], summarizer = null, chair = null } = state.internal;
    // 「轮到谁」按本轮已发言者推导：turnIndex 在跨轮时容易与实际进度错位，
    // 一旦错位就会让同一个人重复发言，或者整轮卡在 pending=null。
    const done = new Set(state.events.filter((e) => e.type === 'speech' && e.round === round).map((e) => e.actorId));
    // 讨论轮主席不排队；总结轮只有一个人说话（没有主席就退回顾问收尾位）
    const discussOrder = chair ? order.filter((id) => id !== chair) : order;
    const speakers = state.phase === 'review'
      ? (summarizer ? [summarizer] : (chair ? [chair] : order))
      : discussOrder;
    const actorId = speakers.find((id) => !done.has(id));
    if (!actorId) return { ...state, pending: null };
    return {
      ...state,
      pending: { actorId, actionType: 'speak', allowedActions: ['speak'] },
    };
  },

  pending(state) {
    return state.pending;
  },

  /**
   * 主席可以打断：任何时刻都能发言，不受「轮到谁」限制。
   * 讨论本身不需要主席——他在不在，讨论都按座位顺序走；他在，只是多了随时插一句的权力。
   */
  canActOutOfTurn(state, actorId, action) {
    const chair = state?.internal?.chair ?? null;
    if (!chair || actorId !== chair) return false;
    return action?.action === 'speak';
  },

  validate(state, actorId, action) {
    if (!action || typeof action !== 'object') return { ok: false, error: '动作必须是对象' };
    if (action.action !== 'speak') return { ok: false, error: `圆桌只接受 speak，收到 ${action.action}` };
    if (typeof action.content !== 'string' || !action.content.trim()) {
      return { ok: false, error: 'speak 必须带非空 content' };
    }
    const me = state.participants.find((p) => p.id === actorId);
    if (!me) return { ok: false, error: `未知参与者：${actorId}` };
    if (!me.alive) return { ok: false, error: `${actorId} 已出局，不能发言` };
    return { ok: true };
  },

  apply(state, action, { now }) {
    const { order = [], turnIndex = 0, summarizer = null, chair = null } = state.internal;
    const nextIndex = turnIndex + 1;
    const events = [
      {
        type: 'speech',
        actorId: action.actorId,
        audience: 'all',
        round: state.round,
        phase: state.phase,
        payload: { content: action.content, internalPatch: { turnIndex: nextIndex } },
      },
    ];
    // 一轮说完就收尾。判断含本手，否则最后一人说完不会收尾。
    const spoken = new Set([
      ...state.events.filter((e) => e.type === 'speech' && e.round === state.round).map((e) => e.actorId),
      action.actorId,
    ]);
    // 和 rehydrate 保持同一套 speakers：讨论轮不含主席，总结轮只有一个人
    const discussOrder = chair ? order.filter((id) => id !== chair) : order;
    const speakers = state.phase === 'review'
      ? (summarizer ? [summarizer] : (chair ? [chair] : order))
      : discussOrder;
    if (speakers.every((id) => spoken.has(id))) {
      const endPhase = state.phase === 'review' ? 'review.end' : 'round.end';
      events.push({
        type: 'phase.changed',
        audience: 'all',
        round: state.round,
        phase: endPhase,
        payload: { round: state.round, phase: endPhase, pending: null },
      });
    }
    return { events };
  },

  /**
   * 圆桌没有胜负，只有「说完了」或「主持人关了」。
   * 讨论轮全部结束后进入复盘轮；复盘轮结束后才终局。
   */
  checkEnd(state) {
    const rounds = resolveRounds(state.config ?? {});
    if (state.phase !== 'round.end' && state.phase !== 'review.end') {
      return { over: false };
    }
    if (state.round >= rounds.totalRounds) {
      return { over: true, winner: null, reason: 'reviewComplete' };
    }
    const nextRound = state.round + 1;
    return {
      over: false,
      next: {
        round: nextRound,
        phase: nextRound <= rounds.discussionRounds ? 'discussion' : 'review',
      },
    };
  },

  /** 规则集自己推进阶段：引擎只负责调用，不猜规则。 */
  advance(state, { now }) {
    const end = this.checkEnd(state);
    if (end.over) {
      return [{
        type: 'game.ended',
        audience: 'all',
        round: state.round,
        phase: state.phase,
        payload: { winner: null, reason: end.reason },
      }];
    }
    const nextRound = end.next?.round ?? state.round;
    const nextPhase = end.next?.phase ?? state.phase;
    return [{
      type: 'phase.changed',
      audience: 'all',
      round: nextRound,
      phase: nextPhase,
      payload: {
        round: nextRound,
        phase: nextPhase,
        pending: null,
        internalPatch: { turnIndex: 0 },
      },
    }];
  },

  phaseName(phase) {
    return { opening: '开场', discussion: '讨论', review: '总结', 'round.end': '本轮结束', 'review.end': '总结完成' }[phase] ?? phase;
  },

  /** 精简派单用的一行规则：总结轮单独说明，其余压成一句。 */
  lightRule(view) {
    if (view?.room?.phase === 'review') return '总结轮：只你一人收尾，写成可执行清单，不复述原话。';
    return '圆桌：按座位轮流发言，给判断与理由，不复述别人。';
  },

  publicBrief(view) {
    if (view?.room?.phase === 'review') {
      return [
        '这是总结轮：本场只有你一个总结人发言，其他座位不再说话。',
        '写成可执行收尾：共识、剩余分歧（每条给判法）、遗漏与风险、下一步顺序；不复述原话。',
      ].join('\n');
    }
    return [
      '圆桌：按座位轮流发言，每轮每人一次；不淘汰、不投票。',
      '主席可随时插话（不占讨论轮）。',
      '目标是围绕议题给出判断与理由，不复述别人。',
    ].join('\n');
  },

  turnBrief(view) {
    if (view?.room?.phase === 'review') {
      return [
        '写一段收尾（就是这段话本身，会被公开）：共识一句、剩余分歧每条给判法、风险、下一步顺序。',
        '不要复述前面原话，不要写「大家好」。',
        '形状：{"action":"speak","content":"你的收尾"}',
      ].join('\n');
    }
    return [
      '说一段话：先给一句结论，再给最多三条理由；不复述别人；不超过 400 字。',
      '如果要反驳，直接点出反驳的是哪一句。',
      '形状：{"action":"speak","content":"你的发言"}',
    ].join('\n');
  },

  privateBrief() {
    return '';
  },

  privateOf(state, viewerId) {
    const me = state.participants.find((p) => p.id === viewerId);
    if (!me) return null;
    return { roleId: 'participant', team: 'neutral', notes: me.persona, teammates: [], known: {}, potions: null };
  },
};
