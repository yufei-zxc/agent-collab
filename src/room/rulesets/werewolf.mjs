/**
 * 狼人杀规则集（6 人默认局：2 狼、1 预言家、1 女巫、2 村民）。
 *
 * 隐藏身份是本规则集存在的理由，所以私密信息一律走 audience 限定：
 * 狼队互认、预言家验人、女巫药水都只发给该看的人，
 * 天亮公告只说「谁死了」，不说死因和身份。
 */
import { RoomEngineError } from '../engine.mjs';

const ROLES = ['werewolf', 'seer', 'witch', 'villager'];

/** 角色中文名：走给 Agent 的 prompt 时不再裸露 werewolf / villager 这种内部 id。 */
const ROLE_NAMES = { werewolf: '狼人', seer: '预言家', witch: '女巫', villager: '村民' };

/** 阶段中文名：派单标题和 prompt 都用它，不再把 night.wolves 这种内部 id 直接给 Agent 看。 */
const PHASE_NAMES = {
  'night.wolves': '夜间·狼人刀',
  'night.seer': '夜间·预言家验人',
  'night.witch': '夜间·女巫用药',
  'night.resolve': '夜间结算',
  'day.announce': '天亮公告',
  'day.discussion': '白天发言',
  'day.vote': '白天投票',
  'day.vote_result': '投票结算',
};

/** 阶段切换事件。抽成函数是因为每个 apply 分支都要发，漏写 pending 会卡死引擎。 */
function phaseEvent(state, phase) {
  // 公开事件绝不带 internalPatch：验人结果、药水、票数都是私密状态，
  // 一旦随 phase.changed 广播出去，隐藏身份就形同虚设。
  return {
    type: 'phase.changed',
    audience: 'all',
    round: state.round,
    phase,
    payload: { round: state.round, phase, pending: null },
  };
}

/** 终局事件。身份表是否公开由配置决定，这是显式选择而非默认泄露。 */
function endEvent(state, winner, reason, participantsAfter) {
  const payload = { winner, reason };
  if (state.config.revealRolesOnEnd !== false) {
    payload.assignments = participantsAfter.map((p) => ({ id: p.id, roleId: p.roleId, team: p.team }));
  }
  return { type: 'game.ended', audience: 'all', round: state.round, phase: state.phase, payload };
}

/** 从 start 起找第一个存活者的下标；全死返回 -1。死亡必须跳过，否则整轮卡住。 */
function nextAliveIndex(order, aliveIds, start) {
  for (let i = start; i < order.length; i += 1) {
    if (aliveIds.includes(order[i])) return i;
  }
  return -1;
}

/** 本轮票数：从 vote.cast 事件推导，不依赖 internal 累积。 */
function votesOf(state) {
  const votes = {};
  for (const e of state.events) {
    if (e.type === 'vote.cast' && e.round === state.round) votes[e.actorId] = e.payload.targetId ?? null;
  }
  return votes;
}

