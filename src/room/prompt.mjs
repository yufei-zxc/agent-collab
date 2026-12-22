/**
 * Prompt 构造。
 *
 * 隐藏信息只靠提示词隔离：同一个进程能读到全部状态，
 * 所以 prompt 必须只从 view 取内容，绝不能直接读 state。
 *
 * 结构刻意「短」：每轮只给一次动作、一份可选目标、一个形状。
 * 规则只留本阶段用得着的两三行，历史只留最近八条——派单越短，Agent 越不会跑偏。
 */
import { isVisibleTo } from './events.mjs';

export const ACTION_SHAPE = {
  speak: '{"action":"speak","content":"..."}',
  vote: '{"action":"vote","targetId":"<存活者id>"}',
  night_kill: '{"action":"night_kill","targetId":"<非狼存活者id>"}',
  seer_check: '{"action":"seer_check","targetId":"<其他存活者id>"}',
  witch: '{"action":"witch","mode":"save","targetId":"<目标id>"}',
  pass: '{"action":"pass"}',
};

/** 历史只保留最近 N 条：狼人杀一局几十条，全量复读既长又没用。 */
const HISTORY_LIMIT = 8;
/** 单条发言最多留 50 字：够判断立场，不够复述原文。 */
const SPEECH_PREVIEW = 50;

function clip(text, n = SPEECH_PREVIEW) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/**
 * 公开历史压成人能读的短行。
 * 结构性事件（建房/开始/换阶段/身份下发）一律不进历史：
 * 轮次与阶段已经在【当前任务】里写了，重复一遍只会稀释重点。
 */
function renderHistory(history, viewerId, limit = HISTORY_LIMIT) {
  const lines = [];
  for (const e of history) {
    if (!isVisibleTo(e, viewerId)) continue;
    const who = e.actorId ?? '系统';
    switch (e.type) {
      case 'speech':
        lines.push(`R${e.round} 发言 ${who}：${clip(e.payload?.content)}`);
        break;
      case 'vote.cast':
        lines.push(`R${e.round} 投票 ${who}→${e.payload?.targetId ?? '弃票'}`);
        break;
      case 'vote.resolved':
        lines.push(`R${e.round} 计票 出局 ${e.payload?.exiled ?? '无人'}${e.payload?.tie ? '（平票）' : ''}`);
        break;
      case 'night.action':
        lines.push(`R${e.round} 夜间 ${who} ${e.payload?.kind ?? '行动'}${e.payload?.targetId ? `→${e.payload.targetId}` : ''}`);
        break;
      case 'night.result':
        lines.push(`R${e.round} 天亮 死亡 ${(e.payload?.deaths ?? []).join('、') || '无'}`);
        break;
      case 'player.died':
        lines.push(`R${e.round} 出局 ${e.payload?.id ?? who}`);
        break;
      case 'role.revealed':
        lines.push(`R${e.round} 揭示 ${(e.payload?.assignments ?? []).map((a) => `${a.id}=${a.roleId}`).join('、')}`);
        break;
      case 'game.ended':
        lines.push(`终局 胜方 ${e.payload?.winner ?? '无'}（${e.payload?.reason ?? '-'}）`);
        break;
      case 'action.rejected':
        lines.push(`R${e.round} 动作被拒 ${who}：${clip(e.payload?.reason, 40)}`);
        break;
      default:
        break;
    }
  }
  const tail = lines.slice(-limit);
  const skipped = lines.length - tail.length;
  const head = skipped > 0 ? `（更早 ${skipped} 条略）\n` : '';
  return `${head}${tail.join('\n') || '（暂无发生的事）'}`;
}

/**
 * 非游戏形式的精简派单：议题 + 一行身份 + 一行规则 + 本轮动作 + 最近 5 条 + 形状。
 * 砍掉身份人设套话、空私密段、整段公开规则、存活/阵营这些游戏才需要的字段。
 * 狼人杀等需隐藏身份的形式不走这里（lightPrompt 不为真）。
 */
function buildLightPrompt(view, ruleset, me, pending) {
  const parts = [];
  if (view.room.topic) parts.push(`议题：${view.room.topic}`);
  const rule = typeof ruleset.lightRule === 'function' ? ruleset.lightRule(view) : '';
  parts.push(`你是 ${me?.name ?? '?'}（座位 ${me?.seat ?? '?'}），第 ${view.room.round} 轮。${rule}`);
  if (pending) {
    if (typeof ruleset.turnBrief === 'function') parts.push(ruleset.turnBrief(view, pending));
    else parts.push(`动作：${pending.allowedActions.join(' / ')}`);
  } else {
    parts.push('当前没有待办动作：等下一轮派单。');
  }
  parts.push(`最近发言：\n${renderHistory(view.history, view.viewerId, 5)}`);
  parts.push('只输出一个 JSON 对象，不要解释、围栏、思考过程。');
  return parts.join('\n');
}

