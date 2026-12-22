/**
 * 方案 / 团队预设 —— 把「谁用什么模型、按什么分工干活」变成可存可选的东西。
 *
 * 为什么要有：在此之前每次派单都要手填 brief、能力、验收，分工靠人在脑子里记。
 * 「三位置不兼任」这种铁律写在文档里没有任何约束力 —— 派单时照样能让执行者自己审自己。
 * 这里把铁律做成**校验**，存不进去就是存不进去。
 *
 * 设计取舍：
 *  - 零依赖，纯 node:fs，与项目其余部分一致；
 *  - 落盘用「临时文件 + rename」原子写，并在覆盖前留一份 .bak，避免半截 JSON 毁掉全部预设；
 *  - 内置方案只读：可看、可复制成自定义，不可改不可删（改了就不是那份设计稿了）；
 *  - 模型字段是**纯标注**：只有 CLI 驱动真能 --model，而那条路已证死；GUI 成员没有切换接口。
 *    所以模型只记录与显示，不写「请去切换」这类指令，也不假装能切。modelEnforceable 仅供界面如实标注。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

export const PRESET_ID = /^[A-Za-z][0-9A-Za-z_-]{0,63}$/;
export const ROLES = ['decide', 'execute', 'review'];
export const ROLE_LABELS = { decide: '裁决 / 派发', execute: '执行', review: '审查' };

/** 只有这些 kind 真能把模型参数传给进程；其余只能写进指令。 */
const MODEL_ENFORCEABLE_KINDS = new Set(['workbuddy-cli']);

export class PresetError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'PresetError';
    this.field = field ?? 'root';
    this.status = 400;
  }
}

// ------------------------------------------------------------------ 内置方案

/**
 * 「三位置分工」内置方案。
 * 逐条对应 docs/新方案-角色分工-20261206.md，不是概括，是把门槛与铁律落成可执行字段。
 */
export function builtinThreeRoles() {
  return {
    id: 'builtin-three-roles',
    name: '批·做·查',
    builtin: true,
    note: '来自 docs/新方案-角色分工-20261206.md。人退到最后一环只看结论；三个位置不兼任。',
    objective: '',
    // 角色位默认留空由团队填；这里只声明「谁该站哪个位置」的语义与建议成员。
    roles: {
      decide: { driverId: null, model: '', suggest: '人工（哥哥）；成熟后 DSH（小鱼儿）', duty: '定方案、砍范围、派单、核验后合入', forbid: '不亲手写代码——写了就没法审自己' },
      execute: { driverId: null, model: '', suggest: 'doubao', duty: '按契约写代码、跑测试、自验', forbid: '不自己宣布「可以合了」' },
      review: { driverId: null, model: '', suggest: 'workbuddy-ui', duty: '读 diff、跑真机、挑毛病、给最小改法', forbid: '不动一行代码，只出意见' },
    },
    allowFallbackReview: true, // 过渡期：审查位空缺时裁决方兜底，但必须记风险
    gates: [
      { id: 'doubao-ready', label: '豆包：9222 通 + 工作模式能接单', how: '派一条最小活（读目录写报告），产物落盘且能被机器验收', driverId: 'doubao', kind: 'health', onFail: '不切' },
      { id: 'workbuddy-credit', label: 'WorkBuddy：9223 通 + 积分余额 > 0', how: 'health() 只查端口和输入框，查不出积分，必须人工确认', driverId: 'workbuddy-ui', kind: 'manual', onFail: '审查位空缺，裁决方兜底' },
      { id: 'dsh-ready', label: 'DSH：能读写项目目录 + 能调 /api/dispatch', how: '调一次接口，看会话真建起来', driverId: 'dsh', kind: 'manual', onFail: '不切' },
    ],
    rules: [
      '三个位置不兼任，尤其执行者不能同时是审查者——那是自己给自己盖章。',
      '合入权只在裁决方：执行方说「做完了」不算，审查方说「可以」也不算，裁决方核过才算。',
      '契约定了不改；中途要改范围，回到出契约那一步重出，不能口头加码。',
      '需修改 → 回到执行，同一份契约内循环，不算新任务。',
      '三条就绪门槛有一条不通，就不切新方案。',
      '防自指：DSH 要么只当控制器（不进 drivers、不进路由），要么当执行成员但控制器必须是人。两者不能同时成立。',
      '审查断档超过 3 天记进风险清单，不许默认「没问题」。',
      '豆包不可用时任务挂起，不换人重做（换人等于丢上下文）。',
    ],
    handoff: {
      execute: [
        'diff（原文，不是转述）',
        '测试命令 + 原始输出（不许写「全部通过」代替输出）',
        '自验记录：跑了什么、看到什么',
        '如实清单：没验证的部分显式标注「未验证」',
      ],
      review: [
        '结论：可合 / 需修改 / 打回',
        '每条问题：位置 + 证据 + 最小改法',
        '复核方式：别人怎么自己验一遍',
      ],
    },
    fallback: [
      { when: 'WorkBuddy 没积分', then: '审查位空缺，裁决方临时兼审查；不许跳过审查直接合' },
      { when: '豆包不可用', then: '任务挂起，不换人重做' },
      { when: '桌面被占用', then: '走已有 GUI 锁，排队不抢占' },
      { when: '审查断档超过 3 天', then: '记进风险清单，不许默认「没问题」' },
    ],
    tasks: [],
    teamId: null,
    updatedAt: null,
  };
}