export const werewolf = {
  id: 'werewolf',
  name: '狼人杀',
  minPlayers: 4,
  maxPlayers: 12,

  create({ topic, participants, config = {}, random, roomId }) {
    const n = participants.length;
    if (n < this.minPlayers) throw new RoomEngineError(`狼人杀至少 ${this.minPlayers} 人：${n}`, 'config');
    const composition = config.roles ?? ['werewolf', 'werewolf', 'seer', 'witch', 'villager', 'villager'];
    if (composition.length !== n) {
      throw new RoomEngineError(`角色数 ${composition.length} 与人数 ${n} 不一致`, 'config');
    }
    for (const r of composition) {
      if (!ROLES.includes(r)) throw new RoomEngineError(`未知角色：${r}`, 'config');
    }
    const maxRounds = Number(config.maxRounds ?? 6);
    if (!Number.isInteger(maxRounds) || maxRounds < 1) {
      throw new RoomEngineError(`maxRounds 必须是 >=1 的整数：${config.maxRounds}`, 'config');
    }

    // driverId 只给主持人：公开事件带了就等于公布「谁扮演谁」
    const driverMap = Object.fromEntries(participants.map((p) => [p.id, p.driverId ?? null]));
    const seats = participants.map((p, i) => ({
      id: p.id,
      name: p.name ?? p.id,
      seat: p.seat ?? i + 1,
      persona: p.persona ?? '',
    }));
    // 洗牌用注入的 random：同一 seed 必须得到同一身份表，否则测试不可复现
    const pool = composition.slice();
    for (let i = pool.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const assignments = seats.map((p, i) => ({
      id: p.id,
      roleId: pool[i],
      team: pool[i] === 'werewolf' ? 'wolf' : 'village',
      private: {},
    }));

    const wolves = assignments.filter((a) => a.team === 'wolf').map((a) => a.id);
    const order = seats.slice().sort((a, b) => a.seat - b.seat).map((p) => p.id);

    const events = [
      {
        type: 'room.created',
        audience: 'all',
        payload: {
          roomId,
          topic,
          rulesetId: 'werewolf',
          config: {
            maxRounds,
            tie: config.tie ?? 'no_exile',
            revealRoleOnDeath: config.revealRoleOnDeath === true,
            // 终局揭示身份必须是显式选择：默认不揭示（设计文档 3.5）
            revealRolesOnEnd: config.revealRolesOnEnd === true,
            witchSelfSave: config.witchSelfSave ?? 'firstNight',
          },
          participants: seats,
        },
      },
      // 药水、验人表、夜间字段都是秘密：单独走 moderator 事件，绝不进公开 payload
      {
        type: 'room.internal',
        audience: 'moderator',
        payload: {
          internal: {
            order,
            turnIndex: 0,
            night: { kill: null, seerTarget: null, witchMode: null, witchTarget: null },
            votes: {},
            potions: { save: 1, poison: 1 },
            known: {},
            driverMap,
          },
        },
      },
      // role.assigned 是私密事件：audience 由引擎按 assignments 逐条展开，
      // 这里先给 moderator，展开在下面用 audience 数组重发。
      ...assignments.map((a) => ({
        type: 'role.assigned',
        actorId: a.id,
        audience: [a.id],
        payload: { assignments: [a] },
      })),
      ...wolves.map((id) => ({
        type: 'teammates.revealed',
        actorId: id,
        audience: wolves,
        payload: { teammates: { [id]: wolves } },
      })),
      {
        type: 'room.started',
        audience: 'all',
        round: 1,
        phase: 'night.wolves',
        payload: { round: 1, phase: 'night.wolves' },
      },
    ];
    return { events };
  },

  rehydrate(state) {
    if (state.status !== 'running') return { ...state, pending: null };
    const internal = state.internal ?? {};
    const order = internal.order ?? [];
    const alive = state.participants.filter((p) => p.alive);
    const aliveIds = alive.map((p) => p.id);
    const byRole = (role) => alive.filter((p) => p.roleId === role).map((p) => p.id);
    const round = state.round || 1;
    const base = { round, phase: state.phase };
    const mk = (actorId, actionType, allowedActions) => ({ actorId, actionType, allowedActions });

    switch (state.phase) {
      case 'night.wolves': {
        const wolves = byRole('werewolf');
        if (!wolves.length) return { ...state, ...base, pending: null };
        // 狼人共同决定，由第一个存活狼人代投（规格 5.3）
        return { ...state, ...base, pending: mk(wolves[0], 'night_kill', ['night_kill']) };
      }
      case 'night.seer': {
        const seers = byRole('seer');
        if (!seers.length) return { ...state, ...base, pending: null };
        return { ...state, ...base, pending: mk(seers[0], 'seer_check', ['seer_check']) };
      }
      case 'night.witch': {
        const witches = byRole('witch');
        if (!witches.length) return { ...state, ...base, pending: null };
        return { ...state, ...base, pending: mk(witches[0], 'witch', ['witch', 'pass']) };
      }
      case 'night.resolve':
        return { ...state, ...base, pending: null };
      case 'day.announce':
        return { ...state, ...base, pending: null };
      case 'day.discussion': {
        // 「轮到谁」按本轮已发言的存活者推导，而不是按 order 下标：
        // 下标在有死者时与存活序列不对齐，会让同一个人重复发言或整轮卡死。
        const done = new Set(state.events.filter((e) => e.type === 'speech' && e.round === round).map((e) => e.actorId));
        const next = order.find((id) => aliveIds.includes(id) && !done.has(id));
        if (!next) return { ...state, ...base, pending: null };
        return { ...state, ...base, pending: mk(next, 'speak', ['speak']) };
      }
      case 'day.vote': {
        const votes = votesOf(state);
        const next = order.find((id) => aliveIds.includes(id) && !Object.prototype.hasOwnProperty.call(votes, id));
        if (!next) return { ...state, ...base, pending: null };
        return { ...state, ...base, pending: mk(next, 'vote', ['vote', 'pass']) };
      }
      case 'day.vote_result':
        return { ...state, ...base, pending: null };
      default:
        return { ...state, ...base, pending: null };
    }
  },

  pending(state) {
    return state.pending;
  },

  validate(state, actorId, action) {
    if (!action || typeof action !== 'object') return { ok: false, error: '动作必须是对象' };
    const me = state.participants.find((p) => p.id === actorId);
    if (!me) return { ok: false, error: `未知参与者：${actorId}` };
    if (!me.alive) return { ok: false, error: `${actorId} 已出局，不能行动` };
    const alive = state.participants.filter((p) => p.alive);
    const targetOk = (id, selfAllowed = false) => {
      if (typeof id !== 'string' || !id) return '目标必须是参与者 id';
      const t = state.participants.find((p) => p.id === id);
      if (!t) return `目标不存在：${id}`;
      if (!t.alive) return `目标已出局：${id}`;
      if (!selfAllowed && id === actorId) return '不能选自己';
      return null;
    };

    switch (state.phase) {
      case 'night.wolves': {
        if (action.action !== 'night_kill') return { ok: false, error: `当前阶段只接受 night_kill，收到 ${action.action}` };
        if (me.roleId !== 'werewolf') return { ok: false, error: '只有狼人能击杀' };
        const err = targetOk(action.targetId);
        if (err) return { ok: false, error: err };
        const t = state.participants.find((p) => p.id === action.targetId);
        if (t.team === 'wolf') return { ok: false, error: '不能杀狼队友' };
        return { ok: true };
      }
      case 'night.seer': {
        if (action.action !== 'seer_check') return { ok: false, error: `当前阶段只接受 seer_check，收到 ${action.action}` };
        if (me.roleId !== 'seer') return { ok: false, error: '只有预言家能验人' };
        const err = targetOk(action.targetId);
        return err ? { ok: false, error: err } : { ok: true };
      }
      case 'night.witch': {
        if (action.action === 'pass') return { ok: true };
        if (action.action !== 'witch') return { ok: false, error: `当前阶段只接受 witch 或 pass，收到 ${action.action}` };
        if (me.roleId !== 'witch') return { ok: false, error: '只有女巫能用药' };
        const mode = action.mode;
        if (mode !== 'save' && mode !== 'poison') return { ok: false, error: `女巫 mode 必须是 save|poison：${mode}` };
        const potions = state.internal.potions ?? { save: 0, poison: 0 };
        if (mode === 'save' && potions.save < 1) return { ok: false, error: '解药已用完' };
        if (mode === 'poison' && potions.poison < 1) return { ok: false, error: '毒药已用完' };
        const err = targetOk(action.targetId, mode === 'save');
        if (err) return { ok: false, error: err };
        if (mode === 'save') {
          const selfSave = state.config.witchSelfSave ?? 'firstNight';
          if (action.targetId === actorId && !(selfSave === 'always' || (selfSave === 'firstNight' && state.round === 1))) {
            return { ok: false, error: '女巫本夜不能自救' };
          }
        }
        return { ok: true };
      }
      case 'day.discussion': {
        if (action.action !== 'speak') return { ok: false, error: `当前阶段只接受 speak，收到 ${action.action}` };
        if (typeof action.content !== 'string' || !action.content.trim()) {
          return { ok: false, error: 'speak 必须带非空 content' };
        }
        return { ok: true };
      }
      case 'day.vote': {
        if (action.action === 'pass') return { ok: true };
        if (action.action !== 'vote') return { ok: false, error: `当前阶段只接受 vote 或 pass，收到 ${action.action}` };
        const err = targetOk(action.targetId);
        return err ? { ok: false, error: err } : { ok: true };
      }
      default:
        return { ok: false, error: `当前阶段 ${state.phase} 不接受动作` };
    }
  },

  apply(state, action, { now }) {
    const internal = state.internal ?? {};
    const order = internal.order ?? [];
    const round = state.round;
    const events = [];
    const patch = {};

    switch (state.phase) {
      case 'night.wolves': {
        patch.night = { ...(internal.night ?? {}), kill: action.targetId };
        events.push({
          type: 'night.action',
          actorId: action.actorId,
          audience: state.participants.filter((p) => p.team === 'wolf' && p.alive).map((p) => p.id),
          round,
          phase: 'night.wolves',
          payload: { kind: 'kill', targetId: action.targetId, internalPatch: patch },
        });
        events.push(phaseEvent(state, 'night.seer', patch));
        return { events };
      }
      case 'night.seer': {
        const t = state.participants.find((p) => p.id === action.targetId);
        const known = { ...(internal.known ?? {}), [action.actorId]: { ...((internal.known ?? {})[action.actorId] ?? {}), [action.targetId]: t.team } };
        patch.known = known;
        events.push({
          type: 'night.action',
          actorId: action.actorId,
          audience: [action.actorId],
          round,
          phase: 'night.seer',
          payload: { kind: 'seer', targetId: action.targetId, team: t.team, internalPatch: patch },
        });
        events.push(phaseEvent(state, 'night.witch', patch));
        return { events };
      }
      case 'night.witch': {
        if (action.action === 'pass') {
          patch.night = { ...(internal.night ?? {}), witchMode: 'pass', witchTarget: null };
        } else {
          const potions = { ...(internal.potions ?? { save: 1, poison: 1 }) };
          if (action.mode === 'save') potions.save -= 1; else potions.poison -= 1;
          patch.potions = potions;
          patch.night = { ...(internal.night ?? {}), witchMode: action.mode, witchTarget: action.targetId };
        }
        events.push({
          type: 'night.action',
          actorId: action.actorId,
          audience: [action.actorId],
          round,
          phase: 'night.witch',
          payload: { kind: 'witch', mode: action.action === 'pass' ? 'pass' : action.mode, targetId: action.targetId ?? null, internalPatch: patch },
        });
        events.push(phaseEvent(state, 'night.resolve', patch));
        return { events };
      }
      case 'day.discussion': {
        const nextIndex = (internal.turnIndex ?? 0) + 1;
        events.push({
          type: 'speech',
          actorId: action.actorId,
          audience: 'all',
          round,
          phase: 'day.discussion',
          payload: { content: action.content },
        });
        // 结束判断与 rehydrate 同口径：本轮已有多少存活者发言（含本手）。
        // 用 turnIndex 比下标会在有死者时错位——这正是「有人重复发言」的根因。
        const aliveOrder = order.filter((id) => state.participants.find((p) => p.id === id)?.alive);
        const spoken = new Set([
          ...state.events.filter((e) => e.type === 'speech' && e.round === round).map((e) => e.actorId),
          action.actorId,
        ]);
        if (aliveOrder.every((id) => spoken.has(id))) {
          events.push(phaseEvent(state, 'day.vote', { turnIndex: 0, votes: {} }));
        }
        return { events };
      }
      case 'day.vote': {
        // 票数不落 internal：这条事件本身就是票，全部人投完的判断由 rehydrate 统一推导
        const nextIndex = (internal.turnIndex ?? 0) + 1;
        events.push({
          type: 'vote.cast',
          actorId: action.actorId,
          audience: 'all',
          round,
          phase: 'day.vote',
          payload: { targetId: action.action === 'pass' ? null : action.targetId },
        });
        // 全员投完才结算：本手尚未进事件，所以要把本手算进去
        const aliveOrder = order.filter((id) => state.participants.find((p) => p.id === id)?.alive);
        const voted = new Set([
          ...state.events.filter((e) => e.type === 'vote.cast' && e.round === round).map((e) => e.actorId),
          action.actorId,
        ]);
        if (aliveOrder.every((id) => voted.has(id))) {
          events.push(phaseEvent(state, 'day.vote_result'));
        }
        return { events };
      }
      default:
        throw new RoomEngineError(`阶段 ${state.phase} 不该有动作被应用`, 'phase');
    }
  },

  /**
   * 推进：夜间结算 → 天亮公告 → 白天；投票结算 → 出局 → 判胜负。
   * 结算必须在这里做而不是 apply 里：apply 只处理本手，结算要等所有人都行动完。
   */
  advance(state, { now }) {
    const internal = state.internal ?? {};
    const events = [];
    const round = state.round;

    // 夜间空位跳过：预言家或女巫已出局时，对应阶段没有 pending，
    // 不跳过的话 run() 会看到 pending=null 直接退出，房间永远 running。
    // 阶段本身保留，历史才完整。
    if (state.phase === 'night.seer' && !state.pending) {
      return [phaseEvent(state, 'night.witch')];
    }
    if (state.phase === 'night.witch' && !state.pending) {
      return [phaseEvent(state, 'night.resolve')];
    }

    if (state.phase === 'night.resolve') {
      const night = internal.night ?? {};
      let dead = [];
      if (night.kill) {
        const saved = night.witchMode === 'save' && night.witchTarget === night.kill;
        if (!saved) dead.push(night.kill);
      }
      if (night.witchMode === 'poison' && night.witchTarget && !dead.includes(night.witchTarget)) {
        dead.push(night.witchTarget);
      }
      events.push({
        type: 'night.result',
        audience: 'all',
        round,
        phase: 'day.announce',
        payload: { deaths: dead.slice() },
      });
      events.push(phaseEvent(state, 'day.announce', {}));
      return events;
    }

    if (state.phase === 'day.announce') {
      // 天亮只公告「谁死了」，不说死因与身份
      const deaths = [];
      for (const e of state.events.slice().reverse()) {
        if (e.type === 'night.result') { deaths.push(...(e.payload.deaths ?? [])); break; }
      }
      for (const id of deaths) {
        events.push({ type: 'player.died', actorId: id, audience: 'all', round, phase: 'day.announce', payload: { id, cause: 'night' } });
        if (state.config.revealRoleOnDeath) {
          const p = state.participants.find((x) => x.id === id);
          if (p) events.push({ type: 'role.revealed', actorId: id, audience: 'all', round, phase: 'day.announce', payload: { assignments: [{ id, roleId: p.roleId, team: p.team }] } });
        }
      }
      // 死亡结算后立刻判胜负：狼人已过半数时不能再进白天，
      // 否则会多走一整轮发言投票才终局。
      const after = state.participants.map((p) => (deaths.includes(p.id) ? { ...p, alive: false } : p));
      const wolves = after.filter((p) => p.alive && p.team === 'wolf').length;
      const others = after.filter((p) => p.alive && p.team !== 'wolf').length;
      if (wolves === 0) {
        events.push(endEvent(state, 'village', 'allWolvesDead', after));
        return events;
      }
      if (wolves >= others) {
        events.push(endEvent(state, 'wolf', 'wolvesOutnumber', after));
        return events;
      }
      events.push(phaseEvent(state, 'day.discussion'));
      return events;
    }

    if (state.phase === 'day.vote_result') {
      const votes = votesOf(state);
      const tally = {};
      for (const target of Object.values(votes)) {
        if (target) tally[target] = (tally[target] ?? 0) + 1;
      }
      let top = 0;
      let exiled = null;
      let tied = false;
      for (const [id, n] of Object.entries(tally)) {
        if (n > top) { top = n; exiled = id; tied = false; }
        else if (n === top) { tied = true; }
      }
      const result = tied || !exiled ? { exiled: null, tie: tied } : { exiled, tie: false };
      events.push({
        type: 'vote.resolved',
        audience: 'all',
        round,
        phase: 'day.vote_result',
        payload: { tally, ...result },
      });
      if (result.exiled) {
        events.push({ type: 'player.died', actorId: result.exiled, audience: 'all', round, phase: 'day.vote_result', payload: { id: result.exiled, cause: 'vote' } });
        if (state.config.revealRoleOnDeath) {
          const p = state.participants.find((x) => x.id === result.exiled);
          if (p) events.push({ type: 'role.revealed', actorId: result.exiled, audience: 'all', round, phase: 'day.vote_result', payload: { assignments: [{ id: result.exiled, roleId: p.roleId, team: p.team }] } });
        }
      }
      // 出局后立刻判胜负；没结束就进下一夜
      const after = state.participants.map((p) => (p.id === result.exiled ? { ...p, alive: false } : p));
      const wolves = after.filter((p) => p.alive && p.team === 'wolf').length;
      const others = after.filter((p) => p.alive && p.team !== 'wolf').length;
      const nextRound = round + 1;
      const maxRounds = state.config.maxRounds ?? 6;
      if (wolves === 0) {
        events.push(endEvent(state, 'village', 'allWolvesDead', after));
        return events;
      }
      if (wolves >= others) {
        events.push(endEvent(state, 'wolf', 'wolvesOutnumber', after));
        return events;
      }
      if (nextRound > maxRounds) {
        events.push(endEvent(state, 'draw', 'maxRounds', after));
        return events;
      }
      events.push({
        type: 'phase.changed',
        audience: 'all',
        round: nextRound,
        phase: 'night.wolves',
        payload: { round: nextRound, phase: 'night.wolves', pending: null },
      });
      return events;
    }
    return events;
  },

  checkEnd(state) {
    if (state.status === 'ended') return { over: true, winner: state.winner, reason: state.endedReason };
    const alive = state.participants.filter((p) => p.alive);
    const wolves = alive.filter((p) => p.team === 'wolf').length;
    const others = alive.filter((p) => p.team !== 'wolf').length;
    if (wolves === 0) return { over: true, winner: 'village', reason: 'allWolvesDead' };
    if (wolves >= others) return { over: true, winner: 'wolf', reason: 'wolvesOutnumber' };
    const maxRounds = state.config.maxRounds ?? 6;
    if (state.round > maxRounds) return { over: true, winner: 'draw', reason: 'maxRounds' };
    return { over: false };
  },

  phaseName(phase) {
    return PHASE_NAMES[phase] ?? phase;
  },

  /** 给 Agent 看的角色名，不用 werewolf / village 这种内部 id。 */
  roleLabel(priv) {
    if (!priv?.roleId) return '';
    const role = ROLE_NAMES[priv.roleId] ?? priv.roleId;
    const team = priv.team === 'wolf' ? '狼队' : '好人';
    return `${role}（${team}）`;
  },

  /** 只写本阶段用得着的规则：三段以内，别的阶段的事不在这轮讲。 */
  publicBrief(view) {
    switch (view?.room?.phase) {
      case 'night.wolves':
        return '狼队每夜共同杀一名非狼存活者；本回合由你代全队决定。';
      case 'night.seer':
        return '预言家每夜验一人，结果只有你自己看得到。';
      case 'night.witch':
        return '女巫解药、毒药各一次；同夜只能用一种或不用。解药只能救今晚被刀的人。';
      case 'day.discussion':
        return '天亮只公布死者，不公布死因和身份；白天按座位顺序每人发言一次，然后投票。';
      case 'day.vote':
        return '所有存活者各一票，不能投自己，可弃票；平票无人出局。';
      default:
        return '6 人局：2 狼、1 预言家、1 女巫、2 村民；狼全灭村民胜，狼数≥好人数狼胜。';
    }
  },

  /**
   * 本轮该干什么：一句目的 + 一份可选目标清单 + 一个形状。
   * 目标清单直接来自公开存活列表（狼再排除已知队友），不让 Agent 自己推。
   */
  turnBrief(view, pending) {
    const alive = view.participants.filter((p) => p.alive);
    const others = alive.filter((p) => p.id !== pending.actorId).map((p) => p.id);
    const priv = view.private ?? {};
    switch (view.room.phase) {
      case 'night.wolves': {
        const targets = others.filter((id) => !(priv.teammates ?? []).includes(id));
        return [
          '选今晚要杀的人（你这一手代表狼队，选了就生效）。',
          `可选目标：${targets.join('、') || '（没有可选目标）'}；不能选自己或狼队友。`,
          `形状：{"action":"night_kill","targetId":"${targets[0] ?? 'p?'}"}`,
        ].join('\n');
      }
      case 'night.seer':
        return [
          '验一个人，判断他是好人还是狼（结果只给你）。',
          `可选目标：${others.join('、') || '（没有可选目标）'}；不能验自己。`,
          `形状：{"action":"seer_check","targetId":"${others[0] ?? 'p?'}"}`,
        ].join('\n');
      case 'night.witch': {
        const potions = priv.potions ?? { save: 0, poison: 0 };
        const killed = priv.nightKill;
        const lines = [];
        if (killed && potions.save > 0) lines.push(`救：{"action":"witch","mode":"save","targetId":"${killed}"}`);
        const poisonTargets = others.filter((id) => id !== killed);
        if (potions.poison > 0 && poisonTargets.length) {
          lines.push(`毒：{"action":"witch","mode":"poison","targetId":"${poisonTargets[0]}"}（可选 ${poisonTargets.join('、')}）`);
        }
        lines.push('不用药：{"action":"pass"}');
        return lines.join('\n');
      }
      case 'day.discussion':
        return [
          '说一段话：先给一句结论（你怀疑谁/你信谁），再给最多两条理由；不超过 80 字。',
          '不要复述规则、不要复述别人原话、不要报自己身份。',
          '形状：{"action":"speak","content":"你的发言"}',
        ].join('\n');
      case 'day.vote':
        return [
          '投一个你认为的狼，不能投自己，也可以弃票。',
          `可选目标：${others.join('、') || '（没有可选目标）'}；弃票：{"action":"pass"}。`,
          `形状：{"action":"vote","targetId":"${others[0] ?? 'p?'}"}`,
        ].join('\n');
      default:
        return `允许的动作：${pending.allowedActions.join(' / ')}`;
    }
  },

  privateBrief(view) {
    const me = view.private;
    if (!me) return '';
    // 角色与阵营已经在【你是谁】里写过，这里只给「看不出来」的信息：队友、验人、药水、今晚被刀。
    const lines = [];
    if (me.teammates?.length) lines.push(`你的狼队友：${me.teammates.join('、')}`);
    const known = Object.entries(me.known ?? {});
    if (known.length) lines.push(`你已验证：${known.map(([id, team]) => `${id}=${team}`).join('、')}`);
    if (me.potions) lines.push(`你的药水：解药 ${me.potions.save}、毒药 ${me.potions.poison}`);
    if (me.nightKill) lines.push(`今晚被刀：${me.nightKill}`);
    return lines.join('\n');
  },

  privateOf(state, viewerId) {
    const me = state.participants.find((p) => p.id === viewerId);
    if (!me) return null;
    const internal = state.internal ?? {};
    // 死亡后不再获得新的夜间私密信息：known 只给存活者
    const known = me.alive ? ((internal.known ?? {})[viewerId] ?? {}) : {};
    const teammates = me.team === 'wolf'
      ? state.participants.filter((p) => p.team === 'wolf' && p.id !== viewerId).map((p) => p.id)
      : [];
    return {
      roleId: me.roleId,
      team: me.team,
      notes: me.persona,
      teammates,
      known,
      potions: me.roleId === 'witch' ? { ...(internal.potions ?? { save: 0, poison: 0 }) } : null,
      // 女巫必须知道今晚谁被刀，不然「解药」这条动作等于盲选。
      // 只给女巫本人，且只在存活时给；这是规则本来就该告知的私密信息。
      nightKill: me.roleId === 'witch' && me.alive ? ((internal.night ?? {}).kill ?? null) : null,
    };
  },
};
