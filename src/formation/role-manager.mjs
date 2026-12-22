/**
 * V2 阶段 1：Role Registry（职位系统）
 *
 * - 系统预设 11 个职位写死在代码里（不可被覆盖/删除），保证每个部署都有同一套基线。
 * - 自定义职位持久化到 config/roles.json（{ version:1, roles:[...] }），保存即落盘、重启可加载。
 * - 职位职责（responsibilities）与调用时机（whenToUse / whenNotToUse）是必填的语义字段；
 *   权限位（canWriteFiles / canRunCommands / canCallAgents / canReviewOthers / canApprove / hasVeto）
 *   存成布尔字段，后续阶段 3/5 的权限校验必须读这里，不能只塞进 prompt。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 任务书 3.2 列出的结构化能力（机器判断用）。成员可拥有额外能力键，但职位需求只用这套或自由 tag。 */
export const CANONICAL_CAPABILITIES = [
  'analysis', 'planning', 'file-read', 'file-write', 'local-exec', 'code-review', 'testing', 'document-writing',
];

export const PERMISSION_KEYS = [
  'canWriteFiles', 'canRunCommands', 'canCallAgents', 'canReviewOthers', 'canApprove', 'hasVeto',
];

/** 权限字段的显式中文标签与说明（API/UI 共用，避免各页面各写一套英文键含义） */
export const PERMISSION_LABELS = Object.freeze({
  canWriteFiles: '可写文件',
  canRunCommands: '可执行命令',
  canCallAgents: '可调用成员',
  canReviewOthers: '可审查他人',
  canApprove: '可审批',
  hasVeto: '有否决权',
});

export const PERMISSION_DESCRIPTIONS = Object.freeze({
  canWriteFiles: '允许修改/产出文件；与“可审查他人”同时授予会被视为执行+审查混合权限',
  canRunCommands: '允许执行本地命令；不能通过改自定义职位名称绕过自审限制',
  canCallAgents: '允许在任务中继续调用其他成员或发起求助',
  canReviewOthers: '允许审查/验收他人产物；不能与执行权限合在同一个成员身上',
  canApprove: '允许通过审批闸门',
  hasVeto: '允许对交付结论行使否决',
});

