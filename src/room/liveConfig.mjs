/**
 * room-live 的启动期配置：参数解析、房间 id、参与者构造。
 *
 * 抽出来是为了能单测——P0-1（先建目录导致建房失败）和 P0-2（固定 id 无法重跑）
 * 都是启动顺序与 id 生成的问题，混在脚本里测不到。
 */

/** 规则集默认步数上限：硬保险，不是目标值。 */
export const DEFAULT_MAX_STEPS = { roundtable: 50, direct: 50, quick: 50, werewolf: 200 };

/** 无调试口席位的驱动别名。只允许圆桌/直聊/快聊；狼人杀有夜间私密动作，不走本人席位。 */
export const MANUAL_DRIVER_IDS = Object.freeze(['manual', 'self', 'human']);
export const MANUAL_FORMAT_IDS = Object.freeze(['roundtable', 'direct', 'quick']);
export const isManualDriver = (driverId) => MANUAL_DRIVER_IDS.includes(driverId);

/**
 * 解析 --members "p1:doubao,p2:workbuddy-ui"。
 * 同一驱动允许扮演多个座位（狼人杀 6 座常用 3 个真成员）。
 */
export function parseMembers(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('--members 不能为空，例如 "p1:doubao,p2:workbuddy-ui"');
  }
  const pairs = text.split(',').map((s) => s.trim()).filter(Boolean);
  if (!pairs.length) throw new Error('--members 没有有效条目');

  const seats = [];
  const seen = new Set();
  for (const pair of pairs) {
    const idx = pair.indexOf(':');
    if (idx <= 0 || idx === pair.length - 1) {
      throw new Error(`--members 格式错（应为 座位:驱动）：${pair}`);
    }
    const id = pair.slice(0, idx).trim();
    const driverId = pair.slice(idx + 1).trim();
    if (!id || !driverId) throw new Error(`--members 格式错（座位或驱动为空）：${pair}`);
    if (seen.has(id)) throw new Error(`--members 座位重复：${id}`);
    seen.add(id);
    seats.push({ id, driverId });
  }
  return seats;
}

/**
 * 生成房间 id。
 * 默认带毫秒时间戳：固定 id 会让第二次运行必然撞目录，
 * 上一次失败的运行还会留下空目录，让下一次也失败。
 * 续跑请显式传 --room，不要用固定 id 冒充。
 */
export function makeRoomId({ ruleset, seed, now = null, room = null }) {
  if (room) return String(room);
  const t = now ?? Date.now();
  const d = new Date(t);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
    + `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`;
  return `live-${ruleset}-${seed}-${stamp}`;
}

/** 构造参与者：driverId 必须带进 meta，否则审计时不知道哪个座位由哪个成员扮演。 */
export function buildParticipants(seats) {
  return seats.map((s, i) => {
    const name = String(s.name ?? '').trim() || s.id;
    return {
      id: s.id,
      name,
      seat: i + 1,
      persona: `你是 ${name}，只扮演这一个角色`,
      driverId: s.driverId ?? null,
    };
  });
}
