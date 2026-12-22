/**
 * 直聊规则集：最省事的一种会，一人一段，说完就散。
 *
 * 和圆桌的差别不在人数，在「仪式感」：
 *  - 没有主席位，没人主持、没人随时插话；
 *  - 不排总结轮，也不选谁收尾——该说的在自己的那一段里说完；
 *  - 不投票、不淘汰、不分阵营；
 *  - 按座位顺序一人一段，`passes` 遍（1–3，默认 1）之后就结束。
 *
 * 引擎只认「一次一个 pending」，所以这里不做并发抢话：
 * 真正的「自由发言」在这套串行管道里跑不起来（runner 见到 pending=null 就退出）。
 * 能做到的「直接」是把轮次和收尾砍掉，让人一次把结论说完。
 */
import { RoomEngineError } from '../engine.mjs';

export const DIRECT_MIN_PLAYERS = 2;
export const DIRECT_MAX_PLAYERS = 6;
export const DIRECT_MIN_PASSES = 1;
export const DIRECT_MAX_PASSES = 3;

/** 一遍里每人说多长。只写进提示词，不硬裁——裁掉会把结论裁断。 */
const SPEAK_HINT_CHARS = 240;

function intInRange(value, min, max, field) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new RoomEngineError(`${field} 必须是 ${min}–${max} 的整数：${value}`, 'config');
  }
  return n;
}

/** 从 config 解析遍数；maxRounds 作为旧别名保留，便于和圆桌共用前端字段。 */
export function resolvePasses(config = {}) {
  return intInRange(
    config.passes ?? config.maxRounds ?? 1,
    DIRECT_MIN_PASSES,
    DIRECT_MAX_PASSES,
    'passes',
  );
}

/** 本遍已发言的人。rehydrate 与 apply 共用这一套判断，否则会出现重复发言或卡住。 */
function spokenThisPass(state) {
  return new Set(
    state.events
      .filter((e) => e.type === 'speech' && e.round === state.round)
      .map((e) => e.actorId),
  );
}

function speakersOf(state) {
  return (state.internal?.order ?? []).slice();
}