export const PRESET_ROLES = [
  {
    id: 'captain', name: '队长', preset: true,
    description: '团队的入口与终点：理解用户需求、拆分给队友、汇总结果并向用户回复。',
    responsibilities: '理解目标、决定编队、分派任务、跟进进度、整合各方结果并对用户负责。',
    whenToUse: '每个任务都恰好需要一名队长；需要统一入口、分发与收口时。',
    whenNotToUse: '具体执行、审查自己派出的工作时（审查须另有他人）。',
    requiredCapabilities: ['analysis'],
    forbiddenActions: ['不得独立审查自己完成的工作', '不得绕过审批执行高风险操作'],
    permissions: { canWriteFiles: false, canRunCommands: false, canCallAgents: true, canReviewOthers: false, canApprove: true, hasVeto: false },
  },
  {
    id: 'planner', name: '规划师', preset: true,
    description: '把复杂需求拆成可执行的步骤、依赖和验收标准。',
    responsibilities: '拆解需求、给出步骤与依赖、定义验收标准与风险点。',
    whenToUse: '需求较大、路径不清晰、需要先出方案再执行时。',
    whenNotToUse: '单步小改动或已有明确方案时。',
    requiredCapabilities: ['analysis', 'planning'],
    forbiddenActions: ['不得直接改动产物文件'],
    permissions: { canWriteFiles: false, canRunCommands: false, canCallAgents: false, canReviewOthers: false, canApprove: false, hasVeto: false },
  },
  {
    id: 'executor', name: '主执行者', preset: true,
    description: '负责实际动手完成工作（写代码、改文件、执行命令）。',
    responsibilities: '按任务指令完成实现并提交产物，报告改动与验证结果。',
    whenToUse: '需要实际产出代码/文件/命令结果的主任务。',
    whenNotToUse: '纯讨论、纯审查任务。',
    requiredCapabilities: ['file-read', 'file-write', 'local-exec'],
    forbiddenActions: ['不得审查自己完成的工作', '不得越权修改允许范围之外的文件'],
    permissions: { canWriteFiles: true, canRunCommands: true, canCallAgents: false, canReviewOthers: false, canApprove: false, hasVeto: false },
  },
  {
    id: 'co-executor', name: '辅助执行者', preset: true,
    description: '协助主执行者完成一部分工作或补充验证。',
    responsibilities: '承担主执行者拆分出的子任务，或协助复现/验证。',
    whenToUse: '任务量大、需要并行或交叉验证时。',
    whenNotToUse: '任务很小、主执行者即可完成时。',
    requiredCapabilities: ['file-read', 'local-exec'],
    forbiddenActions: ['不得审查自己完成的工作'],
    permissions: { canWriteFiles: true, canRunCommands: true, canCallAgents: false, canReviewOthers: false, canApprove: false, hasVeto: false },
  },
  {
    id: 'code-reviewer', name: '代码审查员', preset: true,
    description: '审查代码改动与实现质量，挑毛病、指出风险。',
    responsibilities: '阅读变更范围与 diff，判断正确性、回归风险与可维护性问题，给出可复现的证据。',
    whenToUse: '实现提交后、合并之前。',
    whenNotToUse: '审查自己完成的代码；纯文档任务。',
    requiredCapabilities: ['analysis', 'file-read', 'code-review'],
    forbiddenActions: ['不得修改被审查任务的产物文件', '不得审查自己完成的工作'],
    permissions: { canWriteFiles: false, canRunCommands: false, canCallAgents: false, canReviewOthers: true, canApprove: false, hasVeto: false },
  },
  {
    id: 'requirement-reviewer', name: '需求审查员', preset: true,
    description: '核对产物是否满足原始需求与验收标准。',
    responsibilities: '对照需求逐条核验、指出遗漏或偏差。',
    whenToUse: '交付验收前、需求有歧义或变更时。',
    whenNotToUse: '审查自己完成的工作。',
    requiredCapabilities: ['analysis', 'file-read'],
    forbiddenActions: ['不得审查自己完成的工作'],
    permissions: { canWriteFiles: false, canRunCommands: false, canCallAgents: false, canReviewOthers: true, canApprove: false, hasVeto: false },
  },
  {
    id: 'tester', name: '测试员', preset: true,
    description: '设计测试用例、执行预定义测试命令、判读输出并写测试报告。',
    responsibilities: '设计用例、运行机器验收命令、记录原始输出、判定通过/失败并写报告。',
    whenToUse: '任务需要独立验证（场景 B：执行后独立审查）。',
    whenNotToUse: '测试自己写出来的实现。',
    requiredCapabilities: ['testing', 'local-exec', 'file-read'],
    forbiddenActions: ['不得审查/测试自己完成的工作', '不得修改被测实现来让测试变绿'],
    permissions: { canWriteFiles: false, canRunCommands: true, canCallAgents: false, canReviewOthers: true, canApprove: false, hasVeto: false },
  },
  {
    id: 'security-auditor', name: '安全审查员', preset: true,
    description: '审查权限、密钥、注入、越权与破坏性操作风险。',
    responsibilities: '检查权限边界、凭据暴露、危险命令与数据安全风险。',
    whenToUse: '涉及系统配置、权限、网络、凭据或删除类操作时。',
    whenNotToUse: '纯样式/文案改动。',
    requiredCapabilities: ['analysis', 'file-read', 'code-review'],
    forbiddenActions: ['不得在报告里明文复述密钥/令牌', '不得审查自己完成的工作'],
    permissions: { canWriteFiles: false, canRunCommands: false, canCallAgents: false, canReviewOthers: true, canApprove: false, hasVeto: false },
  },
  {
    id: 'researcher', name: '研究员', preset: true,
    description: '查资料、做对比调研并整理结论与来源。',
    responsibilities: '检索、核验、对比分析并给出来源可追溯的结论。',
    whenToUse: '需要外部信息、技术选型或事实核查时。',
    whenNotToUse: '不依赖外部信息的本地实现任务。',
    requiredCapabilities: ['analysis', 'document-writing'],
    forbiddenActions: ['不得编造来源'],
    permissions: { canWriteFiles: true, canRunCommands: false, canCallAgents: false, canReviewOthers: false, canApprove: false, hasVeto: false },
  },
  {
    id: 'writer', name: '文档编写', preset: true,
    description: '把结论、方案与过程写成结构化文档。',
    responsibilities: '撰写/整理方案、报告、说明文档并保持可读、可追溯。',
    whenToUse: '需要沉淀文档、写报告或用户可读的交付物时。',
    whenNotToUse: '同一任务中编写者不能同时担任最终审查员。',
    requiredCapabilities: ['document-writing', 'file-write'],
    forbiddenActions: ['不得篡改他人已确认的原始测试输出'],
    permissions: { canWriteFiles: true, canRunCommands: false, canCallAgents: false, canReviewOthers: false, canApprove: false, hasVeto: false },
  },
  {
    id: 'final-auditor', name: '最终验收员', preset: true,
    description: '在所有环节完成后做终检，对照验收场景给出放行或打回结论。',
    responsibilities: '核对验收标准与证据链，判定 PASS/FAIL 并说明理由。',
    whenToUse: '阶段交付或最终交付前最后一次把关。',
    whenNotToUse: '审查自己完成的工作。',
    requiredCapabilities: ['analysis', 'file-read'],
    forbiddenActions: ['不得审查自己完成的工作', '不得在无证据时宣布通过'],
    permissions: { canWriteFiles: false, canRunCommands: false, canCallAgents: false, canReviewOthers: true, canApprove: true, hasVeto: true },
  },
];

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const PRESET_IDS = new Set(PRESET_ROLES.map((r) => r.id));