export const BUILTIN_PLANS = [builtinThreeRoles];

// ------------------------------------------------------------------ 归一化

function str(v, max = 4000) {
  return String(v ?? '').trim().slice(0, max);
}

function strArray(v, max = 40) {
  if (!Array.isArray(v)) return [];
  return v.map((s) => str(s, 600)).filter(Boolean).slice(0, max);
}

/** 模型是否真能被驱动强制执行。driverKind 由调用方（面板）注入。 */
export function modelEnforceable(driverKind) {
  return MODEL_ENFORCEABLE_KINDS.has(String(driverKind ?? ''));
}

function normalizeMember(raw, field) {
  if (!raw || typeof raw !== 'object') throw new PresetError(`${field} 必须是对象`, field);
  const driverId = str(raw.driverId, 80);
  if (!driverId) throw new PresetError(`${field}.driverId 不能为空`, `${field}.driverId`);
  return {
    driverId,
    model: str(raw.model, 120),
    role: ROLES.includes(raw.role) ? raw.role : null,
    enabled: raw.enabled !== false,
  };
}

export function normalizeTeam(raw) {
  if (!raw || typeof raw !== 'object') throw new PresetError('团队必须是对象', 'root');
  const id = str(raw.id, 64);
  if (!PRESET_ID.test(id)) throw new PresetError(`团队 id 非法：${id}（字母开头，仅字母数字_-）`, 'id');
  const name = str(raw.name, 80);
  if (!name) throw new PresetError('团队缺少名称', 'name');
  const members = Array.isArray(raw.members) ? raw.members.map((m, i) => normalizeMember(m, `members[${i}]`)) : [];
  if (!members.length) throw new PresetError('团队至少要选一个产品（成员）', 'members');
  const seen = new Set();
  for (const m of members) {
    if (seen.has(m.driverId)) throw new PresetError(`同一个产品不能选两次：${m.driverId}`, 'members');
    seen.add(m.driverId);
  }
  return { id, name, note: str(raw.note, 600), members, updatedAt: raw.updatedAt ?? null };
}

function normalizeRole(raw, key) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    driverId: str(r.driverId, 80) || null,
    model: str(r.model, 120),
    suggest: str(r.suggest, 200),
    duty: str(r.duty, 400),
    forbid: str(r.forbid, 400),
  };
}

