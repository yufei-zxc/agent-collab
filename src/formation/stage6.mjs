/**
 * V2 阶段 6：会议产出结构化、智能选成员（仅授权候选内）、历史表现统计、编队对比、整体验收报告。
 * 纯函数为主，不直接碰磁盘（报告落盘由调用方负责），便于单测。
 */
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

/** 从一段文本里抽取结构化的同意/分歧条目（约定行首 AGREE:/DISAGREE:，也兼容中文 同意:/分歧:）。 */
export function extractFindings(text, by = null, target = null, knownMembers = null) {
  const known = knownMembers instanceof Set ? knownMembers : new Set(Array.isArray(knownMembers) ? knownMembers : []);
  const out = { agreements: [], disagreements: [] };
  const mk = (rawPoint) => {
    let point = String(rawPoint ?? '').trim();
    let tgt = target && target !== '其他成员' ? target : null;
    // P2-1：约定行格式「分歧: <对象成员> <理由>」，能从已知成员中识别出对象时解析出来
    if (!tgt && known.size) {
      const m = point.match(/^([^\s，,。:：]+)[\s，,]+(.+)$/);
      if (m && known.has(m[1])) { tgt = m[1]; point = m[2].trim(); }
    }
    return { target: tgt, point: point.slice(0, 500) };
  };
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*•\d.、\s]+/, '');
    let m = line.match(/^(AGREE|同意)\s*[:：]\s*(.+)$/i);
    if (m) { const p = mk(m[2]); out.agreements.push({ by, target: p.target, point: p.point }); continue; }
    m = line.match(/^(DISAGREE|分歧|反对|不同意)\s*[:：]\s*(.+)$/i);
    if (m) { const p = mk(m[2]); out.disagreements.push({ by, target: p.target, point: p.point }); }
  }
  return out;
}

/** 把若干审查节点输出汇总成分歧记录（带提出者与审查对象）。 */
export function collectReviewFindings(reviews = []) {
  const agreements = [];
  const disagreements = [];
  const memberIds = new Set((reviews ?? []).filter(Boolean).map((r) => String(r.memberId ?? '').trim()).filter(Boolean));
  for (const r of reviews) {
    if (!r || r.status !== 'succeeded') continue;
    const f = extractFindings(r.output ?? '', r.memberId ?? null, r.targetMemberId ?? null, memberIds);
    agreements.push(...f.agreements);
    disagreements.push(...f.disagreements);
  }
  return { agreements, disagreements };
}

/** 按成员统计历史任务表现：只统计终态任务；cancelled 单列，不计入 total/成功率（P2-2）。 */
export function computePerformance(tasks = []) {
  const map = new Map();
  for (const t of tasks) {
    const memberId = String(t?.targetMemberId ?? t?.memberId ?? '').trim();
    if (!memberId) continue;
    const row = map.get(memberId) ?? { memberId, total: 0, succeeded: 0, failed: 0, cancelled: 0, other: 0, totalDurationMs: 0, timed: 0 };
    const status = String(t.status ?? '');
    let counted = false;
    if (status === 'succeeded') { row.succeeded += 1; counted = true; }
    else if (status === 'failed' || status === 'timeout') { row.failed += 1; counted = true; }
    else if (status === 'cancelled') row.cancelled += 1;
    else if (['queued', 'waiting_approval', 'running'].includes(status)) continue; // 未终态不计入
    else { row.other += 1; counted = true; }
    if (counted) {
      row.total += 1;
      const a = Date.parse(t.createdAt ?? '');
      const b = Date.parse(t.finishedAt ?? '');
      if (Number.isFinite(a) && Number.isFinite(b) && b >= a) { row.totalDurationMs += (b - a); row.timed += 1; }
    }
    map.set(memberId, row);
  }
  return [...map.values()].map((r) => ({
    memberId: r.memberId,
    total: r.total,
    succeeded: r.succeeded,
    failed: r.failed,
    cancelled: r.cancelled,
    successRate: r.total ? Number((r.succeeded / r.total).toFixed(3)) : 0,
    avgDurationMs: r.timed ? Math.round(r.totalDurationMs / r.timed) : null,
  })).sort((x, y) => y.successRate - x.successRate || y.total - x.total);
}

