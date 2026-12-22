/**
 * 房间引擎：校验 → 应用 → 追加事件 → 推进 pending → 检查终局。
 *
 * 引擎不关心规则细节，只负责把规则集产出的事件落进状态。
 * 状态一律由 reduce 从事件算出来，不做就地修改——
 * 这样回放与实时运行走同一条代码路径，回放一致才有保证。
 */
import { makeEvent, isVisibleTo, assertReplayable, RoomEventError } from './events.mjs';

export class RoomEngineError extends Error {
  constructor(message, code = 'engine') {
    super(message);
    this.name = 'RoomEngineError';
    this.code = code;
  }
}

/** 空状态。回放从它开始归约。 */
export function emptyState() {
  return {
    id: null,
    topic: null,
    rulesetId: null,
    status: 'running',
    round: 0,
    phase: null,
    participants: [],
    config: {},
    winner: null,
    endedReason: null,
    pending: null,
    events: [],
    // 以下是规则集的私有工作区：随事件归约出来，不进公开投影
    internal: {},
  };
}

/** 参与者公开投影：roleId/team/private 绝不能出现在这里。 */
function publicParticipant(p) {
  return { id: p.id, name: p.name, seat: p.seat, persona: p.persona, alive: p.alive };
}

function participantOf(state, id) {
  return state.participants.find((p) => p.id === id) ?? null;
}

/**
 * 把一个事件归约进状态。
 * 每个分支只做「这个事件改变了什么」，不推断后续——后续由规则集 apply 决定。
 */
function reduce(state, event) {
  const next = {
    ...state,
    participants: state.participants.map((p) => ({ ...p, private: { ...(p.private ?? {}) } })),
    internal: { ...state.internal },
    events: [...state.events, event],
  };
  const { type, payload } = event;

  switch (type) {
    case 'room.created': {
      next.id = payload.roomId;
      next.topic = payload.topic;
      next.rulesetId = payload.rulesetId;
      next.config = { ...payload.config };
      next.participants = (payload.participants ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        seat: p.seat,
        persona: p.persona ?? '',
        // 职位只是展示信息：跟着 room.created 落进状态，供席位卡显示
        title: p.title ?? '',
        roleId: null,
        team: null,
        alive: true,
        private: {},
      }));
      next.internal = {};
      break;
    }
    case 'room.internal': {
      next.internal = { ...(payload.internal ?? {}) };
      // driverMap 只在 moderator 事件里：回填到 state 供落盘 meta 用，公开投影不含它
      const map = payload.internal?.driverMap;
      if (map) {
        next.participants = next.participants.map((p) => ({ ...p, driverId: map[p.id] ?? p.driverId ?? null }));
      }
      break;
    }
    case 'role.assigned': {
      for (const a of payload.assignments ?? []) {
        const p = participantOf(next, a.id);
        if (p) { p.roleId = a.roleId; p.team = a.team; p.private = { ...(a.private ?? {}) }; }
      }
      break;
    }
    case 'teammates.revealed': {
      next.internal.teammates = { ...(payload.teammates ?? {}) };
      break;
    }
    case 'room.started': {
      next.status = 'running';
      next.round = payload.round ?? 1;
      next.phase = payload.phase ?? null;
      next.pending = payload.pending ?? null;
      break;
    }
    case 'phase.changed': {
      next.round = payload.round ?? next.round;
      next.phase = payload.phase ?? next.phase;
      next.pending = payload.pending ?? null;
      break;
    }
    case 'speech':
    case 'vote.cast':
    case 'vote.resolved':
    case 'night.action':
    case 'night.result':
    case 'action.rejected':
      // 这些事件不改结构状态，规则集自己的工作区由 payload 里的 internalPatch 推进
      if (payload.internalPatch) next.internal = { ...next.internal, ...payload.internalPatch };
      break;
    case 'player.died': {
      const p = participantOf(next, payload.id);
      if (p) p.alive = false;
      if (payload.internalPatch) next.internal = { ...next.internal, ...payload.internalPatch };
      break;
    }
    case 'role.revealed': {
      for (const a of payload.assignments ?? []) {
        const p = participantOf(next, a.id);
        if (p) { p.roleId = a.roleId; p.team = a.team; }
      }
      break;
    }
    case 'game.ended': {
      next.status = 'ended';
      next.winner = payload.winner ?? null;
      next.endedReason = payload.reason ?? null;
      next.pending = null;
      if (payload.assignments) {
        for (const a of payload.assignments) {
          const p = participantOf(next, a.id);
          if (p) { p.roleId = a.roleId; p.team = a.team; }
        }
      }
      break;
    }
    default:
      throw new RoomEngineError(`未知事件类型：${type}`, 'unknown-event');
  }
  return next;
}

/** 从事件流重建状态。断号/重复/未知类型由 assertReplayable 拦在前面。 */
export function replay(events, ruleset) {
  assertReplayable(events);
  let state = emptyState();
  for (const e of events) state = reduce(state, e);
  if (ruleset?.rehydrate) state = ruleset.rehydrate(state);
  return state;
}