function normalizeTaskTemplate(raw, i) {
  if (!raw || typeof raw !== 'object') throw new PresetError(`tasks[${i}] 必须是对象`, `tasks[${i}]`);
  const title = str(raw.title, 200);
  if (!title) throw new PresetError(`tasks[${i}] 缺标题`, `tasks[${i}].title`);
  // 改动目录与允许路径：任务动态用。这里就校验，不让填错的方案存到派单时才报错。
  const workspace = str(raw.workspace, 1000);
  if (workspace && !isAbsolute(workspace)) throw new PresetError(`tasks[${i}].workspace 必须是绝对路径：${workspace}`, `tasks[${i}].workspace`);
  const allowedPaths = [];
  for (const item of (Array.isArray(raw.allowedPaths) ? raw.allowedPaths : [])) {
    const rawItem = String(item ?? '').trim();
    const value = rawItem.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!value) continue;
    if (isAbsolute(rawItem) || /^[A-Za-z]:/.test(value) || value.split('/').includes('..')) {
      throw new PresetError(`tasks[${i}].allowedPaths 必须是相对改动目录的路径，不能是绝对路径，也不能带 ..：${item}`, `tasks[${i}].allowedPaths`);
    }
    if (!allowedPaths.includes(value)) allowedPaths.push(value);
  }
  // 由哪个位置做：不写表示派单时再定；写了必须是三个位置之一
  const role = str(raw.role, 20).toLowerCase();
  if (role && !ROLES.includes(role)) throw new PresetError(`tasks[${i}].role 只能是 ${ROLES.join(' / ')}`, `tasks[${i}].role`);
  return {
    title,
    brief: str(raw.brief, 8000),
    caps: strArray(raw.caps, 12),
    permission: ['read', 'write', 'irreversible'].includes(raw.permission) ? raw.permission : 'write',
    output: str(raw.output, 300),
    minBytes: Number.isFinite(Number(raw.minBytes)) && Number(raw.minBytes) > 0 ? Number(raw.minBytes) : 1,
    mustContain: strArray(raw.mustContain, 20),
    workspace,
    allowedPaths,
    role,
  };
}

export function normalizePlan(raw) {
  if (!raw || typeof raw !== 'object') throw new PresetError('方案必须是对象', 'root');
  const id = str(raw.id, 64);
  if (!PRESET_ID.test(id)) throw new PresetError(`方案 id 非法：${id}（字母开头，仅字母数字_-）`, 'id');
  const name = str(raw.name, 80);
  if (!name) throw new PresetError('方案缺少名称', 'name');
  const rolesRaw = raw.roles && typeof raw.roles === 'object' ? raw.roles : {};
  const roles = {};
  for (const k of ROLES) roles[k] = normalizeRole(rolesRaw[k], k);
  const plan = {
    id,
    name,
    builtin: false,
    note: str(raw.note, 1200),
    objective: str(raw.objective, 600),
    roles,
    allowFallbackReview: raw.allowFallbackReview === true,
    gates: Array.isArray(raw.gates) ? raw.gates.slice(0, 20).map((g, i) => ({
      id: str(g?.id, 64) || `gate-${i + 1}`,
      label: str(g?.label, 300),
      how: str(g?.how, 600),
      driverId: str(g?.driverId, 80) || null,
      kind: g?.kind === 'health' ? 'health' : 'manual',
      onFail: str(g?.onFail, 200),
    })) : [],
    rules: strArray(raw.rules, 30),
    handoff: {
      execute: strArray(raw.handoff?.execute, 12),
      review: strArray(raw.handoff?.review, 12),
    },
    fallback: Array.isArray(raw.fallback) ? raw.fallback.slice(0, 20).map((f) => ({
      when: str(f?.when, 200), then: str(f?.then, 400),
    })) : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks.slice(0, 20).map(normalizeTaskTemplate) : [],
    teamId: str(raw.teamId, 64) || null,
    updatedAt: raw.updatedAt ?? null,
  };
  const v = validatePlanRoles(plan);
  if (v) throw new PresetError(v.message, v.field);
  return plan;
}

