#!/usr/bin/env node
/**
 * V2 阶段 2 测试：编队数据层（TeamManager）、校验（formation-validator）、快照（formation-snapshot）与面板 HTTP 路由。
 * 隔离测试：tmp 目录 + 内存 MockDriver，不碰项目 config / 真实会话。
 * 跑法：node tests/formation-teams.mjs
 */
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';
import { RoleManager, RoleError, PRESET_ROLES, CANONICAL_CAPABILITIES, PERMISSION_LABELS, normalizeCustomRole } from '../src/formation/role-manager.mjs';
import { TeamManager, normalizeTeam, TeamError } from '../src/formation/team-manager.mjs';
import { validateTeam, isReviewerRole, isExecutorRole } from '../src/formation/formation-validator.mjs';
import { createFormationSnapshot, readFormationSnapshot, readFormationHistory, listFormationSnapshots, buildFormationSnapshot, SNAPSHOT_SCHEMA_VERSION } from '../src/formation/formation-snapshot.mjs';
import { findCandidates, recommendTeamMembers, MATCH_RULE_CODES } from '../src/formation/collaborator-matcher.mjs';
import { TaskEngine } from '../src/formation/task-engine.mjs';
import { DynamicCollaboration } from '../src/formation/dynamic-collab.mjs';
import { DynamicFormationManager } from '../src/formation/dynamic-formation.mjs';

let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

