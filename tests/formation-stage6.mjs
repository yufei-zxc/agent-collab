#!/usr/bin/env node
/** V2 阶段 6 测试：会议交叉审查/分歧记录/收尾结论、表现统计、智能选成员、编队对比、整体验收报告。 */
import { mkdtempSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine } from '../src/formation/task-engine.mjs';
import { WorkflowManager } from '../src/formation/workflow-manager.mjs';
import { extractFindings, collectReviewFindings, computePerformance, suggestMembers, compareTeams, buildAcceptanceReport } from '../src/formation/stage6.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-s6-'));
let seq = 0;
const dir = () => { seq += 1; const d = join(TMP, `s${seq}`); mkdirSync(d, { recursive: true }); return d; };
const WORKSPACE = dir();

async function runToRest(wm, id, timeoutMs = 6000) {
  const started = Date.now();
  for (;;) {
    await wm.tick(id);
    const wf = wm.get(id);
    if (wf.status !== 'running') return wf;
    if (Date.now() - started > timeoutMs) return wf;
    await sleep(20);
  }
}

console.log('\n[1] 阶段 6 纯函数：结构化会议产出、表现统计、智能选成员、编队对比、验收报告');
{
  const f = extractFindings('- AGREE: m1 方案可行\n分歧: m2 成本过高\n同意：m3 同意先验证\n普通文字', 'm9');
  ok('extractFindings 解析 AGREE/DISAGREE 与中文行', f.agreements.length === 2 && f.disagreements.length === 1 && f.disagreements[0].point.includes('成本过高') && f.disagreements[0].by === 'm9');
  const col = collectReviewFindings([{ memberId: 'a', status: 'succeeded', output: '同意: b 好\n分歧: b 慢' }, { memberId: 'b', status: 'failed', output: '分歧: a 忽略' }]);
  ok('collectReviewFindings 只汇总成功审查节点', col.disagreements.length === 1 && col.agreements.length === 1 && col.disagreements[0].by === 'a');
  ok('P2-1 交叉审查分歧/同意对象解析为具体成员 b，理由剥离对象名', col.disagreements[0].target === 'b' && col.agreements[0].target === 'b' && col.disagreements[0].point === '慢' && col.agreements[0].point === '好', JSON.stringify(col));
  const colNoTarget = collectReviewFindings([{ memberId: 'a', status: 'succeeded', output: '分歧: 成本过高' }]);
  ok('P2-1 未写对象成员时 target 为 null，不再硬编码「其他成员」', colNoTarget.disagreements[0]?.target === null && colNoTarget.disagreements[0]?.point === '成本过高', JSON.stringify(colNoTarget));

  const tasks = [
    { targetMemberId: 'm1', status: 'succeeded', createdAt: '2026-12-17T00:00:00.000Z', finishedAt: '2026-12-17T00:00:02.000Z' },
    { targetMemberId: 'm1', status: 'succeeded', createdAt: '2026-12-17T00:00:00.000Z', finishedAt: '2026-12-17T00:00:04.000Z' },
    { targetMemberId: 'm1', status: 'failed', createdAt: '2026-12-17T00:00:00.000Z', finishedAt: '2026-12-17T00:00:01.000Z' },
    { targetMemberId: 'm2', status: 'succeeded', createdAt: '2026-12-17T00:00:00.000Z', finishedAt: '2026-12-17T00:00:01.000Z' },
    { targetMemberId: 'm2', status: 'running', createdAt: '2026-12-17T00:00:00.000Z' },
    { targetMemberId: 'writer', status: 'succeeded', createdAt: '2026-12-17T00:00:00.000Z', finishedAt: '2026-12-17T00:00:01.000Z' },
  ];
  const perf = computePerformance(tasks);
  const p1 = perf.find((p) => p.memberId === 'm1'); const p2 = perf.find((p) => p.memberId === 'm2');
  ok('computePerformance：成功率/平均耗时正确且不计运行中任务', p1.total === 3 && p1.succeeded === 2 && Math.abs(p1.successRate - 0.667) < 0.001 && p1.avgDurationMs === 2333 && p2.total === 1 && p2.successRate === 1);
  ok('computePerformance 按成功率降序', perf[0].memberId === 'm2');
  const p3 = computePerformance([
    { targetMemberId: 'm3', status: 'succeeded', createdAt: '2026-12-17T00:00:00.000Z', finishedAt: '2026-12-17T00:00:02.000Z' },
    { targetMemberId: 'm3', status: 'cancelled', createdAt: '2026-12-17T00:00:00.000Z', finishedAt: '2026-12-17T00:00:09.000Z' },
    { targetMemberId: 'm3', status: 'cancelled', createdAt: '2026-12-17T00:00:00.000Z', finishedAt: '2026-12-17T00:00:09.000Z' },
  ]).find((p) => p.memberId === 'm3');
  ok('P2-2 cancelled 单列且不计入 total/成功率/平均耗时', p3.total === 1 && p3.succeeded === 1 && p3.cancelled === 2 && p3.successRate === 1 && p3.avgDurationMs === 2000, JSON.stringify(p3));

  const candidates = [
    { memberId: 'writer', status: 'connected', allowedRoles: ['writer', 'executor'], capabilities: ['document-writing', 'file-write'], strengths: ['报告写作', '方案'], weaknesses: ['前端'], displayName: '写作员' },
    { memberId: 'coder', status: 'connected', allowedRoles: ['executor'], capabilities: ['file-write', 'local-exec'], strengths: ['代码实现'], weaknesses: ['报告写作'] },
    { memberId: 'off', status: 'offline', allowedRoles: ['executor'], capabilities: ['file-write'] },
    { memberId: 'guest', status: 'connected', allowedRoles: ['researcher'], capabilities: ['document-writing'] },
  ];
  const sel = suggestMembers({ capabilities: ['document-writing'], keywords: ['报告'], roleId: 'writer', limit: 2 }, candidates, perf);
  ok('智能选成员：只留在授权候选内，越权职位/离线被排除', sel.picks.length === 1 && sel.picks[0].memberId === 'writer' && sel.excluded.some((e) => e.memberId === 'off') && sel.excluded.some((e) => e.memberId === 'guest'));
  ok('智能选成员：给出打分原因与历史表现', sel.picks[0].score > 0 && sel.picks[0].reasons.some((r) => r.includes('document-writing')) && sel.picks[0].performance !== null);
  const sel2 = suggestMembers({ capabilities: ['file-write'], limit: 3 }, candidates, perf);
  ok('智能选成员：不传 roleId 时 connected 候选按能力排序，离线仍被排除、无能力命中排最后', sel2.picks.length === 3 && !sel2.picks.some((p) => p.memberId === 'off') && sel2.picks[2].memberId === 'guest' && sel2.picks[0].score >= 3);

  const cmp = compareTeams({ id: 'ta', name: '甲队', slots: [{ memberId: 'm1' }, { memberId: 'm2' }] }, { id: 'tb', name: '乙队', slots: [{ memberId: 'm2' }] }, perf);
  ok('compareTeams：任务量/成功率/差值正确', cmp.teams[0].totalTasks === 4 && cmp.teams[0].succeeded === 3 && cmp.teams[1].totalTasks === 1 && cmp.diff.totalTasks === 3 && cmp.winnerBySuccessRate === 'tb');

  const report = buildAcceptanceReport({ workflows: [{ workflowId: 'wf-1', mode: 'C', objective: '选型', status: 'completed', phase: 'execute' }, { workflowId: 'wf-2', mode: 'D', objective: '返工', status: 'awaiting_user', awaitingReason: 'MAX_REWORKS_REACHED' }], tasks, teams: [{ id: 'ta', name: '甲队', slots: [{ memberId: 'm1' }] }] });
  ok('buildAcceptanceReport 含真实统计与明细', report.includes('工作流总数：2') && report.includes('任务总数：6') && report.includes('wf-1') && report.includes('MAX_REWORKS_REACHED') && report.includes('甲队') && report.includes('m1') && !/NaN/.test(report));
}