/**
 * 铁律校验 —— 这是本模块存在的理由，不是装饰。
 * 执行 ≠ 审查是硬约束；裁决 ≠ 执行是硬约束；
 * 裁决 == 审查只在显式开了「兜底审查」时放行（对应设计稿里的过渡期缺人）。
 */
export function validatePlanRoles(plan) {
  const d = plan.roles?.decide?.driverId;
  const e = plan.roles?.execute?.driverId;
  const r = plan.roles?.review?.driverId;
  if (e && r && e === r) {
    return { field: 'roles.review', message: `铁律：执行与审查不能是同一个人（${e}）。自己给自己盖章不算审查。` };
  }
  if (d && e && d === e) {
    return { field: 'roles.decide', message: `铁律：裁决与执行不能是同一个人（${d}）。写了就没法审自己。` };
  }
  if (d && r && d === r && !plan.allowFallbackReview) {
    return { field: 'roles.review', message: `裁决与审查同为 ${d}：只有开启「审查位空缺时裁决方兜底」才允许，且必须记风险。` };
  }
  return null;
}

// ------------------------------------------------------------------ 存储

export class PresetStore {
  /**
   * @param {string} path presets.json 绝对路径
   * @param {{log?: Function, driverKindOf?: (id:string)=>string|null}} [opts]
   */
  constructor(path, opts = {}) {
    this.path = path;
    this.log = opts.log ?? (() => {});
    this.driverKindOf = opts.driverKindOf ?? (() => null);
    this.data = { version: 1, teams: [], plans: [], gateConfirms: {} };
    this.load();
  }