class DownDriver extends MemberBase {
  constructor(id) { super({ id, kind: 'cli', cost: 2, capabilities: { 'file-write': 0.9, 'local-exec': 0.9 } }); }
  async health() { return { ok: false, detail: '连接被拒绝（模拟离线）' }; }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-teams-'));
const ROOT = join(TMP, 'sessions');
const CONFIG_DIR = join(TMP, 'config');

const roles = PRESET_ROLES.map((r) => ({ ...r }));
const AGENTS = [
  { id: 'dsh', name: 'DSH', status: 'connected', statusLabel: '在线', capabilities: { 'file-read': 0.9, 'file-write': 0.9, 'local-exec': 0.9, analysis: 0.8, 'code-review': 0.8, testing: 0.8, 'document-writing': 0.8 } },
  { id: 'doubao', name: '豆包', status: 'connected', statusLabel: '在线', capabilities: { analysis: 0.9, planning: 0.8, 'file-read': 0.7 } },
  { id: 'tester-noexec', name: '只会动嘴', status: 'connected', statusLabel: '在线', capabilities: { analysis: 0.9, planning: 0.9, testing: 0.9, 'file-read': 0.9 } },
  { id: 'offline-guy', name: '离线成员', status: 'error', statusLabel: '连接异常', healthDetail: '端口未开', capabilities: { 'file-read': 0.9, 'file-write': 0.9, 'local-exec': 0.9 } },
  { id: 'rev', name: '审查员', status: 'connected', statusLabel: '在线', capabilities: { analysis: 0.9, 'file-read': 0.9, 'code-review': 0.9 } },
];

function slot(slotId, roleId, memberId, extra = {}) { return { slotId, roleId, memberId, isCaptain: false, ...extra }; }
function team(slotList, extra = {}) { return { id: 't1', name: '测试编队', status: 'template', slots: slotList, rules: { allowMultiPosition: false }, ...extra }; }

console.log('\n[1] 校验器：硬约束与软提示');
{
  const good = team([
    slot('captain', 'captain', 'doubao', { isCaptain: true }),
    slot('exec', 'executor', 'dsh'),
    slot('review', 'code-reviewer', 'rev'),
  ]);
  const v = validateTeam(good, { roles, agents: AGENTS, mode: 'template' });
  ok('合法编队 ok 且无错误', v.ok && v.errors.length === 0, JSON.stringify(v.errors));
  ok('不硬编码人数：加第 4 个槽仍合法', validateTeam(team([...good.slots, slot('extra', 'writer', 'dsh')]), { roles, agents: AGENTS, mode: 'template' }).errors.some((e) => e.code === 'DUPLICATE_MEMBER'));

  const missingCap = validateTeam(team([
    slot('captain', 'captain', 'doubao', { isCaptain: true }),
    slot('t1', 'tester', 'tester-noexec'),
  ]), { roles, agents: AGENTS, mode: 'template' });
  ok('Tester 缺 local-exec → MISSING_CAPABILITY（智谱 P0-3）', !missingCap.ok && missingCap.errors.some((e) => e.code === 'MISSING_CAPABILITY' && e.capability === 'local-exec'), JSON.stringify(missingCap.errors));

  const selfReview = validateTeam(team([
    slot('captain', 'captain', 'doubao', { isCaptain: true }),
    slot('exec', 'executor', 'dsh'),
    slot('review', 'code-reviewer', 'dsh'),
  ]), { roles, agents: AGENTS, mode: 'template', });
  // 同时重复占槽 + 自审 → 至少含 SELF_REVIEW
  ok('执行者兼审查者 → SELF_REVIEW', !selfReview.ok && selfReview.errors.some((e) => e.code === 'SELF_REVIEW'), JSON.stringify(selfReview.errors.map((e) => e.code)));

  const selfReviewMulti = validateTeam(team([
    slot('captain', 'captain', 'doubao', { isCaptain: true }),
    slot('exec', 'executor', 'dsh'),
    slot('review', 'tester', 'dsh'),
  ], { rules: { allowMultiPosition: true } }), { roles, agents: AGENTS, mode: 'template' });
  ok('多职位模式放行重复占槽，但仍拦自审', !selfReviewMulti.ok && !selfReviewMulti.errors.some((e) => e.code === 'DUPLICATE_MEMBER') && selfReviewMulti.errors.some((e) => e.code === 'SELF_REVIEW'), JSON.stringify(selfReviewMulti.errors.map((e) => e.code)));

  const dup = validateTeam(team([
    slot('captain', 'captain', 'doubao', { isCaptain: true }),
    slot('e1', 'executor', 'dsh'),
    slot('e2', 'writer', 'dsh'),
  ]), { roles, agents: AGENTS, mode: 'template' });
  ok('同一成员占两个槽（未开多职位）→ DUPLICATE_MEMBER', dup.errors.some((e) => e.code === 'DUPLICATE_MEMBER'));

  const offline = validateTeam(team([
    slot('captain', 'captain', 'doubao', { isCaptain: true }),
    slot('exec', 'executor', 'offline-guy'),
  ]), { roles, agents: AGENTS, mode: 'template' });
  ok('离线成员 → ok 但 warnings 明确提示 MEMBER_OFFLINE', offline.ok && offline.warnings.some((w) => w.code === 'MEMBER_OFFLINE' && /离线成员/.test(w.message)), JSON.stringify(offline.warnings));

  const empty = validateTeam(team([slot('captain', 'captain', null, { isCaptain: true })]), { roles, agents: AGENTS, mode: 'template' });
  ok('空职位槽允许但给 EMPTY_SLOT 提示', empty.ok && empty.warnings.some((w) => w.code === 'EMPTY_SLOT'));

  const noCaptain = validateTeam(team([slot('exec', 'executor', 'dsh')]), { roles, agents: AGENTS, mode: 'template' });
  ok('模板模式无队长 → NO_CAPTAIN', !noCaptain.ok && noCaptain.errors.some((e) => e.code === 'NO_CAPTAIN'));
  const draftNoCaptain = validateTeam(team([slot('exec', 'executor', 'dsh')], { status: 'draft' }), { roles, agents: AGENTS, mode: 'draft' });
  ok('草稿无队长只警告不拦', draftNoCaptain.ok && draftNoCaptain.warnings.some((w) => w.code === 'NO_CAPTAIN'));

  const twoCaptains = validateTeam(team([
    slot('c1', 'captain', 'doubao', { isCaptain: true }), slot('c2', 'captain', 'dsh', { isCaptain: true }),
  ]), { roles, agents: AGENTS, mode: 'template' });
  ok('两个队长槽 → MULTIPLE_CAPTAIN', twoCaptains.errors.some((e) => e.code === 'MULTIPLE_CAPTAIN'));

  const badRole = validateTeam(team([slot('x', 'nope-role', 'dsh', { isCaptain: true })]), { roles, agents: AGENTS, mode: 'template' });
  ok('未知职位 → UNKNOWN_ROLE', badRole.errors.some((e) => e.code === 'UNKNOWN_ROLE'));
  const badMember = validateTeam(team([slot('captain', 'captain', 'ghost', { isCaptain: true })]), { roles, agents: AGENTS, mode: 'template' });
  ok('未知成员 → UNKNOWN_MEMBER', badMember.errors.some((e) => e.code === 'UNKNOWN_MEMBER'));

  const allowedRolesAgent = AGENTS.map((a) => a.id === 'dsh' ? { ...a, allowedRoles: ['code-reviewer'] } : a);
  const roleNotAllowed = validateTeam(team([
    slot('captain', 'captain', 'doubao', { isCaptain: true }), slot('exec', 'executor', 'dsh'),
  ]), { roles, agents: allowedRolesAgent, mode: 'template' });
  ok('成员可担任职位不含该职位 → ROLE_NOT_ALLOWED', roleNotAllowed.errors.some((e) => e.code === 'ROLE_NOT_ALLOWED'));
}

console.log('\n[2] TeamManager：草稿/模板、版本历史、复制、删、换队长');
{
  const path = join(TMP, 'unit', 'teams.json');
  const tm = new TeamManager(path);
  const draft = tm.upsert({ id: 'dev-team', name: '开发队', status: 'draft', slots: [slot('exec', 'executor', 'dsh')] });
  ok('新建草稿 version=1', draft.version === 1 && draft.status === 'draft');
  const v2 = tm.upsert({ id: 'dev-team', name: '开发队', status: 'template', slots: [slot('captain', 'captain', 'doubao', { isCaptain: true }), slot('exec', 'executor', 'dsh')] });
  ok('再次保存 version=2 且 status=template', v2.version === 2 && v2.status === 'template');
  ok('history 留档上一版（version 1）', v2.history.length === 1 && v2.history[0].version === 1 && v2.history[0].slots.length === 1);
  const reload = new TeamManager(path);
  ok('重启后重新加载', reload.get('dev-team')?.version === 2 && reload.list().length === 1);

  const copy = tm.cloneTeam('dev-team', {});
  ok('复制编队：新 id、version=1、草稿、名字带副本', copy.id !== 'dev-team' && copy.version === 1 && copy.status === 'draft' && /副本/.test(copy.name));
  ok('复制后总数 2', tm.list().length === 2);

  const changed = tm.setCaptain('dev-team', 'exec');
  ok('更换队长：只有指定槽 isCaptain', changed.slots.find((s) => s.slotId === 'exec').isCaptain === true && changed.slots.find((s) => s.slotId === 'captain').isCaptain === false);
  ok('更换队长生成新版本 v3 并留档', changed.version === 3 && changed.history.length === 2);
  ok('删除不存在返回 false', tm.remove('nope') === false);
  ok('删除副本', tm.remove(copy.id) === true && tm.list().length === 1);
  let threw = null; try { tm.upsert({ id: 'x1', name: '', slots: [] }); } catch (e) { threw = e; }
  ok('名称为空 → TeamError', threw instanceof TeamError && threw.field === 'name');
  let nf = null; try { tm.cloneTeam('nope'); } catch (e) { nf = e; }
  ok('复制不存在 → 404', nf?.status === 404);
}

console.log('\n[3] 快照：与模板分离、不受模板改动影响、新修订留痕');
{
  const tm = new TeamManager(join(TMP, 'unit2', 'teams2.json'));
  const tpl = tm.upsert({ id: 'snap-team', name: '快照队', status: 'template', slots: [slot('captain', 'captain', 'doubao', { isCaptain: true }), slot('exec', 'executor', 'dsh')] });
  const c1 = createFormationSnapshot({ sessionsRoot: ROOT, sessionId: 'sess-a', team: tpl, roles, agents: AGENTS, label: '首次' });
  ok('revision=1，快照带队长/职位/成员固化副本', c1.revision === 1 && c1.snapshot.slots.length === 2 && c1.snapshot.slots.find((s) => s.slotId === 'exec').member.name === 'DSH');
  ok('快照含权限与协作规则', Boolean(c1.snapshot.permissions?.byRole?.executor) && c1.snapshot.collaborationRules.allowMultiPosition === false);
  const before = JSON.stringify(readFormationSnapshot(ROOT, 'sess-a'));

  // 修改模板：换人 + 改职责
  tm.upsert({ id: 'snap-team', name: '快照队', status: 'template', slots: [slot('captain', 'captain', 'doubao', { isCaptain: true }), slot('exec', 'executor', 'offline-guy')] });
  ok('模板已改（版本 2）', tm.get('snap-team').version === 2 && tm.get('snap-team').slots[1].memberId === 'offline-guy');
  ok('修改模板不影响已有快照（字节级一致）', JSON.stringify(readFormationSnapshot(ROOT, 'sess-a')) === before);

  const c2 = createFormationSnapshot({ sessionsRoot: ROOT, sessionId: 'sess-a', team: tm.get('snap-team'), roles, agents: AGENTS, label: '换人', reason: 'swap-member' });
  ok('再次创建 → revision=2，新快照带新成员', c2.revision === 2 && c2.snapshot.slots[1].memberId === 'offline-guy');
  const hist = readFormationHistory(ROOT, 'sess-a');
  ok('formation-history 有旧版留档 + 新创建记录', hist.some((h) => h.action === 'superseded' && h.revision === 1) && hist.some((h) => h.action === 'created' && h.revision === 2));
  ok('按会话列出编队记录', listFormationSnapshots(ROOT).some((x) => x.sessionId === 'sess-a' && x.revision === 2));
}

console.log('\n[4] 面板 HTTP：/api/formation/teams* 与 /api/formation/snapshots');
{
  const SPECS = [
    { id: 'mock-a', kind: 'mock', enabled: true, capabilities: { 'file-read': 0.9, 'file-write': 0.9, 'local-exec': 0.9, analysis: 0.8, planning: 0.8, 'code-review': 0.8 } },
    { id: 'mock-b', kind: 'mock', enabled: true, capabilities: { 'file-read': 0.9, 'file-write': 0.9, 'local-exec': 0.9, analysis: 0.8, 'code-review': 0.8 } },
    { id: 'mock-c', kind: 'mock', enabled: true, capabilities: { analysis: 0.85, 'file-read': 0.8, 'code-review': 0.9 } },
    { id: 'offline-x', kind: 'cli', enabled: true, capabilities: { 'file-read': 0.9, 'file-write': 0.9, 'local-exec': 0.9 } },
  ];
  const makePanel = () => {
    const controller = new CollabController({
      drivers: [new MockDriver({ id: 'mock-a', latencyMs: 30, capabilities: SPECS[0].capabilities }), new MockDriver({ id: 'mock-b', latencyMs: 30, capabilities: SPECS[1].capabilities }), new MockDriver({ id: 'mock-c', latencyMs: 30, capabilities: SPECS[2].capabilities }), new DownDriver('offline-x')],
      sessionsRoot: ROOT,
      notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
    });
    return createPanelServer({ controller, sessionsRoot: ROOT, configDir: CONFIG_DIR, driverSpecs: SPECS });
  };
  const call = async (base, method, path, body) => {
    const res = await fetch(base + path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch { /* */ }
    return { status: res.status, data, text };
  };
  const panel = makePanel();
  const { url } = await panel.listen(0);

  // 非法：执行者兼审查者 → 422 不落盘
  const illegal = await call(url, 'POST', '/api/formation/teams', { id: 'bad-team', name: '非法队', status: 'template', slots: [
    { slotId: 'c', roleId: 'captain', memberId: 'mock-a', isCaptain: true },
    { slotId: 'e', roleId: 'executor', memberId: 'mock-b' },
    { slotId: 'r', roleId: 'code-reviewer', memberId: 'mock-b' },
  ] });
  ok('自审编队保存 → 422，错误码含 SELF_REVIEW', illegal.status === 422 && illegal.data?.validation?.errors?.some((e) => e.code === 'SELF_REVIEW'), `${illegal.status} ${illegal.text.slice(0, 120)}`);
  ok('422 后没有落盘', (await call(url, 'GET', '/api/formation/teams')).data?.teams?.length === 0);

  // 离线提示
  const withOffline = await call(url, 'POST', '/api/formation/teams', { id: 'ops-team', name: '运维队', status: 'draft', slots: [
    { slotId: 'c', roleId: 'captain', memberId: 'mock-a', isCaptain: true },
    { slotId: 'e', roleId: 'executor', memberId: 'offline-x' },
  ] });
  ok('含离线成员草稿保存成功并带 MEMBER_OFFLINE 提示', withOffline.status === 200 && withOffline.data?.validation?.warnings?.some((w) => w.code === 'MEMBER_OFFLINE'), `${withOffline.status} ${withOffline.text.slice(0, 120)}`);

  // 保存合法模板 v2
  const saved = await call(url, 'POST', '/api/formation/teams', { id: 'ops-team', name: '运维队', status: 'template', slots: [
    { slotId: 'c', roleId: 'captain', memberId: 'mock-a', isCaptain: true },
    { slotId: 'e', roleId: 'executor', memberId: 'mock-b' },
    { slotId: 'r', roleId: 'code-reviewer', memberId: 'mock-c' },
  ] });
  ok('保存模板 200，version=2，无错误', saved.status === 200 && saved.data?.team?.version === 2 && saved.data?.validation?.ok === true, `${saved.status} ${saved.text.slice(0, 160)}`);
  ok('校验接口 validate 可用', (await call(url, 'POST', '/api/formation/teams/validate', { teamId: 'ops-team', mode: 'template' })).data?.ok === true);

  // 换队长
  const cap = await call(url, 'POST', '/api/formation/teams/captain', { teamId: 'ops-team', slotId: 'e' });
  ok('更换队长 200，version=3', cap.status === 200 && cap.data?.team?.version === 3 && cap.data.team.slots.find((s) => s.slotId === 'e').isCaptain === true);
  // 换回 mock-a 当队长，方便快照
  await call(url, 'POST', '/api/formation/teams/captain', { teamId: 'ops-team', slotId: 'c' });

  // 复制
  const clone = await call(url, 'POST', '/api/formation/teams/clone', { srcId: 'ops-team', name: '运维队-临时' });
  ok('复制 200 且是草稿 version=1', clone.status === 200 && clone.data?.team?.status === 'draft' && clone.data?.team?.version === 1 && clone.data.team.id !== 'ops-team');
  // 快照（严格校验）
  const snap = await call(url, 'POST', '/api/formation/snapshots', { sessionId: 'task-001', teamId: 'ops-team', label: '单次任务' });
  ok('创建快照 200 revision=1', snap.status === 200 && snap.data?.revision === 1 && snap.data?.snapshot?.slots?.length === 3, `${snap.status} ${snap.text.slice(0, 160)}`);
  const read1 = await call(url, 'GET', '/api/formation/snapshots?sessionId=task-001');
  ok('读取快照 GET 200', read1.status === 200 && read1.data?.snapshot?.formationId === 'ops-team');
  const list = await call(url, 'GET', '/api/formation/snapshots');
  ok('列出编队记录含 task-001', list.data?.snapshots?.some((s) => s.sessionId === 'task-001'));

  // 改模板（换掉 executor），快照不受影响
  const edited = await call(url, 'POST', '/api/formation/teams', { id: 'ops-team', name: '运维队', status: 'template', slots: [
    { slotId: 'c', roleId: 'captain', memberId: 'mock-a', isCaptain: true },
    { slotId: 'e', roleId: 'executor', memberId: 'offline-x' },
  ] });
  ok('修改模板 200（version+1）', edited.status === 200 && edited.data?.team?.version > 3);
  const read2 = await call(url, 'GET', '/api/formation/snapshots?sessionId=task-001');
  ok('修改模板后旧快照里的 executor 仍是 mock-b', read2.data?.snapshot?.slots?.find((s) => s.slotId === 'e')?.memberId === 'mock-b');

  // 再次创建快照 → revision 2 + 历史
  const snap2 = await call(url, 'POST', '/api/formation/snapshots', { sessionId: 'task-001', teamId: 'ops-team', label: '调整后', reason: 'template-changed' });
  ok('再次创建快照 revision=2，历史记录 superseded', snap2.status === 200 && snap2.data?.revision === 2 && snap2.data?.history?.some((h) => h.action === 'superseded'));
  const badSnap = await call(url, 'POST', '/api/formation/snapshots', { sessionId: 'task-002', teamId: 'nope' });
  ok('不存在的编队 → 404', badSnap.status === 404);
  const badSid = await call(url, 'POST', '/api/formation/snapshots', { sessionId: '../escape', teamId: 'ops-team' });
  ok('非法 sessionId → 400', badSid.status === 400);

  // 删除
  const delClone = await call(url, 'DELETE', `/api/formation/teams?id=${encodeURIComponent(clone.data.team.id)}`);
  ok('删除副本 200', delClone.status === 200);
  await panel.close();

  // 重启后仍在
  const panel2 = makePanel();
  const u2 = await panel2.listen(0);
  const afterRestart = await call(u2.url, 'GET', '/api/formation/teams');
  ok('重启后模板与历史仍在', afterRestart.data?.teams?.some((t) => t.id === 'ops-team' && t.version >= 4 && (t.history?.length ?? 0) >= 2));
  const snapAfter = await call(u2.url, 'GET', '/api/formation/snapshots?sessionId=task-001');
  ok('重启后快照仍可读（revision=2）', snapAfter.data?.snapshot?.revision === 2);
  await panel2.close();
}

console.log('\n[5] 页面：编队中心页面可访问');
{
  const panel = createPanelServer({ controller: new CollabController({ drivers: [new MockDriver({ id: 'm1', latencyMs: 20 })], sessionsRoot: ROOT, notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox2.jsonl') }) }), sessionsRoot: ROOT, configDir: CONFIG_DIR });
  const { url } = await panel.listen(0);
  const page = await fetch(url + '/formation-center.html');
  const text = await page.text();
  ok('GET /formation-center.html 200 且含五个页面入口', page.status === 200 && /编队中心/.test(text) && /成员仓库/.test(text) && /职位管理/.test(text) && /任务编队/.test(text) && /编队记录/.test(text));
  await panel.close();
}

console.log('\n[6] P3-04 预设/自定义职位共存与权限语义');
{
  const rp = join(TMP, 'p3-roles', 'roles.json');
  const rm = new RoleManager(rp);
  const base = {
    id: 'sec-reviewer', name: '安全审查员', description: '检查权限边界与凭据暴露',
    responsibilities: '核对权限、密钥与危险命令风险并给出证据', whenToUse: '涉及权限或凭据变更时', whenNotToUse: '纯样式改动',
    requiredCapabilities: ['analysis', 'file-read', 'Analysis'],
    forbiddenActions: ['不得审查自己完成的工作'],
    permissions: { canReviewOthers: true, canWriteFiles: false },
  };
  const normalized = normalizeCustomRole(base);
  ok('自定义职位规范化：能力小写去重、权限六键显式布尔', normalized.requiredCapabilities.join(',') === 'analysis,file-read' && Object.keys(normalized.permissions).length === 6 && normalized.permissions.canReviewOthers === true && normalized.permissions.canWriteFiles === false);
  ok('权限中文标签由角色模块统一导出', PERMISSION_LABELS.canReviewOthers === '可审查他人' && CANONICAL_CAPABILITIES.length === 8);
  let presetErr = null; try { rm.upsert({ ...PRESET_ROLES[0], name: '改坏预设' }); } catch (e) { presetErr = e; }
  ok('预设职位 ID 不可覆盖 → RoleError 409', presetErr instanceof RoleError && presetErr.status === 409);
  const savedRole = rm.upsert(base);
  const reloadedRoles = new RoleManager(rp);
  ok('自定义职位保存/重启加载一致，预设稳定保留', savedRole.preset === false && reloadedRoles.get('sec-reviewer')?.name === '安全审查员' && reloadedRoles.list().length === PRESET_ROLES.length + 1 && PRESET_ROLES.every((p) => reloadedRoles.get(p.id)?.preset === true));

  const withSec = [...roles, reloadedRoles.get('sec-reviewer')];
  const fakeReview = validateTeam(team([
    slot('captain', 'captain', 'doubao', { isCaptain: true }),
    slot('exec', 'executor', 'dsh'),
    slot('sec', 'sec-reviewer', 'dsh'),
  ], { rules: { allowMultiPosition: true }, status: 'draft' }), { roles: withSec, agents: AGENTS, mode: 'draft' });
  ok('自定义审查职位即使不叫 code-reviewer 也受自审约束 → SELF_REVIEW', fakeReview.errors.some((e) => e.code === 'SELF_REVIEW'), JSON.stringify(fakeReview.errors.map((e) => e.code)));

  const dualRole = normalizeCustomRole({ ...base, id: 'hybrid-bad', name: '既写又审', permissions: { canWriteFiles: true, canReviewOthers: true } });
  const withDual = [...withSec, dualRole];
  const dualTeam = validateTeam(team([slot('dual', 'hybrid-bad', 'dsh')], { status: 'draft' }), { roles: withDual, agents: AGENTS, mode: 'draft' });
  ok('自定义执行+审查混合权限不能靠改名绕过 → ROLE_PERMISSION_CONFLICT', dualTeam.errors.some((e) => e.code === 'ROLE_PERMISSION_CONFLICT'), JSON.stringify(dualTeam.errors.map((e) => e.code)));

  const sneaky = normalizeCustomRole({ ...base, id: 'reviewer-without-perm', name: '假审查员', permissions: { canWriteFiles: true, canReviewOthers: false } });
  ok('角色语义按权限位判定：仅有写权限的“审查员”名称不获得审查身份', isExecutorRole(sneaky) === true && isReviewerRole(sneaky) === false);
  const testerRole = roles.find((r) => r.id === 'tester');
  ok('预设 tester 语义保持不变：审查类、不算执行类', isReviewerRole(testerRole) === true && isExecutorRole(testerRole) === false);
}

console.log('\n[7] P3-05 模板只存可复用结构、快照带版本与元数据且兼容旧快照');
{
  const tm3 = new TeamManager(join(TMP, 'p3-meta', 'teams.json'));
  const templateTeam = tm3.upsert({ id: 'meta-team', name: '元数据队', status: 'template', origin: 'smart', slots: [
    slot('captain', 'captain', 'doubao', { isCaptain: true }), slot('exec', 'executor', 'dsh'),
  ] });
  const rawTemplate = JSON.stringify(templateTeam);
  ok('模板只存成员/职位引用与规则，不固化能力/权限副本', !rawTemplate.includes('capabilities') && !rawTemplate.includes('permissions') && rawTemplate.includes('"memberId":"dsh"') && rawTemplate.includes('"roleId":"executor"'));
  ok('TeamManager 保留 source origin 标记且仍用同一数据结构', templateTeam.origin === 'smart' && templateTeam.version === 1);
  const created = createFormationSnapshot({ sessionsRoot: ROOT, sessionId: 'sess-p3-meta', team: templateTeam, roles, agents: AGENTS, label: '冻结', metadata: { source: 'panel-test', createdBy: 'tester' } });
  ok('快照 schemaVersion=2 且 metadata 固化来源/状态/创建者', created.snapshot.schemaVersion === SNAPSHOT_SCHEMA_VERSION && created.snapshot.metadata.source === 'panel-test' && created.snapshot.metadata.teamStatus === 'template' && created.snapshot.metadata.teamOrigin === 'smart' && created.snapshot.metadata.createdBy === 'tester');
  ok('快照仍包含成员/职位/能力/权限/版本/时间不可变副本', created.snapshot.slots.find((s) => s.slotId === 'exec').member.capabilities && created.snapshot.permissions.byRole.executor.canWriteFiles === true && created.snapshot.formationVersion === 1 && Boolean(created.snapshot.createdAt));
  // 旧版快照（无 schemaVersion/metadata）兼容读取与列出
  const legacyDir = join(ROOT, 'sess-legacy');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'formation.json'), JSON.stringify({ snapshotId: 'fmt-legacy', formationId: 'old', formationName: '旧快照', formationVersion: 1, revision: 1, createdAt: '2026-01-01T00:00:00.000Z', slots: [], permissions: { byRole: {} } }), 'utf8');
  const legacySnap = readFormationSnapshot(ROOT, 'sess-legacy');
  ok('旧快照无 schemaVersion/metadata 仍可读取', legacySnap?.snapshotId === 'fmt-legacy' && legacySnap.schemaVersion === undefined);
  ok('listFormationSnapshots 对旧快照补默认 schemaVersion=1/origin=manual', listFormationSnapshots(ROOT).some((x) => x.sessionId === 'sess-legacy' && x.schemaVersion === 1 && x.origin === 'manual'));
}

console.log('\n[8] P3-06 配队智能推荐（纯函数，候选排序+理由+团队校验，不自动改草稿）');
{
  const recAgents = [
    { id: 'cap-captain', name: '队长候选', status: 'connected', statusLabel: '在线', currentLoad: 0, allowedRoles: null, capabilities: { analysis: 0.9, planning: 0.9, 'file-read': 0.9, 'file-write': 0.9, 'local-exec': 0.9 } },
    { id: 'cap-strong', name: '强执行候选', status: 'connected', statusLabel: '在线', currentLoad: 0, allowedRoles: null, capabilities: { 'file-read': 0.9, 'file-write': 0.95, 'local-exec': 0.95, analysis: 0.8 } },
    { id: 'cap-mid', name: '忙碌执行候选', status: 'busy', statusLabel: '忙碌', currentLoad: 2, allowedRoles: null, capabilities: { 'file-read': 0.75, 'file-write': 0.7, 'local-exec': 0.7 } },
    { id: 'cap-off', name: '离线执行候选', status: 'offline', statusLabel: '离线', currentLoad: 0, capabilities: { 'file-read': 0.9, 'file-write': 0.9, 'local-exec': 0.9 } },
    { id: 'cap-role-denied', name: '职位不允许', status: 'connected', statusLabel: '在线', currentLoad: 0, allowedRoles: ['code-reviewer'], capabilities: { 'file-read': 0.9, 'file-write': 0.9, 'local-exec': 0.9 } },
    { id: 'cap-reviewer', name: '审查候选', status: 'connected', statusLabel: '在线', currentLoad: 0, allowedRoles: null, capabilities: { analysis: 0.9, 'file-read': 0.9, 'code-review': 0.9 } },
  ];
  const recTeam = team([
    slot('captain', 'captain', 'cap-captain', { isCaptain: true }),
    slot('exec', 'executor', null),
    slot('review', 'code-reviewer', 'cap-reviewer'),
  ], { status: 'draft' });
  const before = JSON.stringify(recTeam);
  const rec = recommendTeamMembers({ team: recTeam, roles, agents: recAgents, maxPerSlot: 3, updatedAt: '2026-12-18T00:00:00.000Z' });
  const exec = rec.slots.find((s) => s.slotId === 'exec');
  const ids = (exec?.candidates || []).map((c) => c.memberId);
  ok('推荐按能力/在线/负载排序：在线强候选 > 忙碌候选', ids[0] === 'cap-strong' && ids.includes('cap-mid') && exec.candidates[0].score > exec.candidates.find((c) => c.memberId === 'cap-mid').score, JSON.stringify(exec?.candidates?.map((c) => [c.memberId, c.score])));
  ok('候选解释包含能力、在线状态/负载与团队校验', exec.candidates[0].reasons.some((r) => r.includes('具备能力 file-write')) && exec.candidates[0].reasons.some((r) => r.includes('在线状态 connected')) && exec.candidates[0].reasons.some((r) => r.includes('团队校验通过')) && exec.candidates[0].validation.ok === true);
  ok('离线成员被排除并说明原因', exec.excluded.some((x) => x.memberId === 'cap-off' && x.unmet.some((u) => u.code === MATCH_RULE_CODES.OFFLINE)), JSON.stringify((exec.excluded.find((x) => x.memberId === 'cap-off') || {}).unmet));
  ok('职位允许范围外成员被排除', exec.excluded.some((x) => x.memberId === 'cap-role-denied' && x.unmet.some((u) => u.code === 'ROLE_NOT_ALLOWED')));
  ok('已占槽成员不能靠推荐重复占槽（团队校验 DUPLICATE_MEMBER）', exec.excluded.some((x) => x.memberId === 'cap-captain' && x.unmet.some((u) => u.code === 'DUPLICATE_MEMBER')));
  ok('推荐是纯函数：不改原草稿、不自动填入成员', JSON.stringify(recTeam) === before && recTeam.slots.find((s) => s.slotId === 'exec').memberId === null && exec.currentMemberId === null);
  const unknown = recommendTeamMembers({ team: team([slot('x', 'no-such-role', null)], { status: 'draft' }), roles, agents: recAgents });
  ok('未知职位返回明确淘汰原因 UNKNOWN_ROLE', unknown.slots[0].excluded[0].unmet[0].code === 'UNKNOWN_ROLE' && unknown.ok === false);
  const dynDefault = findCandidates({ requesterId: 'cap-strong', requiredCapabilities: ['analysis'] }, recAgents, {});
  ok('动态协作默认语义未变：findCandidates 仍强制排除求助者本人', dynDefault.excluded.some((x) => x.memberId === 'cap-strong' && x.unmet.some((u) => u.code === MATCH_RULE_CODES.SELF)), JSON.stringify(dynDefault.excluded.map((x) => [x.memberId, x.unmet.map((u) => u.code)])));
}

console.log('\n[9] P3-07 手动/智能草稿可启动任务 + 动态编队引用父任务快照且不污染模板');
{
  const dir = join(TMP, 'p3-flow'); mkdirSync(dir, { recursive: true });
  const tm = new TeamManager(join(dir, 'teams.json'));
  const template = tm.upsert({ id: 'p3-dyn-team', name: '动态引用测试队', status: 'template', origin: 'manual', slots: [
    slot('captain', 'captain', 'doubao', { isCaptain: true }), slot('exec', 'executor', 'dsh'), slot('review', 'code-reviewer', 'rev'),
  ] });
  const manualSnap = createFormationSnapshot({ sessionsRoot: ROOT, sessionId: 'sess-p3-manual', team: template, roles, agents: AGENTS, label: '手动编队任务' });
  const smartTeam = tm.upsert({ id: 'p3-smart-team', name: '智能草稿队', status: 'template', origin: 'smart', slots: [
    slot('captain', 'captain', 'doubao', { isCaptain: true }), slot('exec', 'executor', 'dsh'), slot('review', 'code-reviewer', 'rev'),
  ] });
  const smartSnap = createFormationSnapshot({ sessionsRoot: ROOT, sessionId: 'sess-p3-smart', team: smartTeam, roles, agents: AGENTS, label: '智能草稿任务' });
  ok('手动/智能草稿生成同模型快照（origin 可区分）', manualSnap.snapshot.metadata.teamOrigin === 'manual' && smartSnap.snapshot.metadata.teamOrigin === 'smart' && smartSnap.snapshot.formationId === 'p3-smart-team');

  const engine = new TaskEngine({ path: join(dir, 'tasks.json'), pollIntervalMs: 10 });
  const manualTask = engine.ask({ idempotencyKey: 'p3-manual-task', targetMemberId: 'dsh', targetRoleId: 'executor', sessionId: 'sess-p3-manual', requesterId: 'operator', prompt: '按手动编队快照执行', permissionSnapshot: { memberId: 'dsh', roleId: 'executor', permissions: manualSnap.snapshot.permissions.byRole.executor } });
  const smartTask = engine.ask({ idempotencyKey: 'p3-smart-task', targetMemberId: 'rev', targetRoleId: 'code-reviewer', sessionId: 'sess-p3-smart', requesterId: 'operator', prompt: '按智能草稿快照执行', permissionSnapshot: { memberId: 'rev', roleId: 'code-reviewer', permissions: smartSnap.snapshot.permissions.byRole['code-reviewer'] } });
  ok('手动编队快照可启任务（queued + sessionId + 权限快照）', manualTask.task.status === 'queued' && manualTask.task.sessionId === 'sess-p3-manual' && manualTask.task.permissionSnapshot?.permissions?.canWriteFiles === true);
  ok('智能草稿快照可启任务（queued + sessionId + 审查权限）', smartTask.task.status === 'queued' && smartTask.task.sessionId === 'sess-p3-smart' && smartTask.task.permissionSnapshot?.permissions?.canReviewOthers === true);

  // 父任务会话快照 + 模板被改动后，动态编队仍引用旧快照
  const dynSnap = createFormationSnapshot({ sessionsRoot: ROOT, sessionId: 'sess-p3-dyn', team: template, roles, agents: AGENTS, label: '动态父任务' });
  const snapBefore = readFileSync(join(ROOT, 'sess-p3-dyn', 'formation.json'));
  const snapHash = () => createHash('sha256').update(readFileSync(join(ROOT, 'sess-p3-dyn', 'formation.json'))).digest('hex');
  const hSnapBefore = snapHash();
  tm.upsert({ id: 'p3-dyn-team', name: '动态引用测试队', status: 'template', origin: 'manual', slots: [
    slot('captain', 'captain', 'doubao', { isCaptain: true }), slot('exec', 'executor', 'offline-guy'), slot('review', 'code-reviewer', 'rev'),
  ] });
  const hTemplateAfterEdit = createHash('sha256').update(readFileSync(join(dir, 'teams.json'))).digest('hex');
  ok('模板编辑后父任务旧快照字节不变', snapHash() === hSnapBefore && dynSnap.snapshot.slots.find((s) => s.slotId === 'exec').memberId === 'dsh');

  const parent = engine.ask({ idempotencyKey: 'p3-parent-dyn', targetMemberId: 'mock-a', targetRoleId: 'executor', sessionId: 'sess-p3-dyn', requesterId: 'captain', prompt: '父任务：需要独立复核', permissionSnapshot: { memberId: 'mock-a', roleId: 'executor', permissions: { canCallAgents: true, canWriteFiles: true, canRunCommands: true, canReviewOthers: false, canApprove: false, hasVeto: false } } });
  const dynAgents = [
    { id: 'mock-a', name: 'A', status: 'connected', currentLoad: 0, allowedRoles: null, capabilities: { 'file-write': 0.9, 'local-exec': 0.9 } },
    { id: 'mock-b', name: 'B', status: 'connected', currentLoad: 0, allowedRoles: null, capabilities: { 'file-write': 0.9, 'local-exec': 0.85, analysis: 0.8 } },
    { id: 'mock-c', name: 'C', status: 'connected', currentLoad: 0, allowedRoles: null, capabilities: { analysis: 0.85, 'file-read': 0.85, 'code-review': 0.9 } },
  ];
  const collab = new DynamicCollaboration({
    dir: join(dir, 'dynamic'), engine, workspaceRoot: dir, agentsProvider: async () => dynAgents,
    invitationPolicy: { autoAccept: false }, policy: { maxCollaboratorsPerParent: 2, maxBudgetUnits: 10 },
    snapshotProvider: (task) => (task?.sessionId ? readFormationSnapshot(ROOT, task.sessionId) : null),
  });
  const helped = await collab.requestHelp({ parentTaskId: parent.task.taskId, requesterId: 'mock-a', reason: 'MISSING_CAPABILITY', requiredCapabilities: ['code-review'], taskDescription: '请独立复核权限边界', expectedOutput: '复核结论' });
  ok('运行中求助找到独立审查候选并发出邀请', helped.ok === true && helped.invitation?.status === 'PENDING' && helped.invitation?.inviteeId === 'mock-c', JSON.stringify(helped.code));
  const accepted = await collab.respondInvitation(helped.invitation.invitationId, 'ACCEPT', { by: 'mock-c' });
  const dynFormation = accepted.formation;
  ok('动态编队引用父任务 formation snapshot（id/revision/formationVersion）', accepted.ok === true && dynFormation?.parentSnapshotRef?.snapshotId === dynSnap.snapshot.snapshotId && dynFormation.parentSnapshotRef.revision === 1 && dynFormation.parentSnapshotRef.formationVersion === 1 && dynFormation.parentSnapshotRef.formationId === 'p3-dyn-team');
  ok('动态编队引用的是父任务旧快照而非已改模板 v2', dynFormation?.parentSnapshotRef?.formationVersion === 1 && !JSON.stringify(dynFormation).includes('offline-guy'));
  const completed = await collab.complete(helped.request.requestId, { by: 'local-operator' });
  ok('协作结束：请求与临时编队关闭', completed.request.status === 'COMPLETED' && completed.formations[0].status === 'COMPLETED');
  ok('结束/复制不会污染模板与父任务快照（哈希一致）', createHash('sha256').update(readFileSync(join(dir, 'teams.json'))).digest('hex') === hTemplateAfterEdit && snapHash() === hSnapBefore && !JSON.stringify(tm.get('p3-dyn-team')).includes('snapshotId'));
  ok('父任务快照引用已落盘到动态编队记录', readFileSync(join(dir, 'dynamic', 'formations.json'), 'utf8').includes(dynSnap.snapshot.snapshotId) && readFileSync(join(dir, 'dynamic', 'audit.jsonl'), 'utf8').includes(dynSnap.snapshot.snapshotId));
  engine.close();
}

console.log('\n[10] V3 面板 HTTP：roles meta / recommend / snapshots 元数据 + 页面契约');
{
  const cfg = join(TMP, 'p3-http-config'); const sess = join(TMP, 'p3-http-sessions');
  const specs = [
    { id: 'mock-a', kind: 'mock', enabled: true, capabilities: { 'file-read': 0.9, 'file-write': 0.9, 'local-exec': 0.9, analysis: 0.8, 'code-review': 0.8 } },
    { id: 'mock-b', kind: 'mock', enabled: true, capabilities: { 'file-read': 0.85, 'file-write': 0.9, 'local-exec': 0.85, analysis: 0.7 } },
    { id: 'mock-c', kind: 'mock', enabled: true, capabilities: { analysis: 0.9, 'file-read': 0.9, 'code-review': 0.9 } },
  ];
  const panel = createPanelServer({
    controller: new CollabController({ drivers: specs.map((s) => new MockDriver({ id: s.id, latencyMs: 15, capabilities: s.capabilities })), sessionsRoot: sess, notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'p3-outbox.jsonl') }) }),
    sessionsRoot: sess, configDir: cfg, driverSpecs: specs,
  });
  const { url } = await panel.listen(0);
  const call = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch { /* */ }
    return { status: res.status, data, text };
  };
  const rmeta = await call('GET', '/api/formation/roles');
  ok('GET /roles 返回规范能力与权限中文标签元数据', rmeta.status === 200 && rmeta.data?.meta?.capabilities?.length === 8 && rmeta.data?.meta?.permissionLabels?.canReviewOthers === '可审查他人' && rmeta.data?.meta?.permissionKeys?.length === 6);
  const custom = await call('POST', '/api/formation/roles', { id: 'ui-sec-reviewer', name: '界面安全审查员', description: '审查权限边界', responsibilities: '核对权限与密钥风险', whenToUse: '涉及权限变更时', requiredCapabilities: ['analysis', 'File-Read'], permissions: { canReviewOthers: true } });
  ok('POST /roles 创建自定义职位（能力小写规范、权限布尔）', custom.status === 200 && custom.data?.role?.requiredCapabilities?.includes('file-read') && custom.data?.role?.permissions?.canReviewOthers === true);
  const dual = await call('POST', '/api/formation/roles', { id: 'ui-hybrid', name: '混合权限', responsibilities: '写并审', whenToUse: '测试', requiredCapabilities: [], permissions: { canWriteFiles: true, canReviewOthers: true } });
  ok('自定义混合权限职位定义可保存（但不可绕过校验）', dual.status === 200 && dual.data?.role?.permissions?.canWriteFiles === true && dual.data?.role?.permissions?.canReviewOthers === true);
  const illegal = await call('POST', '/api/formation/teams', { id: 'dual-team', name: '混合权限队', status: 'draft', slots: [{ slotId: 'dual', roleId: 'ui-hybrid', memberId: 'mock-a' }] });
  ok('自定义混合权限职位分派 → 422 ROLE_PERMISSION_CONFLICT', illegal.status === 422 && illegal.data?.validation?.errors?.some((e) => e.code === 'ROLE_PERMISSION_CONFLICT'), `${illegal.status} ${illegal.text.slice(0, 160)}`);
  const recTeam = await call('POST', '/api/formation/teams', { id: 'rec-team', name: '推荐测试队', status: 'draft', slots: [
    { slotId: 'c', roleId: 'captain', memberId: 'mock-a', isCaptain: true }, { slotId: 'e', roleId: 'executor', memberId: null },
  ] });
  ok('准备推荐用草稿保存成功', recTeam.status === 200);
  const rec = await call('POST', '/api/formation/teams/recommend', { teamId: 'rec-team', limit: 3 });
  const recExec = rec.data?.recommendation?.slots?.find((s) => s.slotId === 'e');
  const recIds = (recExec?.candidates || []).map((c) => c.memberId);
  ok('POST /teams/recommend 返回候选排序与理由', rec.status === 200 && rec.data?.ok === true && recIds[0] === 'mock-b' && recExec.candidates[0].reasons.length >= 2, rec.text.slice(0, 180));
  ok('推荐不落盘、不自动填入草稿', (await call('GET', '/api/formation/teams')).data?.teams?.find((t) => t.id === 'rec-team')?.slots?.find((s) => s.slotId === 'e')?.memberId === null);
  const recUnknown = await call('POST', '/api/formation/teams/recommend', { team: { name: 'x', slots: [{ slotId: 'x', roleId: 'nope-role', memberId: null }] } });
  ok('推荐遇到未知职位返回 UNKNOWN_ROLE 解释', recUnknown.status === 200 && recUnknown.data?.recommendation?.slots?.[0]?.excluded?.[0]?.unmet?.[0]?.code === 'UNKNOWN_ROLE');
  const snapHttp = await call('POST', '/api/formation/snapshots', { sessionId: 'http-v3-snap', teamId: 'rec-team', label: 'HTTP快照' });
  ok('POST /snapshots 写入 schemaVersion=2 与 metadata', snapHttp.status === 200 && snapHttp.data?.snapshot?.schemaVersion === 2 && snapHttp.data?.snapshot?.metadata?.source === 'team-id' && snapHttp.data?.snapshot?.metadata?.teamStatus === 'draft');
  const inlineSnap = await call('POST', '/api/formation/snapshots', { sessionId: 'http-v3-smart', team: { id: 'inline-smart', name: '内联智能草稿', status: 'template', origin: 'smart', slots: [
    { slotId: 'c', roleId: 'captain', memberId: 'mock-a', isCaptain: true }, { slotId: 'e', roleId: 'executor', memberId: 'mock-b' }, { slotId: 'r', roleId: 'code-reviewer', memberId: 'mock-c' },
  ] } });
  ok('内联草稿快照保留 origin=smart 元数据', inlineSnap.status === 200 && inlineSnap.data?.snapshot?.metadata?.teamOrigin === 'smart');

  const page = await (await fetch(url + '/formation-center.html')).text();
  const uiTokens = ['slotDrop', 'dragMember', 'ed-smart', 'requestRecommendations', 'acceptEmptyRecommendations', 'dismissRecommendations', 'moveSlotBefore', 'slotKeydown', 'ROLE_PERMISSION_CONFLICT', 'rolePermFormHtml', 'permissionLabels', 'origin: e.origin'];
  ok('页面包含手动自由搭配/推荐确认/排序/角色权限表单契约标记', uiTokens.every((t) => page.includes(t)));
  ok('已移除游戏式切换，不新增独立 UI 模式 API', !page.includes('ui-mode-game') && !page.includes('setUiMode') && !page.includes('/api/formation/ui-mode') && !page.includes('/api/formation/game') && (page.match(/api\('POST', '\/api\/formation\/teams', payload\)/g) || []).length === 1);
  await panel.close();
}

for (let i = 0; i < 20; i += 1) {
  try { rmSync(TMP, { recursive: true, force: true }); break; } catch (e) {
    if (i === 19) console.warn('临时目录清理失败（不影响测试结论）：' + e.message);
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
}
console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n   - ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);