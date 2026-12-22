/**
 * V2.3 WP-02：成员发现与匹配（只读现有 Agent Registry，不建立第二套成员主数据）
 * - 硬条件：能力（V2.2 同义口径，标明 explicit/equivalent）、工具权限、在线/健康、自排除、黑名单、职位限制
 * - 软条件：能力匹配度、可用性、当前负载
 * - 输出候选理由与未满足条件；无候选返回 NO_CANDIDATE
 */
import { agentCapabilityLevel, CAPABILITY_SYNONYMS, validateTeam } from './formation-validator.mjs';

export const MATCH_RULE_CODES = Object.freeze({
  SELF: 'EXCLUDED_SELF',
  OFFLINE: 'STATUS_UNAVAILABLE',
  DISABLED: 'MEMBER_DISABLED',
  BLACKLISTED: 'BLACKLISTED',
  ROLE_NOT_ALLOWED: 'ROLE_NOT_ALLOWED',
  MISSING_CAPABILITY: 'MISSING_CAPABILITY',
  MISSING_TOOL: 'MISSING_TOOL_PERMISSION',
});

const USABLE = new Set(['connected', 'busy', 'available']);

/** 能力匹配明细：显式声明优先；同义能力只标 equivalent，不伪装成精确声明 */
export function describeCapabilityMatch(agent, cap) {
  const caps = agent?.capabilities ?? {};
  const explicit = typeof caps[cap] === 'number' ? caps[cap] : 0;
  if (explicit > 0) return { cap, level: explicit, via: 'explicit' };
  for (const src of CAPABILITY_SYNONYMS[cap] ?? []) {
    const lv = typeof caps[src] === 'number' ? caps[src] : 0;
    if (lv > 0) return { cap, level: lv, via: 'equivalent', from: src };
  }
  return { cap, level: 0, via: 'missing' };
}

/** 工具权限硬条件：requiredTools 必须由成员显式声明（工具能力不用同义推断） */
function describeToolMatch(agent, tool) {
  const caps = agent?.capabilities ?? {};
  const lv = typeof caps[tool] === 'number' ? caps[tool] : 0;
  return { tool, level: lv, ok: lv > 0 };
}

/**
 * @param {object} req  求助请求（HelpRequest）或配队槽位需求
 * @param {object[]} agents  buildAgentRegistry 输出数组
 * @param {object} opts  { excludeMemberIds?: string[], maxCandidates?: number, updatedAt?: string, excludeRequester?: boolean }
 *   excludeRequester 默认 true（动态协作必须排除求助者本人）；配队推荐传 false，内部仍不自动排除任何成员
 */