/**
 * 智能选成员：只能在传入的授权候选（candidates）内选，不凭空造成员。
 * requirement: { capabilities?: string[], keywords?: string[], roleId?: string, limit?: number }
 * candidates: [{ memberId, displayName?, status, strengths?: string[], weaknesses?: string[], allowedRoles?: string[], capabilities?: string[] }]
 * 返回按得分排序的候选，附每项得分原因；离线/禁用成员被排除并注明。
 */
export function suggestMembers(requirement = {}, candidates = [], performance = []) {
  const perfMap = new Map((performance ?? []).map((p) => [p.memberId, p]));
  const caps = (Array.isArray(requirement.capabilities) ? requirement.capabilities : []).map((c) => String(c).toLowerCase());
  const keywords = (Array.isArray(requirement.keywords) ? requirement.keywords : []).map((k) => String(k).toLowerCase()).filter(Boolean);
  const roleId = requirement.roleId ? String(requirement.roleId) : null;
  const limit = Math.max(1, Math.min(Number(requirement.limit) || 3, 20));
  const ranked = [];
  const excluded = [];
  for (const c of candidates) {
    const memberId = String(c?.memberId ?? c?.id ?? '').trim();
    if (!memberId) continue;
    const status = String(c.status ?? '');
    // WorkBuddy P0-2：状态缺失按不可用排除，不能再默认放行
    if (!status || (status !== 'connected' && status !== 'available')) { excluded.push({ memberId, reason: status ? `状态 ${status}` : '缺少状态（按不可用处理）' }); continue; }
    const reasons = [];
    let score = 0;
    if (roleId) {
      // 未配置授权职位（allowedRoles 缺失/为空）视为未授权，必须排除
      if (!Array.isArray(c.allowedRoles) || !c.allowedRoles.length) { excluded.push({ memberId, reason: '未配置授权职位（allowedRoles 缺失）' }); continue; }
      if (!c.allowedRoles.includes(roleId)) { excluded.push({ memberId, reason: `职位 ${roleId} 不在授权范围` }); continue; }
      reasons.push(`授权职位含 ${roleId}`);
    }
    // capabilities 兼容数组与 {cap:权重} 对象两种形态
    const memberCaps = (Array.isArray(c.capabilities) ? c.capabilities : Object.keys(c.capabilities ?? {})).map((x) => String(x).toLowerCase());
    for (const cap of caps) if (memberCaps.includes(cap)) { score += 3; reasons.push(`具备能力 ${cap}`); }
    const hay = [...(c.strengths ?? []), c.displayName ?? '', c.interfaceNote ?? ''].join(' ').toLowerCase();
    for (const kw of keywords) if (hay.includes(kw)) { score += 2; reasons.push(`优势关键词命中「${kw}」`); }
    for (const w of c.weaknesses ?? []) {
      const ws = String(w).toLowerCase();
      for (const kw of keywords) if (ws.includes(kw)) { score -= 1; reasons.push(`短板涉及「${kw}」`); }
    }
    const perf = perfMap.get(memberId);
    if (perf && perf.total > 0) { score += perf.successRate * 2; reasons.push(`历史成功率 ${Math.round(perf.successRate * 100)}%（${perf.succeeded}/${perf.total}）`); }
    ranked.push({ memberId, displayName: c.displayName ?? memberId, status: status || 'unknown', score: Number(score.toFixed(3)), reasons, performance: perf ?? null });
  }
  ranked.sort((a, b) => b.score - a.score || b.memberId.localeCompare(a.memberId));
  return { picks: ranked.slice(0, limit), excluded, considered: candidates.length };
}

