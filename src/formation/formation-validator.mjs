/**
 * V2 阶段 2：编队合法性校验（纯函数，无 IO）
 *
 * 硬约束（errors，会阻止保存为模板/创建任务快照）：
 *  - 职位必须存在于 Role Registry；成员必须存在于 Agent Registry 且 ID 真实；
 *  - 成员必须满足该职位的必需能力（缺失 → MISSING_CAPABILITY）；
 *  - 成员声明了可担任职位（allowedRoles）时，职位必须在其中；
 *  - 同一编队内默认一个成员只能占一个职位槽（除非 rules.allowMultiPosition=true）；
 *  - 禁止自己审查自己：同一成员不能同时占执行类职位与审查类职位；
 *  - 队长槽最多一个（严格模式恰好一个）。
 * 软约束（warnings，明确提示但不拦草稿）：
 *  - 成员离线/异常/被禁用 → MEMBER_OFFLINE（阶段 4/5 执行前需处理）；
 *  - 空职位槽 → EMPTY_SLOT（任务允许空槽，但会提示）。
 * 不限制职位数量（不硬编码 4/5/8 人）。
 */

export const EXECUTOR_ROLE_IDS = ['executor', 'co-executor', 'writer', 'researcher'];
export const REVIEWER_ROLE_IDS = ['code-reviewer', 'requirement-reviewer', 'tester', 'security-auditor', 'final-auditor'];

export const TEAM_STATUS = { DRAFT: 'draft', TEMPLATE: 'template' };

/**
 * 能力同义映射（只做语义上必然/合理具备的派生，不修改成员原始能力表，避免虚构分数）：
 *  - 能写文件的成员必然能读文件：file-read ← file-write
 *  - 能生成结构化文档/做规划的成员具备分析能力：analysis ← planning / doc-gen
 *  - doc-gen / writing 视为文档编写能力：document-writing ← doc-gen / writing
 *  - planning / code-review / testing / local-exec 必须成员自己明确声明，不做牵连
 */
export const CAPABILITY_SYNONYMS = Object.freeze({
  'file-read': ['file-write'],
  'analysis': ['planning', 'doc-gen'],
  'document-writing': ['doc-gen', 'writing'],
});

/** 成员在某项职位能力上的有效等级（0 表示不具备）；取成员显式声明与该能力同义来源的最大值。 */
export function agentCapabilityLevel(agent, capability) {
  const caps = agent?.capabilities ?? {};
  const keys = [capability, ...(CAPABILITY_SYNONYMS[capability] ?? [])];
  let level = 0;
  for (const k of keys) {
    const v = caps[k];
    if (typeof v === 'number' && Number.isFinite(v) && v > level) level = v;
  }
  return level;
}

/**
 * 执行/审查角色语义判定（P3-04）：
 * - 预设角色保持既有 ID 语义（tester 虽有 canRunCommands，但属于审查类，不算执行类）；
 * - 自定义角色不能靠改名隐藏危险权限：具备 canWriteFiles 的自定义职位一律视为执行类；
 *   仅 canRunCommands 且不审查他人的自定义职位也视为执行类；canReviewOthers 一律视为审查类。
 * - 因此自定义职位同时授予 canWriteFiles + canReviewOthers 会同时落入执行与审查两类，校验器会拦截。
 */
export function isReviewerRole(role) {
  if (!role) return false;
  const id = String(role.id ?? '');
  if (REVIEWER_ROLE_IDS.includes(id)) return true;
  if (EXECUTOR_ROLE_IDS.includes(id)) return false;
  return Boolean(role.permissions?.canReviewOthers);
}
export function isExecutorRole(role) {
  if (!role) return false;
  const id = String(role.id ?? '');
  if (EXECUTOR_ROLE_IDS.includes(id)) return true;
  if (REVIEWER_ROLE_IDS.includes(id)) return false;
  const p = role.permissions ?? {};
  if (p.canWriteFiles) return true;
  return Boolean(p.canRunCommands && !p.canReviewOthers);
}