export function findCandidates(req, agents = [], opts = {}) {
  const requesterId = String(req.requesterId ?? '');
  const requiredCapabilities = Array.isArray(req.requiredCapabilities) ? req.requiredCapabilities : [];
  const requiredTools = Array.isArray(req.requiredTools) ? req.requiredTools : [];
  const excludeRequester = opts.excludeRequester !== false;
  const exclude = new Set([...(opts.excludeMemberIds ?? []), ...(req.excludedMemberIds ?? [])].map(String));
  if (excludeRequester && requesterId) exclude.add(requesterId);
  const maxCandidates = Math.max(1, Number(opts.maxCandidates) || 5);
  const updatedAt = opts.updatedAt ?? new Date().toISOString();
  const candidates = [];
  const excluded = [];

  for (const agent of Array.isArray(agents) ? agents : []) {
    if (!agent?.id) continue;
    const id = String(agent.id);
    const unmet = [];
    const isRequester = excludeRequester && requesterId && id === requesterId;
    if (isRequester) unmet.push({ code: MATCH_RULE_CODES.SELF, detail: '请求者本人不参与候选' });
    if (exclude.has(id) && !isRequester) unmet.push({ code: MATCH_RULE_CODES.BLACKLISTED, detail: '在排除名单/请求链中' });
    if (agent.enabled === false || agent.status === 'disabled') unmet.push({ code: MATCH_RULE_CODES.DISABLED, detail: '成员已禁用' });
    else if (!USABLE.has(String(agent.status ?? ''))) unmet.push({ code: MATCH_RULE_CODES.OFFLINE, detail: `状态不可用：${agent.status ?? 'unknown'}` });
    if (req.requiredRoleId && Array.isArray(agent.allowedRoles)
      && !(opts.emptyAllowedRolesMeansNoRestriction && agent.allowedRoles.length === 0)
      && !agent.allowedRoles.includes(req.requiredRoleId)) {
      unmet.push({ code: MATCH_RULE_CODES.ROLE_NOT_ALLOWED, detail: `职位 ${req.requiredRoleId} 未被允许` });
    }
    const matchedCaps = [];
    for (const cap of requiredCapabilities) {
      const m = describeCapabilityMatch(agent, cap);
      if (m.level > 0) matchedCaps.push(m);
      else unmet.push({ code: MATCH_RULE_CODES.MISSING_CAPABILITY, capability: cap, detail: `缺少必需能力：${cap}` });
    }
    const matchedTools = [];
    for (const tool of requiredTools) {
      const t = describeToolMatch(agent, tool);
      if (t.ok) matchedTools.push(t);
      else unmet.push({ code: MATCH_RULE_CODES.MISSING_TOOL, tool, detail: `缺少工具权限/能力：${tool}` });
    }
    if (unmet.length) {
      excluded.push({
        memberId: id, name: agent.name ?? id, status: agent.status ?? null,
        unmet, reasons: unmet.map((u) => u.detail),
      });
      continue;
    }
    const capScore = matchedCaps.length ? matchedCaps.reduce((s, m) => s + Math.min(1, m.level), 0) / matchedCaps.length : 0;
    const load = Math.max(0, Number(agent.currentLoad) || 0);
    const availability = agent.status === 'connected' || agent.status === 'available' ? 1 : 0.4;
    const loadScore = 1 / (1 + load);
    const score = Math.round((0.55 * capScore + 0.3 * availability + 0.15 * loadScore) * 1000) / 1000;
    const reasons = [
      ...matchedCaps.map((m) => (m.via === 'explicit' ? `具备能力 ${m.cap}（显式声明 ${m.level}）` : `具备能力 ${m.cap}（同义能力 ${m.from}=${m.level}，等价口径）`)),
      ...matchedTools.map((t) => `具备工具能力 ${t.tool}（显式声明 ${t.level}）`),
      `在线状态 ${agent.status}，当前负载 ${load}`,
    ];
    candidates.push({
      memberId: id, name: agent.name ?? id, kind: agent.kind ?? null,
      status: agent.status ?? null, statusLabel: agent.statusLabel ?? null,
      score, currentLoad: load,
      matchedCapabilities: matchedCaps, matchedTools, reasons,
      updatedAt,
    });
  }
  candidates.sort((a, b) => (b.score - a.score) || String(a.memberId).localeCompare(String(b.memberId)));
  return {
    ok: candidates.length > 0,
    code: candidates.length > 0 ? 'OK' : 'NO_CANDIDATE',
    candidates: candidates.slice(0, maxCandidates),
    excluded,
    updatedAt,
  };
}

export const TEAM_RECOMMEND_CODES = Object.freeze({
  OK: 'OK',
  NO_CANDIDATE: 'NO_CANDIDATE',
  UNKNOWN_ROLE: 'UNKNOWN_ROLE',
  VALIDATION_CONFLICT: 'TEAM_VALIDATION_CONFLICT',
});

/**
 * V3 P3-06：配队智能推荐（纯函数，只读 Registry/Role/Validator，不写任何草稿或成员状态）。
 * - 复用 findCandidates 的能力/状态/职位过滤与打分权重（不复制第二套 matcher）；
 * - 再对每个候选套用 validateTeam（draft 模式）检查重复占槽、自审、职位权限冲突等团队规则；
 * - 返回每个职位槽的候选排序与可解释理由，以及被淘汰成员的未满足条件；是否采用由用户显式决定。
 *
 * @param {object} input { team, roles, agents, maxPerSlot?: number, updatedAt?: string }
 * @returns {{ ok:boolean, code:string, teamId:string|null, slots:Array, updatedAt:string }}
 */