export const direct = {
  id: 'direct',
  name: '直聊',
  lightPrompt: true,
  minPlayers: DIRECT_MIN_PLAYERS,
  maxPlayers: DIRECT_MAX_PLAYERS,

  create({ topic, participants, config = {}, roomId }) {
    const count = Array.isArray(participants) ? participants.length : 0;
    if (count < DIRECT_MIN_PLAYERS || count > DIRECT_MAX_PLAYERS) {
      throw new RoomEngineError(
        `直聊人数必须是 ${DIRECT_MIN_PLAYERS}–${DIRECT_MAX_PLAYERS} 人：现在 ${count} 人`,
        'players',
      );
    }
    const passes = resolvePasses(config);

    // driverId 只给主持人：公开事件带了就等于公布「谁用什么工具说的」
    const driverMap = Object.fromEntries(participants.map((p) => [p.id, p.driverId ?? null]));
    const seats = participants.map((p, i) => ({
      id: p.id,
      name: p.name ?? p.id,
      seat: p.seat ?? i + 1,
      persona: p.persona ?? '',
      // 职位在直聊里可留空：没有主席，也就不需要给谁挂头衔
      title: p.title ?? '',
    }));
    const order = seats.slice().sort((a, b) => a.seat - b.seat).map((p) => p.id);
    const first = order[0] ?? null;
    const storedConfig = { passes, maxRounds: passes, speakHintChars: SPEAK_HINT_CHARS };

    const events = [
      {
        type: 'room.created',
        audience: 'all',
        payload: {
          roomId,
          topic,
          rulesetId: 'direct',
          config: storedConfig,
          participants: seats,
        },
      },
      {
        type: 'room.internal',
        audience: 'moderator',
        payload: { internal: { order, turnIndex: 0, driverMap } },
      },
      {
        type: 'room.started',
        audience: 'all',
        round: 1,
        phase: 'talk',
        payload: { round: 1, phase: 'talk', pending: null },
      },
      {
        type: 'phase.changed',
        audience: 'all',
        round: 1,
        phase: 'talk',
        payload: {
          round: 1,
          phase: 'talk',
          pending: first ? { actorId: first, actionType: 'speak', allowedActions: ['speak'] } : null,
          internalPatch: { turnIndex: 0 },
        },
      },
    ];
    return { events };
  },

  /** 归约后重算 pending：只认「本遍谁还没说」，不依赖 turnIndex。 */
  rehydrate(state) {
    const passes = resolvePasses(state.config ?? {});
    const round = state.round || 1;

    if (state.status !== 'running') return { ...state, pending: null };
    if (round > passes) {
      return { ...state, pending: null, status: 'ended', endedReason: 'directComplete', winner: null };
    }
    if (state.phase !== 'talk') return { ...state, pending: null };

    const done = spokenThisPass(state);
    const actorId = speakersOf(state).find((id) => !done.has(id));
    if (!actorId) return { ...state, pending: null };
    return {
      ...state,
      pending: { actorId, actionType: 'speak', allowedActions: ['speak'] },
    };
  },

  pending(state) {
    return state.pending;
  },

  /** 直聊没有主席，谁都不能插队：轮到谁就是谁。 */
  canActOutOfTurn() {
    return false;
  },

  validate(state, actorId, action) {
    if (!action || typeof action !== 'object') return { ok: false, error: '动作必须是对象' };
    if (action.action !== 'speak') return { ok: false, error: `直聊只接受 speak，收到 ${action.action}` };
    if (typeof action.content !== 'string' || !action.content.trim()) {
      return { ok: false, error: 'speak 必须带非空 content' };
    }
    const me = state.participants.find((p) => p.id === actorId);
    if (!me) return { ok: false, error: `未知参与者：${actorId}` };
    if (!me.alive) return { ok: false, error: `${actorId} 已出局，不能发言` };
    return { ok: true };
  },

  apply(state, action, { now }) {
    const nextIndex = (state.internal?.turnIndex ?? 0) + 1;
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
    // 判断含本手：否则最后一位说完这一遍不会收口
    const spoken = spokenThisPass(state);
    spoken.add(action.actorId);
    const speakers = speakersOf(state);
    if (speakers.length && speakers.every((id) => spoken.has(id))) {
      events.push({
        type: 'phase.changed',
        audience: 'all',
        round: state.round,
        phase: 'talk.end',
        payload: { round: state.round, phase: 'talk.end', pending: null },
      });
    }
    return { events };
  },

  /** 直聊没有胜负，只有「说完了」或「主持人关了」。 */
  checkEnd(state) {
    if (state.phase !== 'talk.end') return { over: false };
    const passes = resolvePasses(state.config ?? {});
    if (state.round >= passes) {
      return { over: true, winner: null, reason: 'directComplete' };
    }
    return { over: false, next: { round: state.round + 1, phase: 'talk' } };
  },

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
    return { talk: '直聊发言', 'talk.end': '本遍结束' }[phase] ?? phase;
  },

  /** 精简派单用的一行规则：保留「直聊」与遍数，删掉整段套话。 */
  lightRule(view) {
    const passes = resolvePasses(view?.room?.config ?? { passes: 1 });
    const limit = Number(view?.room?.config?.speakHintChars ?? SPEAK_HINT_CHARS);
    const base = `直聊：按座位一人一段，先判断后理由，不复述，约 ${limit} 字。`;
    return passes > 1 ? `${base}共 ${passes} 遍，这是第 ${view?.room?.round ?? 1} 遍。` : base;
  },

  publicBrief(view) {
    const passes = resolvePasses(view?.room?.config ?? { passes: 1 });
    const round = view?.room?.round ?? 1;
    const limit = Number(view?.room?.config?.speakHintChars ?? SPEAK_HINT_CHARS);
    const lines = [
      `直聊：按座位一人一段，每人一次；不投票、不总结。控制在 ${limit} 字左右。`,
      '先给判断，再给关键理由；不复述别人、不客套、不说「我同意上面」；要反驳就点明反驳哪一点。',
    ];
    if (passes > 1) {
      lines.push(round <= 1
        ? `这场共 ${passes} 遍：这一遍把结论立起来，后面几遍只补缺口。`
        : `这是第 ${round}/${passes} 遍：只补上一遍没讲清或要修正的部分，不要重述。`);
    }
    return lines.join('\n');
  },

  turnBrief() {
    return [
      '说一段话（会直接公开）：结论一句，理由最多三条；要反驳就点明是哪一句。',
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