/**
 * @param {object} team { id, name, status, slots:[{slotId, roleId, memberId, isCaptain, title?, roleOverrides?}], rules? }
 * @param {object} ctx  { roles: Array|Map, agents: Array, mode?: 'draft'|'template'|'snapshot' }
 * @returns {{ ok:boolean, errors:Array, warnings:Array }}
 */
export function validateTeam(team, ctx = {}) {
  const mode = ctx.mode ?? (team?.status === TEAM_STATUS.TEMPLATE ? 'template' : 'draft');
  const strict = mode === 'template' || mode === 'snapshot';
  const errors = [];
  const warnings = [];
  const pushErr = (code, message, extra = {}) => errors.push({ code, message, ...extra });
  const pushWarn = (code, message, extra = {}) => warnings.push({ code, message, ...extra });

  const roleList = Array.isArray(ctx.roles) ? ctx.roles : [];
  const roleMap = ctx.roles instanceof Map ? ctx.roles : new Map(roleList.map((r) => [r.id, r]));
  const agentList = Array.isArray(ctx.agents) ? ctx.agents : [];
  const agentMap = new Map(agentList.map((a) => [a.id, a]));

  if (!team || typeof team !== 'object') {
    pushErr('BAD_TEAM', '编队数据为空');
    return { ok: false, errors, warnings };
  }
  if (!String(team.name ?? '').trim()) pushErr('NAME_REQUIRED', '编队名称必填', { field: 'name' });
  const slots = Array.isArray(team.slots) ? team.slots : null;
  if (!slots) {
    pushErr('SLOTS_REQUIRED', 'slots 必须是数组', { field: 'slots' });
    return { ok: false, errors, warnings };
  }
  if (strict && slots.length === 0) pushErr('NO_SLOTS', '至少需要一个职位槽才能保存为模板或创建任务', { field: 'slots' });
  if (!strict && slots.length === 0) pushWarn('NO_SLOTS', '草稿还没有职位槽', { field: 'slots' });

  const seenSlotIds = new Set();
  const memberSlots = new Map(); // memberId -> [{slotId, roleId}]
  let captainCount = 0;
  let captainSlotId = null;

  slots.forEach((slot, idx) => {
    const sid = typeof slot?.slotId === 'string' && slot.slotId ? slot.slotId : null;
    if (!sid) {
      pushErr('SLOT_ID_REQUIRED', `第 ${idx + 1} 个职位槽缺少 slotId`, { index: idx });
    } else if (seenSlotIds.has(sid)) {
      pushErr('DUPLICATE_SLOT_ID', `slotId 重复：${sid}`, { slotId: sid });
    } else {
      seenSlotIds.add(sid);
    }
    const role = roleMap.get(slot?.roleId) ?? null;
    if (!role) {
      pushErr('UNKNOWN_ROLE', `职位槽 ${sid ?? idx} 指向不存在的职位：${slot?.roleId ?? '(空)'}`, { slotId: sid, roleId: slot?.roleId ?? null });
    } else if (!role.preset && isExecutorRole(role) && isReviewerRole(role)) {
      // 自定义职位同时带执行与审查权限：不靠自定义名称/ID 绕过自审硬约束
      pushErr('ROLE_PERMISSION_CONFLICT', `自定义职位「${role.name || role.id}」同时具备执行权限与审查权限，不能再靠改名绕过自审限制；请拆成执行、审查两个职位`, { slotId: sid, roleId: role.id });
    }
    if (slot?.isCaptain) {
      captainCount += 1;
      captainSlotId = sid ?? captainSlotId;
    }

    const memberId = slot?.memberId ?? null;
    if (!memberId) {
      pushWarn('EMPTY_SLOT', `职位槽 ${sid ?? idx}（${role?.name ?? slot?.roleId ?? '?'}）还是空的`, { slotId: sid, roleId: slot?.roleId ?? null });
      return;
    }
    const agent = agentMap.get(memberId);
    if (!agent) {
      pushErr('UNKNOWN_MEMBER', `职位槽 ${sid ?? idx} 指向不存在的成员：${memberId}`, { slotId: sid, memberId });
      return;
    }
    if (!memberSlots.has(memberId)) memberSlots.set(memberId, []);
    memberSlots.get(memberId).push({ slotId: sid, roleId: slot?.roleId ?? null, role });

    // 可担任职位（成员 profile 里声明过的白名单）
    if (Array.isArray(agent.allowedRoles) && agent.allowedRoles.length && role && !agent.allowedRoles.includes(role.id)) {
      pushErr('ROLE_NOT_ALLOWED', `成员 ${agent.name || memberId} 的可担任职位不含 ${role.name || role.id}`, { slotId: sid, memberId, roleId: role.id });
    }
    // 必需能力：每项都要真实具备（显式声明或同义能力派生，等级 > 0）
    if (role) {
      for (const cap of role.requiredCapabilities ?? []) {
        if (!(agentCapabilityLevel(agent, cap) > 0)) {
          pushErr('MISSING_CAPABILITY', `成员 ${agent.name || memberId} 缺少职位「${role.name}」必需能力：${cap}`, { slotId: sid, memberId, roleId: role.id, capability: cap });
        }
      }
    }
    // 离线提示：离线/异常/禁用都明确说出来
    if (agent.status && agent.status !== 'connected' && agent.status !== 'busy') {
      pushWarn('MEMBER_OFFLINE', `成员 ${agent.name || memberId} 当前不可用（${agent.statusLabel || agent.status}${agent.healthDetail ? '：' + agent.healthDetail : ''}），该职位槽 ${sid ?? idx} 暂时无法接单`, { slotId: sid, memberId, status: agent.status });
    }
  });

  // 一个成员占多个槽位
  const allowMultiPosition = Boolean(team.rules?.allowMultiPosition);
  for (const [memberId, list] of memberSlots) {
    if (list.length > 1) {
      const name = agentMap.get(memberId)?.name || memberId;
      if (allowMultiPosition) {
        pushWarn('MULTI_POSITION', `成员 ${name} 同时占据 ${list.length} 个职位槽（已开启多职位模式）：${list.map((x) => x.roleId).join('、')}`, { memberId, slots: list.map((x) => x.slotId) });
      } else {
        pushErr('DUPLICATE_MEMBER', `成员 ${name} 同时占据多个职位槽（未开启多职位模式）：${list.map((x) => x.roleId).join('、')}`, { memberId, slots: list.map((x) => x.slotId) });
      }
    }
    // 自己审查自己：同一成员同时有执行类和审查类职位（必须是不同槽位；单个混合权限自定义职位由 ROLE_PERMISSION_CONFLICT 拦截）
    const exec = list.filter((x) => isExecutorRole(x.role));
    const rev = list.filter((x) => isReviewerRole(x.role));
    const crossReview = exec.some((e) => rev.some((r) => r.slotId !== e.slotId));
    if (crossReview) {
      const name = agentMap.get(memberId)?.name || memberId;
      pushErr('SELF_REVIEW', `成员 ${name} 同时担任执行位（${exec.map((x) => x.role?.name || x.roleId).join('、')}）与审查位（${rev.map((x) => x.role?.name || x.roleId).join('、')}），会自己审查自己完成的工作`, { memberId, slots: [...new Set([...exec, ...rev].map((x) => x.slotId))] });
    }
  }

  // 队长槽
  if (captainCount > 1) pushErr('MULTIPLE_CAPTAIN', `只能有一个队长槽（当前 ${captainCount} 个）`);
  if (captainCount === 0) {
    if (strict) pushErr('NO_CAPTAIN', '编队必须指定一个队长槽（isCaptain: true）', { field: 'captain' });
    else pushWarn('NO_CAPTAIN', '还没有指定队长槽', { field: 'captain' });
  }
  if (slots.length && captainSlotId && strict) {
    const capSlot = slots.find((s) => s.slotId === captainSlotId);
    if (capSlot && !capSlot.memberId) pushWarn('CAPTAIN_EMPTY', '队长职位槽还没有成员', { slotId: captainSlotId });
  }

  return { ok: errors.length === 0, errors, warnings };
}