  load() {
    if (!existsSync(this.path)) return this.data;
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      this.data = {
        version: 1,
        teams: Array.isArray(raw.teams) ? raw.teams : [],
        plans: Array.isArray(raw.plans) ? raw.plans : [],
        gateConfirms: raw.gateConfirms && typeof raw.gateConfirms === 'object' && !Array.isArray(raw.gateConfirms)
          ? raw.gateConfirms : {},
      };
    } catch (error) {
      // 坏文件不能静默当成空：那会让用户以为预设丢了。留原文备份并显式报错到日志。
      try { copyFileSync(this.path, `${this.path}.corrupt-${Date.now()}`); } catch { /* 备份失败不阻断 */ }
      this.log({ at: new Date().toISOString(), action: 'presets-load-failed', error: error.message, path: this.path });
      this.data = { version: 1, teams: [], plans: [], gateConfirms: {} };
    }
    return this.data;
  }

  /** 原子写：先写 .tmp 再 rename，覆盖前留 .bak。 */
  save() {
    mkdirSync(dirname(this.path), { recursive: true });
    if (existsSync(this.path)) {
      try { copyFileSync(this.path, `${this.path}.bak`); } catch { /* 备份失败不阻断写入 */ }
    }
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.path);
    return this.data;
  }

  // ---- 团队
  listTeams() { return this.data.teams.map((t) => this.decorateTeam(t)); }
  getTeam(id) {
    const t = this.data.teams.find((x) => x.id === id);
    return t ? this.decorateTeam(t) : null;
  }
  decorateTeam(t) {
    return {
      ...t,
      members: t.members.map((m) => ({
        ...m,
        kind: this.driverKindOf(m.driverId),
        modelEnforceable: modelEnforceable(this.driverKindOf(m.driverId)),
      })),
    };
  }
  upsertTeam(raw) {
    const team = normalizeTeam(raw);
    team.updatedAt = new Date().toISOString();
    const i = this.data.teams.findIndex((t) => t.id === team.id);
    if (i >= 0) this.data.teams[i] = team; else this.data.teams.push(team);
    this.save();
    return this.decorateTeam(team);
  }
  deleteTeam(id) {
    const i = this.data.teams.findIndex((t) => t.id === id);
    if (i < 0) return false;
    // 有方案绑着这个团队就不许删，否则方案会指向空团队
    const used = this.data.plans.filter((p) => p.teamId === id).map((p) => p.id);
    if (used.length) throw new PresetError(`团队被方案引用，不能删：${used.join(', ')}`, 'teamId');
    this.data.teams.splice(i, 1);
    this.save();
    return true;
  }

  // ---- 方案（内置只读）
  listPlans() { return [...BUILTIN_PLANS.map((f) => f()), ...this.data.plans]; }
  getPlan(id) {
    const b = BUILTIN_PLANS.map((f) => f()).find((p) => p.id === id);
    if (b) return b;
    return this.data.plans.find((p) => p.id === id) ?? null;
  }
  upsertPlan(raw) {
    const id = str(raw?.id, 64);
    if (BUILTIN_PLANS.some((f) => f().id === id)) {
      throw new PresetError('内置方案只读，请用「复制为自定义」再改', 'id');
    }
    const plan = normalizePlan(raw);
    if (plan.teamId && !this.data.teams.some((t) => t.id === plan.teamId)) {
      throw new PresetError(`绑定的团队不存在：${plan.teamId}`, 'teamId');
    }
    plan.updatedAt = new Date().toISOString();
    const i = this.data.plans.findIndex((p) => p.id === plan.id);
    if (i >= 0) this.data.plans[i] = plan; else this.data.plans.push(plan);
    this.save();
    return plan;
  }
  deletePlan(id) {
    if (BUILTIN_PLANS.some((f) => f().id === id)) throw new PresetError('内置方案不可删除', 'id');
    const i = this.data.plans.findIndex((p) => p.id === id);
    if (i < 0) return false;
    this.data.plans.splice(i, 1);
    this.save();
    return true;
  }
  /** 复制内置（或任意）方案为可编辑的自定义方案。 */
  clonePlan(srcId, newId, newName) {
    const src = this.getPlan(srcId);
    if (!src) throw new PresetError(`源方案不存在：${srcId}`, 'id');
    return this.upsertPlan({ ...src, id: newId, name: newName ?? `${src.name}（副本）`, builtin: false });
  }

  // ---- 就绪门槛的人工确认

  /** 全部确认记录：{ 方案 id: { 门槛 id: { by, at } } }。 */
  gateConfirms() { return this.data.gateConfirms ?? (this.data.gateConfirms = {}); }

  #findGate(planId, gateId) {
    const plan = this.getPlan(planId);
    if (!plan) throw new PresetError(`方案不存在：${planId}`, 'planId');
    const gate = (plan.gates ?? []).find((g) => g.id === gateId);
    if (!gate) throw new PresetError(`方案 ${planId} 里没有门槛 ${gateId}`, 'gateId');
    return gate;
  }

  /** 记下「某人于某时确认这条门槛已满足」。只对需要人工确认的门槛有意义，但不强拦。 */
  confirmGate(planId, gateId, by) {
    this.#findGate(planId, gateId);
    const table = this.gateConfirms();
    const planTable = table[planId] && typeof table[planId] === 'object' ? table[planId] : (table[planId] = {});
    const rec = { by: String(by ?? '').trim().slice(0, 80) || '未署名', at: new Date().toISOString() };
    planTable[gateId] = rec;
    this.save();
    return rec;
  }

  unconfirmGate(planId, gateId) {
    this.#findGate(planId, gateId);
    const planTable = this.gateConfirms()[planId];
    if (planTable) delete planTable[gateId];
    this.save();
  }
}