console.log('\n[2] 模式 C 增强：独立观点 → 交叉审查 → 收尾结论 → 人工确认 → 自动执行');
{
  const engineDir = dir();
  const engine = new TaskEngine({
    path: join(engineDir, 'tasks.json'), pollIntervalMs: 10,
    dispatcher: async (task) => {
      await sleep(12);
      if (task.prompt.includes('会议收尾人')) return `共识：先做小验证。\n未决分歧：预算。\n结论：采用方案甲并小步验证。`;
      if (task.prompt.includes('交叉审查')) return `我复核后：\n同意: ${task.title} 可行\n分歧: 对方 成本估计偏乐观`;
      return `观点：${task.prompt.slice(0, 10)}`;
    },
  });
  const wm = new WorkflowManager({ path: join(engineDir, 'workflows.json'), engine, workspaceRoot: WORKSPACE });
  const wf = wm.create({ mode: 'C', objective: '技术选型', config: { meeting: { question: '甲还是乙？', members: [{ memberId: 'm1' }, { memberId: 'm2' }], crossReview: true, chair: 'm3', executionSteps: [{ memberId: 'm1', prompt: '按结论验证方案甲' }] } } });
  const paused = await runToRest(wm, wf.workflowId, 8000);
  const kinds = paused.nodes.map((n) => n.kind);
  ok('会议节点序列：meeting×2 → cross×2 → conclusion×1', paused.status === 'awaiting_confirm' && paused.phase === 'conclusion' && kinds.filter((k) => k === 'meeting').length === 2 && kinds.filter((k) => k === 'cross').length === 2 && kinds.filter((k) => k === 'conclusion').length === 1, JSON.stringify({ st: paused.status, ph: paused.phase, kinds }));
  ok('分歧记录落盘（2 条审查各 1 条分歧/同意）', paused.meetingDisagreements?.length === 2 && paused.meetingAgreements?.length === 2 && paused.meetingDisagreements[0].point.includes('成本估计偏乐观'));
  ok('收尾结论来自收尾人节点', typeof paused.meetingConclusion === 'string' && paused.meetingConclusion.includes('采用方案甲'), JSON.stringify({ c: paused.meetingConclusion, nodes: paused.nodes.map((n) => ({ k: n.kind, s: n.status, m: n.memberId })) }).slice(0, 400));
  ok('meetingSummary 保留独立观点摘要', paused.meetingSummary?.length === 2 && paused.meetingSummary.every((m) => m.status === 'succeeded'));
  const confirmed = wm.confirm(wf.workflowId, { approved: true, by: 'user' });
  ok('人工确认后按 meeting.executionSteps 自动生成执行任务', confirmed.status === 'running' && confirmed.phase === 'execute' && confirmed.nodes.some((n) => n.kind === 'work' && n.memberId === 'm1'));
  const done = await runToRest(wm, wf.workflowId);
  ok('执行完成 → completed', done.status === 'completed');

  // 无交叉审查、无收尾人：退化为原始会议 + 自动汇总结论
  const wfPlain = wm.create({ mode: 'C', objective: '简单会', config: { meeting: { members: [{ memberId: 'm1' }] } } });
  const plain = await runToRest(wm, wfPlain.workflowId);
  ok('未开交叉审查/未指定收尾人：保持 awaiting_confirm 并合成结论', plain.status === 'awaiting_confirm' && plain.nodes.every((n) => n.kind === 'meeting') && typeof plain.meetingConclusion === 'string' && plain.meetingConclusion.includes('汇总'));
  engine.close();
}

