/**
 * 任务协议 —— 派单的唯一合法形状。
 *
 * 设计要点：任务必须自带「可机器校验的产物约定」（outputPath + acceptance）。
 * 没有产物约定的任务不允许派单——这是 P0 验证出的核心教训：
 * 只回一句「我做好了」等于没做，必须有落盘文件供验收器核对。
 */
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

/** 权限级别，数值越大越危险；irreversible 强制人工批准。 */
export const PERMISSION_LEVELS = { read: 0, write: 1, irreversible: 2 };

/** 任务状态机。 */
export const TASK_STATUS = {
  PENDING: 'pending',
  ASSIGNED: 'assigned',
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
  ABORTED: 'aborted',
  REJECTED: 'rejected', // 验收不通过
  BLOCKED: 'blocked',   // 成员主动声明卡住（产物含 BLOCKED:），不是失败、不触发额度熔断
  SKIPPED: 'skipped',   // 上游未通过/被拒 → 这条没执行；不算失败，也不进通过率分母
};

export class TaskProtocolError extends Error {
  constructor(message, field, index = null) {
    super(message);
    this.name = 'TaskProtocolError';
    this.field = field;
    // 批量校验时带上任务下标，派单接口能直接定位到第几条
    this.index = index;
  }
}

/**
 * 校验并规范化一个任务。
 * @param {object} input 原始任务描述
 * @param {{workspaceRoot?: string, strictAbsolute?: boolean}} [opts]
 * @returns {object} 规范化后的任务
 */
export function normalizeTask(input, opts = {}) {
  const { workspaceRoot, strictAbsolute = true } = opts;
  if (!input || typeof input !== 'object') {
    throw new TaskProtocolError('任务必须是对象', 'root');
  }
  const title = String(input.title ?? '').trim();
  if (!title) throw new TaskProtocolError('任务缺少 title', 'title');

  const brief = String(input.brief ?? input.prompt ?? '').trim();
  if (!brief) throw new TaskProtocolError('任务缺少 brief（下发给执行成员的指令）', 'brief');

  const outputPath = String(input.outputPath ?? '').trim();
  if (!outputPath) {
    throw new TaskProtocolError('任务缺少 outputPath（否则无法机器校验产物）', 'outputPath');
  }
  if (strictAbsolute && !isAbsolute(outputPath)) {
    throw new TaskProtocolError(`outputPath 必须是绝对路径：${outputPath}`, 'outputPath');
  }
  if (workspaceRoot && !isInside(outputPath, workspaceRoot)) {
    throw new TaskProtocolError(
      `outputPath 越界：${outputPath} 不在工作目录 ${workspaceRoot} 内（权限最小化约束）`,
      'outputPath',
    );
  }

  const permissionNeeded = String(input.permissionNeeded ?? 'write');
  if (!(permissionNeeded in PERMISSION_LEVELS)) {
    throw new TaskProtocolError(`未知权限级别：${permissionNeeded}`, 'permissionNeeded');
  }

  const acceptance = normalizeAcceptance(input.acceptance);

  return {
    taskId: String(input.taskId ?? `task-${randomUUID().slice(0, 8)}`),
    title,
    brief,
    // 能力需求必须保留 weight / minLevel：只做 map(String) 会把对象拍成 "[object Object]"，
    // 导致「能力等级门槛」在派单前就丢失（P2 测试实测踩到）。
    requiredCapabilities: normalizeRequirements(input.requiredCapabilities),
    permissionNeeded,
    outputPath: normalizePath(outputPath),
    acceptance,
    deadlineMs: Number.isFinite(input.deadlineMs) ? input.deadlineMs : 10 * 60 * 1000,
    status: input.status ?? TASK_STATUS.PENDING,
    meta: input.meta && typeof input.meta === 'object' ? input.meta : {},
    // 任务动态用：要改的项目目录与允许改动的路径。不填时只记录会话目录里的产物。
    // 这里是按清单返回字段的，新增字段必须显式写在这里，漏了不会报错，只会悄悄丢掉。
    workspace: normalizeWorkspace(input.workspace),
    allowedPaths: normalizeAllowedPaths(input.allowedPaths),
    // 由哪个位置做（例如 execute / review）：可选。有哪些位置、每个位置是哪个成员，由方案决定。
    role: normalizeRole(input.role),
    // 指定成员：可选。只影响路由排序，不绕能力/探活/并发硬约束；绑定会话时由前端自动带上。
    preferredDriverId: normalizePreferredDriverId(input.preferredDriverId),
    // 会话绑定：可选。null 表示新建会话；填了必须在派单时冻结，运行期不再读“当前会话指针”。
    conversationRef: normalizeConversationRef(input.conversationRef),
    // 依赖：同批次内先做哪几条。不写就是独立任务，行为与以前完全一致。
    dependsOn: normalizeDependsOn(input.dependsOn),
    // 上游没通过时怎么办：skip（默认，直接跳过）或 continue（照跑，适合收尾/汇总类）
    onUpstreamFail: normalizeOnUpstreamFail(input.onUpstreamFail),
  };
}