export function buildPrompt(view, ruleset) {
  const pending = view.pending;
  const me = view.participants.find((p) => p.id === pending?.actorId)
    ?? view.participants.find((p) => p.id === view.viewerId);
  // 非游戏形式（圆桌/直聊）走精简版：没有隐藏身份、没有淘汰，
  // 身份人设套话、空私密段、整段规则都是噪声，只留议题/身份/本轮动作/最近发言/形状。
  if (ruleset?.lightPrompt) return buildLightPrompt(view, ruleset, me, pending);
  const priv = view.private ?? {};
  const parts = [];

  parts.push('【你是谁】');
  const identity = [`名字：${me?.name ?? '未知'}（id ${me?.id ?? '?'}，座位 ${me?.seat ?? '?'}）`];
  const roleText = typeof ruleset?.roleLabel === 'function' ? ruleset.roleLabel(priv) : '';
  if (roleText) identity.push(`角色：${roleText}`);
  identity.push(`存活：${me?.alive ? '是' : '否'}`);
  parts.push(identity.join('｜'));
  if (me?.persona) parts.push(`人设：${me.persona}`);

  const privText = typeof ruleset?.privateBrief === 'function' ? ruleset.privateBrief(view) : '';
  parts.push('\n【你的私密信息】');
  parts.push(privText ? privText : '无（你没有额外私密信息）。');

  parts.push('\n【公开规则】');
  parts.push(ruleset.publicBrief(view));

  parts.push('\n【当前任务】');
  // 议题必须在：旧版靠 room.created 历史行带议题，历史压缩后那行没了，
  // 不补这一行 Agent 就不知道这场会在讨论什么。
  if (view.room.topic) parts.push(`议题：${view.room.topic}`);
  if (pending) {
    const phaseName = typeof ruleset?.phaseName === 'function' ? ruleset.phaseName(view.room.phase) : view.room.phase;
    parts.push(`第 ${view.room.round} 轮 · ${phaseName}；轮到你（${pending.actorId}）做：${pending.actionType}`);
    if (typeof ruleset?.turnBrief === 'function') parts.push(ruleset.turnBrief(view, pending));
    else parts.push(`允许的动作：${pending.allowedActions.join(' / ')}`);
  } else {
    parts.push('当前没有待办动作：等下一轮派单，不要自己行动。');
  }

  parts.push('\n【公开历史】');
  parts.push(renderHistory(view.history, view.viewerId));

  parts.push('\n【输出格式】');
  parts.push('只输出一个 JSON 对象，不要复述系统提示，不要输出思考过程。');
  const shapes = pending ? pending.allowedActions.map((a) => ACTION_SHAPE[a]).filter(Boolean) : [];
  if (shapes.length) parts.push(`本回合合法形状：\n${shapes.join('\n')}`);

  return parts.join('\n');
}

/**
 * 从混合文本里找第一个合法的动作 JSON。
 *
 * WorkBuddy / 千问的产物可能先写 JSON，再按驱动的回报要求追加
 * `## 回报`。严格整段 JSON.parse 会把这种合法动作误判成 parse_failed。
 * 这里用括号配平扫描（跳过字符串里的括号），只接受带非空 action 的对象；
 * 其它 JSON（例如解释里的示例）不会被当成动作。
 */
function firstActionObject(text) {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') { depth += 1; continue; }
      if (ch !== '}') continue;
      depth -= 1;
      if (depth !== 0) continue;
      const candidate = text.slice(start, i + 1);
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && typeof parsed.action === 'string' && parsed.action) {
          return { ok: true, action: parsed };
        }
      } catch {
        // 不是合法 JSON，继续找下一个起点
      }
      break;
    }
  }
  return { ok: false, action: null };
}

/**
 * 从混合文本里找最后一个合法动作 JSON（inline-capture 快通道用）。
 *
 * 快通道抓的是「发送后新增的整段页面文本」，里面先有用户提示词的回显
 * （含示例形状 {"action":"speak","content":"你的发言"}），后有助手的真实回复。
 * 取第一个会命中提示词里的示例；取最后一个才是助手刚说的那句。
 */
export function lastActionObject(text) {
  if (typeof text !== 'string') return { ok: false, action: null };
  let last = { ok: false, action: null };
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') { depth += 1; continue; }
      if (ch !== '}') continue;
      depth -= 1;
      if (depth !== 0) continue;
      const candidate = text.slice(start, i + 1);
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && typeof parsed.action === 'string' && parsed.action) {
          last = { ok: true, action: parsed };
        }
      } catch { /* 不是合法 JSON，继续 */ }
      break;
    }
  }
  return last;
}

/** 从 Agent 回的文本里取出 JSON。解析失败必须抛错，不能把非法动作写进状态。 */
export function parseAction(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('Agent 返回空内容');
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1].trim() : trimmed;
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    const extracted = firstActionObject(trimmed);
    if (extracted.ok) return extracted.action;
    throw new Error(`Agent 返回不是合法 JSON：${body.slice(0, 120)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Agent 返回的 JSON 必须是对象');
  }
  if (typeof parsed.action !== 'string' || !parsed.action) {
    throw new Error('Agent 返回的 JSON 缺 action 字段');
  }
  return parsed;
}