export class RoleError extends Error {
  constructor(message, { status = 400, field = null } = {}) {
    super(message);
    this.name = 'RoleError';
    this.status = status;
    this.field = field;
  }
}

const clampText = (v, max) => String(v ?? '').trim().slice(0, max);
const toStringList = (v, maxItems = 20, maxLen = 160) => {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new RoleError('字段必须是字符串数组', { field: 'list' });
  return v.map((x) => clampText(x, maxLen)).filter(Boolean).slice(0, maxItems);
};

/** 校验并规范一条自定义职位输入 */
export function normalizeCustomRole(input = {}) {
  const id = String(input.id ?? '').trim().toLowerCase();
  if (!ID_PATTERN.test(id)) throw new RoleError('职位 id 只能用小写字母/数字/连字符/下划线，2–40 位', { field: 'id' });
  if (PRESET_IDS.has(id)) throw new RoleError(`「${id}」是系统预设职位，不能覆盖`, { field: 'id', status: 409 });
  const name = clampText(input.name, 40);
  if (!name) throw new RoleError('职位名称必填', { field: 'name' });
  const responsibilities = clampText(input.responsibilities, 800);
  if (!responsibilities) throw new RoleError('「负责什么」必填', { field: 'responsibilities' });
  const whenToUse = clampText(input.whenToUse, 800);
  if (!whenToUse) throw new RoleError('「什么情况下调用」必填', { field: 'whenToUse' });
  // 能力键统一小写去重，保证与 Agent Registry / 校验器的能力键口径一致
  const requiredCapabilities = [...new Set(toStringList(input.requiredCapabilities ?? [], 20, 60).map((x) => x.toLowerCase()))];
  const p = input.permissions && typeof input.permissions === 'object' ? input.permissions : {};
  const permissions = {};
  for (const k of PERMISSION_KEYS) permissions[k] = Boolean(p[k]);
  return {
    id,
    name,
    preset: false,
    description: clampText(input.description, 400),
    responsibilities,
    whenToUse,
    whenNotToUse: clampText(input.whenNotToUse, 800),
    requiredCapabilities,
    forbiddenActions: toStringList(input.forbiddenActions ?? [], 20, 200),
    permissions,
    updatedAt: new Date().toISOString(),
  };
}

/** 自定义职位持久化：config/roles.json = { version:1, roles:[...] } */
export class RoleManager {
  constructor(path) {
    this.path = path;
    this.custom = [];
    this.#load();
  }

  #load() {
    try {
      if (!existsSync(this.path)) return;
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      if (Array.isArray(raw?.roles)) {
        this.custom = raw.roles.filter((r) => r && typeof r.id === 'string' && !PRESET_IDS.has(r.id));
      }
    } catch {
      this.custom = [];
    }
  }

  #persist() {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, roles: this.custom }, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  list() {
    return [...PRESET_ROLES.map((r) => ({ ...r, permissions: { ...r.permissions }, requiredCapabilities: [...r.requiredCapabilities], forbiddenActions: [...r.forbiddenActions] })), ...this.custom];
  }

  get(id) {
    return this.list().find((r) => r.id === id) ?? null;
  }

  upsert(input = {}) {
    const role = normalizeCustomRole(input);
    const idx = this.custom.findIndex((r) => r.id === role.id);
    if (idx >= 0) this.custom[idx] = role; else this.custom.push(role);
    this.#persist();
    return role;
  }

  remove(id) {
    const key = String(id ?? '');
    if (PRESET_IDS.has(key)) throw new RoleError('系统预设职位不能删除', { status: 403, field: 'id' });
    const before = this.custom.length;
    this.custom = this.custom.filter((r) => r.id !== key);
    if (this.custom.length === before) return false;
    this.#persist();
    return true;
  }
}