/**
 * 依赖列表：同批次内的 taskId，去重、最多 20 条。
 * 只允许小写字母/数字/点/下划线/短横线，避免把路径或空白塞进来。
 */
function normalizeDependsOn(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length > 20) throw new TaskProtocolError('dependsOn 最多 20 条', 'dependsOn');
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') throw new TaskProtocolError('dependsOn 每一项都必须是字符串（同批次的 taskId）', 'dependsOn');
    const value = item.trim();
    if (!value) continue;
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(value)) {
      throw new TaskProtocolError(`dependsOn 里的任务编号不合法：${value}`, 'dependsOn');
    }
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

function normalizeOnUpstreamFail(raw) {
  if (raw === undefined || raw === null || raw === '') return 'skip';
  const value = String(raw).trim();
  if (value !== 'skip' && value !== 'continue') {
    throw new TaskProtocolError(`onUpstreamFail 只能是 skip 或 continue：${value}`, 'onUpstreamFail');
  }
  return value;
}

/**
 * 由哪个位置做：可选；填了必须是小写标识（字母、数字、短横线，最多 20 个字符）。
 * 这里不限制具体有哪几个位置，位置清单归方案管；写错格式在这里就拒绝。
 */
function normalizeRole(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new TaskProtocolError('role 必须是字符串（由哪个位置做，例如 execute / review）', 'role');
  const value = raw.trim();
  if (!value) return null;
  if (!/^[a-z][a-z0-9-]{0,19}$/.test(value)) {
    throw new TaskProtocolError(`role 只能是小写字母开头的标识（字母、数字、短横线，最多 20 个字符）：${value}`, 'role');
  }
  return value;
}

/** 指定成员：可选；只做形状校验，成员是否存在由路由负责。 */
function normalizePreferredDriverId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new TaskProtocolError('preferredDriverId 必须是字符串', 'preferredDriverId');
  const value = raw.trim();
  if (!value) return null;
  if (value.length > 80 || value.includes('\0') || /\s/.test(value)) {
    throw new TaskProtocolError(`preferredDriverId 不合法（最长 80，不能含空白）：${value}`, 'preferredDriverId');
  }
  return value;
}

/** 改动目录：可选；填了必须是绝对路径。返回 null 表示没填。 */
function normalizeWorkspace(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new TaskProtocolError('workspace 必须是字符串（改动的项目目录）', 'workspace');
  const value = raw.trim();
  if (!value) return null;
  if (value.includes('\0') || !isAbsolute(value)) {
    throw new TaskProtocolError(`workspace 必须是绝对路径：${value}`, 'workspace');
  }
  return normalizePath(value);
}

/**
 * 会话绑定：可选。
 *
 * 只做形状校验，不在这里判断会话是否真实存在——那是派单时 driver 的职责。
 * 任务一旦带 conversationRef，就必须冻结成快照；title 只用于展示，绝不能拿它当 ID。
 * 不带这个字段时保持旧行为：新建会话。
 */