/** 建房间：规则集 create 产出初始状态与首批事件，引擎负责落成事件流。 */
export function createRoom({ ruleset, topic, participants, config = {}, random, now, roomId }) {
  const created = ruleset.create({ topic, participants, config, random, now, roomId });
  const state = emptyState();
  let seq = 1;
  const events = [];
  for (const draft of created.events) {
    const e = makeEvent({ seq, at: now, ...draft });
    events.push(e);
    seq += 1;
  }
  let next = state;
  for (const e of events) next = reduce(next, e);
  if (ruleset.rehydrate) next = ruleset.rehydrate(next);
  return { state: next, events };
}

/**
 * 提交一个动作。
 * 非法动作必须「拒绝且状态不变」：只有 action.rejected 事件被追加，其余一律不动。
 * 拒绝也留痕，否则「为什么这一手没生效」无从排查。
 */
export function submitAction(state, ruleset, actorId, action, { now, seq }) {
  if (state.status !== 'running') {
    return reject(state, ruleset, actorId, action, '房间已结束，不能再行动', { now, seq });
  }
  const pending = state.pending;
  if (!pending) {
    return reject(state, ruleset, actorId, action, '当前没有待办动作', { now, seq });
  }
  if (pending.actorId !== actorId) {
    // 规则集可以允许「插话」：主席随时能说，不受当前 pending 限制（打断）。
    // 这是引擎唯一的开口，规则集不声明就还是严格轮流。
    const bypass = typeof ruleset.canActOutOfTurn === 'function'
      && ruleset.canActOutOfTurn(state, actorId, action);
    if (!bypass) {
      return reject(state, ruleset, actorId, action, `还没轮到 ${actorId}（当前是 ${pending.actorId}）`, { now, seq });
    }
  }
  const check = ruleset.validate(state, actorId, action);
  if (!check.ok) {
    return reject(state, ruleset, actorId, action, check.error, { now, seq });
  }
  // 规则集的 apply 靠 action.actorId 写事件；这里补上，调用方不必自己塞一遍。
  const withActor = { ...action, actorId };
  const applied = ruleset.apply(state, withActor, { now });
  let next = state;
  const events = [];
  let nextSeq = seq;
  for (const draft of applied.events) {
    const e = makeEvent({ seq: nextSeq, at: now, ...draft });
    events.push(e);
    next = reduce(next, e);
    nextSeq += 1;
  }
  if (ruleset.rehydrate) next = ruleset.rehydrate(next);

  // 本手落定后推进阶段：规则集自己决定是收尾、开下一轮，还是什么都不做。
  // 必须循环到稳定——夜间结算会连发 night.result 与 day.announce，
  // 而 day.announce 自己还要再推进一次才进 discussion；只调一次会卡在 pending=null。
  if (next.status === 'running' && ruleset.advance) {
    for (let guard = 0; guard < 20; guard += 1) {
      if (next.status !== 'running' || next.pending) break;
      const drafts = ruleset.advance(next, { now });
      if (!drafts?.length) break;
      for (const draft of drafts) {
        const e = makeEvent({ seq: nextSeq, at: now, ...draft });
        events.push(e);
        next = reduce(next, e);
        nextSeq += 1;
      }
      if (ruleset.rehydrate) next = ruleset.rehydrate(next);
    }
  }
  return { ok: true, state: next, events, nextSeq };
}

function reject(state, ruleset, actorId, action, reason, { now, seq }) {
  const event = makeEvent({
    seq,
    at: now,
    type: 'action.rejected',
    actorId,
    round: state.round,
    phase: state.phase,
    payload: { action, reason },
  });
  const next = reduce(state, event);
  return { ok: false, state: next, events: [event], nextSeq: seq + 1, error: reason };
}

/**
 * 某视角下能看到什么。
 * 这是唯一对外的状态出口：公开投影在这里定死，规则集的 private 只能通过 ruleset.privateOf 注入。
 */
export function viewFor(state, ruleset, viewerId) {
  const priv = ruleset?.privateOf ? ruleset.privateOf(state, viewerId) : null;
  return {
    room: {
      id: state.id,
      topic: state.topic,
      rulesetId: state.rulesetId,
      status: state.status,
      round: state.round,
      phase: state.phase,
      winner: state.winner,
      endedReason: state.endedReason,
      // config 本来就在 room.created 里公开过（roundtable 的 rounds/chair、直聊的 passes），
      // 规则集的提示词要按它写轮次说明，所以投影里带上，不另开私有通道。
      config: { ...(state.config ?? {}) },
    },
    participants: state.participants.map(publicParticipant),
    history: state.events.filter((e) => isVisibleTo(e, viewerId)),
    private: priv,
    pending: state.pending,
  };
}

export { RoomEventError };
