/**
 * 房间事件模型。
 *
 * 事件日志是唯一事实源：状态不直接改，一律由事件归约得到。
 * 所以这里必须把「可见性」写死在类型上——audience 决定谁能看见，
 * 一旦落盘后被改写，回放出来的历史就会泄密。
 */

/** 全部事件类型。新增类型必须同时更新 replay 的归约分支，否则回放会静默丢事件。 */
export const EVENT_TYPES = Object.freeze([
  'room.created',
  'room.internal',
  'role.assigned',
  'teammates.revealed',
  'room.started',
  'phase.changed',
  'speech',
  'vote.cast',
  'vote.resolved',
  'night.action',
  'night.result',
  'player.died',
  'role.revealed',
  'game.ended',
  'action.rejected',
]);

/** 事件默认给谁看。写死在这里而不是让调用方传，避免「忘记传 audience」变成公开泄露。 */
const DEFAULT_AUDIENCE = {
  'room.created': 'all',
  // internal 含药水、验人表、夜间字段：一旦公开，任何视角都能读到别人的秘密
  'room.internal': 'moderator',
  'role.assigned': 'moderator',
  'teammates.revealed': 'moderator',
  'room.started': 'all',
  'phase.changed': 'all',
  speech: 'all',
  'vote.cast': 'all',
  'vote.resolved': 'all',
  'night.action': 'moderator',
  'night.result': 'all',
  'player.died': 'all',
  'role.revealed': 'all',
  'game.ended': 'all',
  'action.rejected': 'moderator',
};

export class RoomEventError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RoomEventError';
  }
}

/**
 * 造一个事件。seq 由调用方给（引擎按顺序递增），这里不自己算——
 * 自己算会在并发追加时撞号，而撞号必须报错而不是覆盖。
 */
export function makeEvent({ seq, at, type, actorId = null, audience, round = 0, phase = null, payload = {} }) {
  if (!EVENT_TYPES.includes(type)) throw new RoomEventError(`未知事件类型：${type}`);
  if (!Number.isInteger(seq) || seq < 1) throw new RoomEventError(`seq 必须是 >=1 的整数：${seq}`);
  const resolved = audience ?? DEFAULT_AUDIENCE[type];
  if (resolved !== 'all' && resolved !== 'moderator' && !Array.isArray(resolved)) {
    throw new RoomEventError(`audience 必须是 'all' | 'moderator' | [id...]：${resolved}`);
  }
  if (Array.isArray(resolved) && resolved.some((id) => typeof id !== 'string' || !id)) {
    throw new RoomEventError('audience 数组里的 id 必须是非空字符串');
  }
  return {
    seq,
    at,
    type,
    actorId,
    audience: Array.isArray(resolved) ? [...resolved] : resolved,
    round,
    phase,
    payload,
  };
}

/** 事件对某个 viewer 是否可见。主持人（viewerId 为 null）看全量。 */
export function isVisibleTo(event, viewerId) {
  if (viewerId === null || viewerId === undefined) return true;
  const { audience } = event;
  if (audience === 'all') return true;
  if (audience === 'moderator') return false;
  return audience.includes(viewerId);
}

/**
 * 校验一段事件流能否安全回放。
 * 断号、重复、乱序都必须报错：静默跳过会让回放出的状态与当时不一致，
 * 而这种不一致极难排查（历史看起来完整，状态却是错的）。
 */
export function assertReplayable(events) {
  if (!Array.isArray(events)) throw new RoomEventError('事件流必须是数组');
  const seen = new Set();
  let expected = 1;
  for (const e of events) {
    if (!e || typeof e !== 'object') throw new RoomEventError('事件流里有非对象元素');
    if (!EVENT_TYPES.includes(e.type)) throw new RoomEventError(`未知事件类型：${e.type}`);
    if (seen.has(e.seq)) throw new RoomEventError(`seq 重复：${e.seq}`);
    if (e.seq !== expected) throw new RoomEventError(`seq 断号：期望 ${expected}，实际 ${e.seq}`);
    seen.add(e.seq);
    expected += 1;
  }
  return true;
}