function normalizeConversationRef(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TaskProtocolError('conversationRef 必须是对象', 'conversationRef');
  }
  const driverId = normalizeRefString(raw.driverId, 'conversationRef.driverId', 80);
  const accountKey = normalizeRefString(raw.accountKey, 'conversationRef.accountKey', 160);
  const conversationId = normalizeRefString(raw.conversationId, 'conversationRef.conversationId', 200);
  const accountEpoch = normalizeAccountEpoch(raw.accountEpoch);
  const title = raw.title === undefined || raw.title === null || raw.title === ''
    ? conversationId
    : normalizeRefString(raw.title, 'conversationRef.title', 200, { allowWhitespace: true });
  return { driverId, accountKey, conversationId, accountEpoch, title };
}

function normalizeAccountEpoch(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new TaskProtocolError('conversationRef.accountEpoch 必须是大于 0 的整数', 'conversationRef');
  }
  return raw;
}

function normalizeRefString(raw, field, maxLength, { allowWhitespace = false } = {}) {
  if (typeof raw !== 'string') {
    throw new TaskProtocolError(`${field} 必须是字符串`, 'conversationRef');
  }
  const value = raw.trim();
  if (!value) throw new TaskProtocolError(`${field} 不能为空`, 'conversationRef');
  if (value.length > maxLength) {
    throw new TaskProtocolError(`${field} 最长 ${maxLength} 个字符`, 'conversationRef');
  }
  if (value.includes('\0') || /[\r\n]/.test(value) || (!allowWhitespace && /\s/.test(value))) {
    throw new TaskProtocolError(`${field} 不能包含空白的控制字符`, 'conversationRef');
  }
  return value;
}

/**
 * 允许改动的路径：可选；相对 workspace，可以填目录或文件。
 * 绝对路径和带 .. 的都拒绝，否则「允许范围」会变成一句空话。
 */
function normalizeAllowedPaths(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length > 40) throw new TaskProtocolError('allowedPaths 最多 40 项', 'allowedPaths');
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') throw new TaskProtocolError('allowedPaths 每一项都必须是字符串', 'allowedPaths');
    const value = item.trim();
    if (!value) continue;
    const posix = normalizePath(value.replace(/\\/g, '/'));
    if (value.includes('\0') || isAbsolute(value) || /^[A-Za-z]:/.test(value) || posix.split('/').includes('..')) {
      throw new TaskProtocolError(`allowedPaths 必须是相对改动目录的路径，不能是绝对路径，也不能带 ..：${value}`, 'allowedPaths');
    }
    if (!out.includes(posix)) out.push(posix);
  }
  return out;
}

/**
 * 归一化能力需求：['file-write'] 或 [{id, weight, minLevel}]。
 * weight 用于加权匹配度，minLevel 是硬门槛（低于它直接淘汰）。
 * 老写法（纯字符串数组）等价于 weight=1 / minLevel=0，行为与 P1 一致。
 */
export function normalizeRequirements(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of list) {
    if (typeof item === 'string') {
      if (item) out.push({ id: item, weight: 1, minLevel: 0 });
      continue;
    }
    if (item && typeof item === 'object' && item.id) {
      const weight = Number(item.weight);
      const minLevel = Number(item.minLevel);
      out.push({
        id: String(item.id),
        weight: Number.isFinite(weight) && weight > 0 ? weight : 1,
        minLevel: Number.isFinite(minLevel) ? Math.min(1, Math.max(0, minLevel)) : 0,
      });
    }
  }
  return out;
}

function normalizeAcceptance(raw) {  const a = raw && typeof raw === 'object' ? raw : {};
  const mustContain = asStringArray(a.mustContain);
  const mustMatch = asStringArray(a.mustMatch);
  const mustNotContain = asStringArray(a.mustNotContain);
  const minBytes = Number.isFinite(a.minBytes) ? a.minBytes : 1;
  return {
    minBytes,
    mustContain,
    mustMatch,
    mustNotContain,
    // 允许声明 JSON 产物：验收器会解析并检查顶层键
    requiredKeys: asStringArray(a.requiredKeys),
    encoding: a.encoding ?? 'utf8',
  };
}

function asStringArray(v) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return [String(v)];
  return v.map(String).filter((s) => s.length > 0);
}