/**
 * 判定一个方案的每条就绪门槛是否通过。
 *  - 探活类（kind = health）：看该成员最近一次探活结果；
 *  - 人工确认类（kind = manual）：系统查不出来（例如积分余额），只认人确认过的记录。
 * 返回的每项在原门槛字段上追加 ok、detail、confirmedBy、confirmedAt。
 *
 * @param {object} plan 已归一化方案
 * @param {{health?: Object<string, {ok: boolean, detail?: string}>, confirms?: object}} [state]
 *   health：成员 id → 探活结果；confirms：PresetStore.gateConfirms() 的返回
 */
export function evaluateGates(plan, { health = {}, confirms = {} } = {}) {
  const done = confirms?.[plan.id] ?? {};
  return (plan.gates ?? []).map((g) => {
    const conf = done[g.id] ?? null;
    if (g.kind === 'health') {
      const h = g.driverId ? health[g.driverId] ?? null : null;
      return {
        ...g,
        ok: Boolean(h?.ok),
        detail: h ? (h.ok ? (h.detail ?? '探活通过') : `探活失败：${h.detail ?? '不可用'}`) : '还没有这个成员的探活结果',
        confirmedBy: null,
        confirmedAt: null,
      };
    }
    return {
      ...g,
      ok: Boolean(conf),
      detail: conf ? `${conf.by} 于 ${conf.at} 确认` : '等待人工确认',
      confirmedBy: conf?.by ?? null,
      confirmedAt: conf?.at ?? null,
    };
  });
}

// ------------------------------------------------------------------ 展开成派单

/**
 * 把方案 + 团队展开成 dispatch 能吃的 body。
 *
 * 关键：角色约束与交接格式必须**写进 brief**，否则成员根本不知道自己要守什么规矩；
 * 同时把「四样 / 三样」写进 acceptance.mustContain，让机器能验，而不是靠自觉。
 *
 * @param {object} plan 已归一化方案
 * @param {object|null} team 已归一化团队
 * @param {object} body 用户在派单表单里填的覆盖项
 * @param {{driverKindOf?: Function}} [opts] 保留参数以兼容调用方；模型为纯标注，不再按 kind 分支
 */