export function recommendTeamMembers({ team, roles = [], agents = [], maxPerSlot = 3, updatedAt } = {}) {
  const roleList = Array.isArray(roles) ? roles : [];
  const roleMap = new Map(roleList.map((r) => [r.id, r]));
  const agentList = Array.isArray(agents) ? agents : [];
  const slots = Array.isArray(team?.slots) ? team.slots : [];
  const limit = Math.max(1, Math.min(Number(maxPerSlot) || 3, 20));
  const at = updatedAt ?? new Date().toISOString();
  const slotResults = [];

  for (const slot of slots) {
    const role = roleMap.get(slot?.roleId) ?? null;
    const base = {
      slotId: slot?.slotId ?? null,
      roleId: slot?.roleId ?? null,
      roleName: role?.name ?? slot?.roleId ?? null,
      currentMemberId: slot?.memberId ?? null,
    };
    if (!role) {
      const detail = `未知职位：${slot?.roleId ?? '(空)'}`;
      slotResults.push({
        ...base, requiredCapabilities: [], requiredTools: [],
        candidates: [],
        excluded: [{ memberId: null, name: null, status: null, unmet: [{ code: TEAM_RECOMMEND_CODES.UNKNOWN_ROLE, detail }], reasons: [detail] }],
      });
      continue;
    }
    // 职位权限 → 工具能力硬条件：可写文件要求 file-write，可执行命令要求 local-exec
    const requiredCapabilities = Array.isArray(role.requiredCapabilities) ? [...role.requiredCapabilities] : [];
    const requiredTools = [];
    if (role.permissions?.canWriteFiles) requiredTools.push('file-write');
    if (role.permissions?.canRunCommands) requiredTools.push('local-exec');
    const req = { requiredRoleId: role.id, requiredCapabilities, requiredTools };
    const matched = findCandidates(req, agentList, {
      excludeRequester: false,
      emptyAllowedRolesMeansNoRestriction: true, // 与 validateTeam 口径一致：allowedRoles 为空数组=未限制
      maxCandidates: Math.max(1, agentList.length),
      updatedAt: at,
    });
    const candidates = [];
    const teamExcluded = [];
    for (const cand of matched.candidates) {
      // 团队级校验：只检查与当前槽位/该候选人相关的硬错误，避免被其他槽位的既有问题连带淘汰
      const draftTeam = {
        ...team,
        slots: slots.map((s) => (s.slotId === slot.slotId ? { ...s, memberId: cand.memberId } : s)),
      };
      const validation = validateTeam(draftTeam, { roles: roleList, agents: agentList, mode: 'draft' });
      const relevantErrors = validation.errors.filter((e) => e.slotId === slot.slotId || e.memberId === cand.memberId);
      if (relevantErrors.length) {
        const reasons = relevantErrors.map((e) => e.message);
        teamExcluded.push({
          memberId: cand.memberId, name: cand.name, status: cand.status,
          unmet: relevantErrors.map((e) => ({ code: e.code, detail: e.message })),
          reasons,
        });
        continue;
      }
      const relevantWarnings = validation.warnings.filter((w) => w.slotId === slot.slotId || w.memberId === cand.memberId);
      candidates.push({
        ...cand,
        validation: { ok: true, warnings: relevantWarnings.map((w) => ({ code: w.code, message: w.message })) },
        reasons: [
          ...cand.reasons,
          ...relevantWarnings.map((w) => `提示：${w.message}`),
          ...(relevantWarnings.length ? [] : ['团队校验通过：无硬冲突']),
        ],
      });
    }
    slotResults.push({
      ...base,
      requiredCapabilities,
      requiredTools,
      candidates: candidates.slice(0, limit),
      excluded: [...matched.excluded, ...teamExcluded],
    });
  }

  const ok = slotResults.some((s) => s.candidates.length > 0);
  return {
    ok,
    code: ok ? TEAM_RECOMMEND_CODES.OK : TEAM_RECOMMEND_CODES.NO_CANDIDATE,
    teamId: team?.id ?? null,
    slots: slotResults,
    updatedAt: at,
  };
}