function normalizePath(p) {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** 将路径解析到真实路径；若末端不存在，则向上回溯到最近存在的祖先目录再拼接，防止父目录 junction/symlink 绕过。 */
function resolveRealWithFallback(p) {
  let cur = resolve(p);
  const missing = [];
  while (true) {
    if (existsSync(cur)) {
      try {
        const real = realpathSync(cur);
        return missing.length ? join(real, ...missing.reverse()) : real;
      } catch {
        break;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    missing.push(cur.slice(parent.length).replace(/^[\\/]+/, ''));
    cur = parent;
  }
  return resolve(p);
}

/** 判断 child 是否位于 root 内（防路径穿越与符号链接/junction 逃逸）。 */
export function isInside(child, root) {
  const isWin = process.platform === 'win32';
  const cRaw = normalizePath(resolveRealWithFallback(child));
  const rRaw = normalizePath(resolveRealWithFallback(root));
  const c = isWin ? cRaw.toLowerCase() : cRaw;
  const r = isWin ? rRaw.toLowerCase() : rRaw;
  return c === r || c.startsWith(r.endsWith('/') ? r : r + '/');
}

/** 任务是否可安全自动执行（不可逆动作需人工批准）。 */
export function needsHumanApproval(task) {
  return PERMISSION_LEVELS[task.permissionNeeded] >= PERMISSION_LEVELS.irreversible;
}

/**
 * 校验一批任务的依赖图：编号唯一、依赖存在、不能自依赖、不能成环。
 * 派单时同步调用，坏图在落盘前就被挡住。
 * @param {Array} tasks 已 normalizeTask 的任务
 * @returns {Array} 原样返回，便于链式调用
 */
export function validateTaskGraph(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return tasks;
  const indexById = new Map();
  tasks.forEach((t, i) => {
    const id = String(t.taskId);
    if (indexById.has(id)) {
      throw new TaskProtocolError(`任务编号重复：${id}`, 'taskId', i);
    }
    indexById.set(id, i);
  });

  for (let i = 0; i < tasks.length; i++) {
    const deps = Array.isArray(tasks[i].dependsOn) ? tasks[i].dependsOn : [];
    for (const dep of deps) {
      if (dep === tasks[i].taskId) {
        throw new TaskProtocolError(`任务不能依赖自己：${dep}`, 'dependsOn', i);
      }
      if (!indexById.has(dep)) {
        throw new TaskProtocolError(`任务 ${tasks[i].taskId} 依赖的 ${dep} 不存在`, 'dependsOn', i);
      }
    }
  }

  // Kahn 拓扑排序：排不完就是有环
  const indeg = tasks.map((t) => (Array.isArray(t.dependsOn) ? t.dependsOn.length : 0));
  const next = new Map();
  tasks.forEach((t) => {
    for (const dep of (Array.isArray(t.dependsOn) ? t.dependsOn : [])) {
      if (!next.has(dep)) next.set(dep, []);
      next.get(dep).push(t.taskId);
    }
  });
  const queue = tasks.filter((_, i) => indeg[i] === 0).map((t) => t.taskId);
  let seen = 0;
  while (queue.length) {
    const id = queue.shift();
    seen++;
    for (const n of next.get(id) ?? []) {
      const j = indexById.get(n);
      indeg[j]--;
      if (indeg[j] === 0) queue.push(n);
    }
  }
  if (seen !== tasks.length) {
    const cycle = findCycle(tasks, indexById);
    throw new TaskProtocolError(`依赖成环：${cycle.join(' → ')}`, 'dependsOn', indexById.get(cycle[0]) ?? 0);
  }
  return tasks;
}

/** 在成环的图里找一条环路，只用于报错文案。 */
function findCycle(tasks, indexById) {
  const state = new Map(); // 0 未访问 / 1 在栈上 / 2 已完成
  const stack = [];
  const visit = (id) => {
    state.set(id, 1);
    stack.push(id);
    for (const dep of (tasks[indexById.get(id)]?.dependsOn ?? [])) {
      const s = state.get(dep) ?? 0;
      if (s === 1) {
        const at = stack.indexOf(dep);
        return [...stack.slice(at), dep];
      }
      if (s === 0) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const t of tasks) {
    if ((state.get(t.taskId) ?? 0) === 0) {
      const found = visit(t.taskId);
      if (found) return found;
    }
  }
  return ['(无法定位)'];
}