console.log('\n[3] 面板 HTTP：阶段 6 新接口');
{
  const sessionsRoot = join(TMP, 'sessions'); mkdirSync(sessionsRoot, { recursive: true });
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'exec', latencyMs: 10, capabilities: { 'file-write': 0.9 } }), new MockDriver({ id: 'rev', latencyMs: 10, capabilities: { analysis: 0.9, 'code-review': 0.9 } })],
    sessionsRoot, notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  const panel = createPanelServer({ controller, sessionsRoot, configDir: join(TMP, 'config'), workspaceRoot: WORKSPACE, driverSpecs: [{ id: 'exec', kind: 'mock', enabled: true }, { id: 'rev', kind: 'mock', enabled: true }] });
  const { url } = await panel.listen(0);
  const call = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch { /* */ }
    return { status: res.status, data };
  };
  const wfC = await call('POST', '/api/formation/workflows', { mode: 'C', objective: 'HTTP会议', config: { meeting: { members: [{ memberId: 'exec' }, { memberId: 'rev' }], crossReview: true, chair: 'exec' } } });
  let cur = null;
  for (let i = 0; i < 80; i += 1) {
    await sleep(50);
    const got = await call('GET', `/api/formation/workflows/get?id=${wfC.data?.workflow?.workflowId}`);
    cur = got.data?.workflow;
    if (cur && cur.status !== 'running') break;
  }
  ok('HTTP 模式 C 增强走完 meeting→cross→conclusion 到 awaiting_confirm', cur?.status === 'awaiting_confirm' && cur.nodes.some((n) => n.kind === 'cross') && cur.nodes.some((n) => n.kind === 'conclusion'), JSON.stringify({ st: cur?.status, kinds: cur?.nodes?.map((n) => n.kind) }));

  const perf = await call('GET', '/api/formation/performance');
  ok('GET performance 返回数组且含已跑任务的成员', perf.status === 200 && Array.isArray(perf.data?.performance) && perf.data.performance.some((p) => p.memberId === 'exec' && p.total >= 1), JSON.stringify(perf.data).slice(0, 200));
  const sel = await call('POST', '/api/formation/select-members', { capabilities: ['code-review'], keywords: ['审查'], limit: 2 });
  ok('POST select-members 返回排序候选', sel.status === 200 && Array.isArray(sel.data?.picks) && sel.data.picks[0]?.memberId === 'rev', JSON.stringify(sel.data).slice(0, 200));
  const selLimited = await call('POST', '/api/formation/select-members', { capabilities: ['code-review'], candidates: ['exec'], limit: 2 });
  ok('POST select-members 传 candidates 限定授权范围', selLimited.status === 200 && selLimited.data.picks.every((p) => p.memberId === 'exec'));
  const cmp = await call('POST', '/api/formation/teams/compare', { teamA: { id: 'ta', name: '甲', slots: [{ memberId: 'exec' }] }, teamB: { id: 'tb', name: '乙', slots: [{ memberId: 'rev' }] } });
  ok('POST teams/compare 返回对比结构', cmp.status === 200 && cmp.data?.teams?.length === 2 && cmp.data.diff && cmp.data.teams[0].totalTasks >= 1);
  const badCmp = await call('POST', '/api/formation/teams/compare', {});
  ok('teams/compare 缺参 → 400', badCmp.status === 400);
  const rep = await call('GET', '/api/formation/acceptance-report');
  ok('GET acceptance-report 返回 Markdown 且落盘', rep.status === 200 && typeof rep.data?.report === 'string' && rep.data.report.includes('整体验收报告') && rep.data.report.includes('HTTP会议') && existsSync(rep.data.reportPath));
  await panel.close();
}

for (let i = 0; i < 20; i += 1) {
  try { rmSync(TMP, { recursive: true, force: true }); break; } catch (e) { if (i === 19) console.warn('临时目录清理失败（不影响测试结论）：' + e.message); else await sleep(150); }
}
console.log('\n' + '='.repeat(50));
if (fail) { console.log(`失败 ${fail} 项：\n  - ${failures.join('\n   - ')}`); process.exit(1); }
console.log(`全部通过：${pass} 项`);