export function expandPlan(plan, team, body = {}, opts = {}) {
  void opts;
  const roleLines = [];
  const modelNotes = [];
  for (const key of ROLES) {
    const role = plan.roles?.[key];
    if (!role?.driverId) continue;
    const label = ROLE_LABELS[key];
    roleLines.push(`- ${label}：${role.driverId}${role.model ? `（模型 ${role.model}）` : ''}`);
    if (role.duty) roleLines.push(`  职责：${role.duty}`);
    if (role.forbid) roleLines.push(`  禁止：${role.forbid}`);
    if (role.model) modelNotes.push(`${label} ${role.driverId}：${role.model}`);
  }

  const handoffLines = [];
  if (plan.handoff?.execute?.length) {
    handoffLines.push('执行方交付必须包含四样：');
    plan.handoff.execute.forEach((s, i) => handoffLines.push(`${i + 1}. ${s}`));
  }
  if (plan.handoff?.review?.length) {
    handoffLines.push('审查方回复必须包含三样：');
    plan.handoff.review.forEach((s, i) => handoffLines.push(`${i + 1}. ${s}`));
  }

  const preamble = [
    plan.rules?.length ? `【铁律】\n${plan.rules.map((r) => `- ${r}`).join('\n')}` : '',
    roleLines.length ? `【角色分工】\n${roleLines.join('\n')}` : '',
    modelNotes.length ? `【模型标注】（仅记录与显示，系统不代为切换）\n${modelNotes.map((s) => `- ${s}`).join('\n')}` : '',
    handoffLines.length ? `【交接格式】\n${handoffLines.join('\n')}` : '',
  ].filter(Boolean).join('\n\n');

  // 用户没填任务时用方案模板；都没填就报错，不静默造一个空任务。
  const srcTasks = Array.isArray(body.tasks) && body.tasks.length
    ? body.tasks
    : (plan.tasks ?? []).map((t) => ({
      title: t.title,
      brief: t.brief,
      requiredCapabilities: t.caps,
      permissionNeeded: t.permission,
      ...(t.output ? { outputPath: t.output } : {}),
      acceptance: { minBytes: t.minBytes, mustContain: t.mustContain },
      ...(t.workspace ? { workspace: t.workspace } : {}),
      ...(t.allowedPaths?.length ? { allowedPaths: t.allowedPaths } : {}),
      ...(t.role ? { role: t.role } : {}),
    }));

  if (!srcTasks.length) {
    throw new PresetError('该方案没有任务模板，请在派单表单里至少填一个任务', 'tasks');
  }

  const tasks = srcTasks.map((t, i) => {
    const brief = [preamble, String(t.brief ?? '').trim()].filter(Boolean).join('\n\n---\n\n');
    const acceptance = { ...(t.acceptance ?? {}) };
    // 交接格式要能被机器验：把关键锚点加进 mustContain（去重，不覆盖用户已填的）
    const anchors = [];
    if (plan.handoff?.execute?.length) anchors.push('diff', '原始输出', '未验证');
    const must = Array.isArray(acceptance.mustContain) ? acceptance.mustContain.slice() : [];
    for (const a of anchors) if (!must.includes(a)) must.push(a);
    if (must.length) acceptance.mustContain = must;
    // 每条任务归一个位置：没写按「执行」算。位置对应的成员在派单时由 meta.roles 查出来
    const role = String(t.role ?? '').trim().toLowerCase() || 'execute';
    if (!ROLES.includes(role)) throw new PresetError(`任务 ${i + 1} 的位置只能是 ${ROLES.join(' / ')}，现在写的是「${t.role}」`, `tasks[${i}].role`);
    return {
      ...t,
      role,
      brief,
      acceptance,
      meta: {
        ...(t.meta ?? {}),
        planId: plan.id,
        planName: plan.name,
        teamId: team?.id ?? null,
        roles: Object.fromEntries(ROLES.map((k) => [k, plan.roles?.[k]?.driverId ?? null])),
        models: Object.fromEntries(ROLES.map((k) => [k, plan.roles?.[k]?.model || null])),
        index: i,
      },
    };
  });

  const objective = String(body.objective ?? '').trim()
    || plan.objective
    || plan.name;

  // 执行通过后自动派审查：方案的审查位置有成员、这一单里有执行类任务、调用方没有关掉时才带上。
  // 带上的是一份「审查约定」，面板在执行会话收尾时据此另发一张审查单（见 panel/autoReview.mjs）。
  const reviewer = plan.roles?.review?.driverId || null;
  const wantsReview = body.autoReview !== false && Boolean(reviewer) && tasks.some((t) => t.role !== 'review');

  // excludeMocks、driverId、workspace、allowedPaths 是派单接口的参数，和方案无关：
  // 选了方案也要原样带过去，否则会被展开过程悄悄丢掉（例如「演练时放开模拟成员」按默认排除处理）。
  return {
    objective,
    tasks,
    skipDiscussion: body.skipDiscussion ?? true,
    planId: plan.id,
    teamId: team?.id ?? null,
    ...(typeof body.excludeMocks === 'boolean' ? { excludeMocks: body.excludeMocks } : {}),
    ...(body.driverId ? { driverId: String(body.driverId) } : {}),
    ...(typeof body.workspace === 'string' && body.workspace.trim() ? { workspace: body.workspace } : {}),
    ...(Array.isArray(body.allowedPaths) ? { allowedPaths: body.allowedPaths } : {}),
    ...(wantsReview ? {
      autoReview: {
        driverId: reviewer,
        duty: str(plan.roles.review.duty, 600),
        forbid: str(plan.roles.review.forbid, 600),
        handoff: plan.handoff?.review ?? [],
      },
    } : {}),
  };
}