/** 编队对比：按成员表现聚合每个编队的平均成功率、任务量、成员覆盖，给出逐项差值。 */
export function compareTeams(teamA = {}, teamB = {}, performance = []) {
  const perfMap = new Map((performance ?? []).map((p) => [p.memberId, p]));
  const memberIds = (team) => {
    const slots = Array.isArray(team?.slots) ? team.slots : [];
    return [...new Set(slots.map((s) => s.memberId).filter(Boolean).map(String))];
  };
  const summarize = (team) => {
    const ids = memberIds(team);
    const rows = ids.map((id) => perfMap.get(id) ?? { memberId: id, total: 0, succeeded: 0, failed: 0, successRate: 0, avgDurationMs: null });
    const total = rows.reduce((s, r) => s + (r.total || 0), 0);
    const succeeded = rows.reduce((s, r) => s + (r.succeeded || 0), 0);
    const avgRateRows = rows.filter((r) => r.total > 0);
    return {
      teamId: team?.id ?? null, name: team?.name ?? '', memberCount: ids.length, members: ids,
      totalTasks: total, succeeded,
      successRate: total ? Number((succeeded / total).toFixed(3)) : 0,
      avgMemberRate: avgRateRows.length ? Number((avgRateRows.reduce((s, r) => s + r.successRate, 0) / avgRateRows.length).toFixed(3)) : 0,
      rows,
    };
  };
  const a = summarize(teamA);
  const b = summarize(teamB);
  const diff = (k) => Number(((a[k] ?? 0) - (b[k] ?? 0)).toFixed(3));
  return {
    teams: [a, b],
    diff: { totalTasks: a.totalTasks - b.totalTasks, succeeded: a.succeeded - b.succeeded, successRate: diff('successRate'), avgMemberRate: diff('avgMemberRate'), memberCount: a.memberCount - b.memberCount },
    winnerBySuccessRate: a.successRate === b.successRate ? 'tie' : (a.successRate > b.successRate ? a.teamId : b.teamId),
  };
}

/** 整体验收报告（Markdown）：汇总工作流/任务/成员表现/编队对比，数字全部来自传入的真实数据。 */
export function buildAcceptanceReport({ workflows = [], tasks = [], teams = [], generatedAt = new Date().toISOString() } = {}) {
  const perf = computePerformance(tasks);
  const byStatus = {};
  for (const w of workflows) byStatus[w.status] = (byStatus[w.status] ?? 0) + 1;
  const taskByStatus = {};
  for (const t of tasks) taskByStatus[t.status] = (taskByStatus[t.status] ?? 0) + 1;
  const lines = [
    '# Agent 工作台 V2 整体验收报告（自动生成）',
    '',
    `生成时间：${generatedAt}`,
    '',
    '## 1. 汇总',
    '',
    `- 工作流总数：${workflows.length}（${Object.entries(byStatus).map(([k, v]) => `${k}=${v}`).join('，') || '无'}）`,
    `- 任务总数：${tasks.length}（${Object.entries(taskByStatus).map(([k, v]) => `${k}=${v}`).join('，') || '无'}）`,
    `- 涉及成员：${perf.length} 位；编队：${teams.length} 个`,
    '',
    '## 2. 工作流',
    '',
    '| 工作流 | 模式 | 目标 | 状态 | 阶段 | 返工 | 机器验收 | 原因 |',
    '|---|---|---|---|---|---|---|---|',
    ...workflows.slice(0, 100).map((w) => `| ${w.workflowId} | ${w.mode} | ${String(w.objective ?? '').replace(/\|/g, '/').slice(0, 40)} | ${w.status} | ${w.phase ?? ''} | ${w.reworkCount ?? 0} | ${w.checks ? (w.checks.ok ? '通过' : '未通过') : (w.checksConfigured ? '未执行' : '未配置')} | ${w.failureReason || w.awaitingReason || w.stopReason || ''} |`),
    '',
    '## 3. 成员历史表现',
    '',
    '| 成员 | 总数 | 成功 | 失败 | 成功率 | 平均耗时(ms) |',
    '|---|---|---|---|---|---|',
    ...perf.map((p) => `| ${p.memberId} | ${p.total} | ${p.succeeded} | ${p.failed} | ${Math.round(p.successRate * 100)}% | ${p.avgDurationMs ?? '-'} |`),
    '',
    '## 4. 编队对比',
    '',
    '| 编队 | 成员数 | 任务数 | 成功 | 成功率 |',
    '|---|---|---|---|---|',
    ...teams.map((t) => {
      const ids = (t.slots ?? []).map((s) => s.memberId).filter(Boolean);
      const rows = ids.map((id) => perf.find((p) => p.memberId === id)).filter(Boolean);
      const total = rows.reduce((s, r) => s + r.total, 0);
      const ok = rows.reduce((s, r) => s + r.succeeded, 0);
      return `| ${t.name ?? t.id ?? ''} | ${new Set(ids).size} | ${total} | ${ok} | ${total ? Math.round((ok / total) * 100) : 0}% |`;
    }),
    '',
    `> 统计窗口：工作流 ${workflows.length} 条、任务 ${tasks.length} 条（单次查询上限 200，超出部分未计入本次报告）；数字全部由真实工作流/任务记录计算，未做人工填写。`,
  ];
  return lines.join('\n');
}

export { clone };