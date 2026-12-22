#!/usr/bin/env node
/**
 * 方案 / 团队预设验收。
 *
 * 重点只测「会真出事」的地方：
 *  - 铁律校验必须真拦得住（执行==审查、裁决==执行），否则这模块就白写了；
 *  - 内置方案只读，且复制出来的副本可改；
 *  - 落盘要能重载，坏文件不能静默吞掉；
 *  - 团队被方案引用时不许删（否则方案指向空团队）；
 *  - expandPlan 必须把铁律/交接写进 brief，并把锚点写进 mustContain —— 否则机器验不到。
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PresetStore, PresetError, normalizeTeam, normalizePlan, validatePlanRoles,
  builtinThreeRoles, expandPlan, modelEnforceable,
} from '../src/panel/presets.mjs';

let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function throws(name, fn, match) {
  try { fn(); ok(name, false, '没有抛错'); }
  catch (e) { ok(name, !match || String(e.message).includes(match), `实际错误：${e.message}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-presets-'));
const P = join(TMP, 'config', 'presets.json');
const kindOf = (id) => ({ doubao: 'doubao', 'workbuddy-ui': 'workbuddy', dsh: 'dsh', 'workbuddy-cli': 'workbuddy-cli' }[id] ?? null);

console.log('\n[1] 团队归一化');
{
  const t = normalizeTeam({ id: 'team-a', name: '主力', members: [{ driverId: 'doubao', model: 'X' }] });
  ok('合法团队通过', t.id === 'team-a' && t.members.length === 1);
  throws('空成员被拒', () => normalizeTeam({ id: 'team-b', name: '空', members: [] }), '至少');
  throws('重复产品被拒', () => normalizeTeam({ id: 'team-c', name: '重', members: [{ driverId: 'doubao' }, { driverId: 'doubao' }] }), '两次');
  throws('非法 id 被拒', () => normalizeTeam({ id: '1bad', name: 'x', members: [{ driverId: 'doubao' }] }), 'id 非法');
  throws('缺名称被拒', () => normalizeTeam({ id: 'team-d', name: '  ', members: [{ driverId: 'doubao' }] }), '名称');
}

console.log('\n[2] 铁律校验（本模块存在的理由）');
{
  const base = { id: 'plan-a', name: '测试方案' };
  const mk = (d, e, r, flag) => normalizePlan({
    ...base, allowFallbackReview: flag === true,
    roles: { decide: { driverId: d }, execute: { driverId: e }, review: { driverId: r } },
  });
  throws('执行==审查 被拒', () => mk('dsh', 'doubao', 'doubao'), '执行与审查');
  throws('裁决==执行 被拒', () => mk('doubao', 'doubao', 'workbuddy-ui'), '裁决与执行');
  throws('裁决==审查 未开兜底 被拒', () => mk('dsh', 'doubao', 'dsh'), '兜底');
  const allowed = mk('dsh', 'doubao', 'dsh', true);
  ok('裁决==审查 开兜底后放行', allowed.roles.review.driverId === 'dsh');
  const good = mk('dsh', 'doubao', 'workbuddy-ui');
  ok('三位置互不相同 通过', validatePlanRoles(good) === null);
  const partial = normalizePlan({ ...base, roles: { execute: { driverId: 'doubao' } } });
  ok('角色留空不报错（过渡期允许）', validatePlanRoles(partial) === null);
}

console.log('\n[3] 内置方案：只读 + 可复制');
{
  const store = new PresetStore(P, { driverKindOf: kindOf });
  const b = builtinThreeRoles();
  ok('内置方案含三位置', !!b.roles.decide && !!b.roles.execute && !!b.roles.review);
  ok('内置方案含三条就绪门槛', b.gates.length === 3);
  ok('内置方案含防自指铁律', b.rules.some((r) => r.includes('防自指')));
  ok('内置方案含交接四样', b.handoff.execute.length === 4);
  ok('内置方案含交接三样', b.handoff.review.length === 3);
  ok('列表含内置方案', store.listPlans().some((p) => p.id === 'builtin-three-roles'));
  throws('改内置被拒', () => store.upsertPlan({ ...b, name: '篡改' }), '只读');
  throws('删内置被拒', () => store.deletePlan('builtin-three-roles'), '不可删除');
  const clone = store.clonePlan('builtin-three-roles', 'plan-mine', '我的三位置');
  ok('复制成自定义成功', clone.id === 'plan-mine' && clone.builtin === false);
  ok('副本保留铁律', clone.rules.length === b.rules.length);
  clone.name = '改个名';
  ok('副本可改', store.upsertPlan(clone).name === '改个名');
}

console.log('\n[4] 落盘与重载');
{
  const s1 = new PresetStore(P, { driverKindOf: kindOf });
  s1.upsertTeam({ id: 'team-main', name: '主力团队', members: [{ driverId: 'doubao', model: 'Doubao-pro' }, { driverId: 'workbuddy-ui', model: 'Claude' }] });
  ok('文件已落盘', existsSync(P));
  const s2 = new PresetStore(P, { driverKindOf: kindOf });
  ok('重载后团队还在', s2.getTeam('team-main')?.members.length === 2);
  ok('重载后自定义方案还在', !!s2.getPlan('plan-mine'));
  ok('保存留了 .bak', existsSync(`${P}.bak`));
  ok('tmp 文件已清理', !existsSync(`${P}.tmp`));
  const dec = s2.getTeam('team-main');
  ok('GUI 成员标注模型不可强制', dec.members.every((m) => m.modelEnforceable === false));
  ok('modelEnforceable 只认 CLI', modelEnforceable('workbuddy-cli') === true && modelEnforceable('doubao') === false);
}

console.log('\n[5] 引用保护');
{
  const s = new PresetStore(P, { driverKindOf: kindOf });
  s.upsertPlan({ id: 'plan-bound', name: '绑团队', teamId: 'team-main', roles: { execute: { driverId: 'doubao' }, review: { driverId: 'workbuddy-ui' } } });
  throws('被引用的团队不许删', () => s.deleteTeam('team-main'), '被方案引用');
  throws('绑定不存在的团队被拒', () => s.upsertPlan({ id: 'plan-x', name: 'x', teamId: 'nope' }), '团队不存在');
  s.upsertTeam({ id: 'team-free', name: '没人用', members: [{ driverId: 'dsh' }] });
  ok('删未被引用的团队可以', s.deleteTeam('team-free') === true);
  ok('删完确实没了', s.getTeam('team-free') === null);
  ok('被引用的团队仍在', !!s.getTeam('team-main'));
}

console.log('\n[6] 坏文件不静默');
{
  const bad = join(TMP, 'bad.json');
  writeFileSync(bad, '{ 这不是 JSON', 'utf8');
  const logs = [];
  const s = new PresetStore(bad, { log: (e) => logs.push(e) });
  ok('坏文件不抛崩', Array.isArray(s.listTeams()));
  ok('坏文件有显式日志', logs.some((l) => l.action === 'presets-load-failed'));
  ok('坏文件留了原文备份', existsSync(bad) && readFileSync(bad, 'utf8').includes('这不是 JSON'));
}

console.log('\n[7] expandPlan：铁律与交接必须进 brief 和验收');
{
  const s = new PresetStore(P, { driverKindOf: kindOf });
  const plan = s.getPlan('plan-mine');
  plan.roles.decide.driverId = 'dsh';
  plan.roles.execute.driverId = 'doubao';
  plan.roles.execute.model = 'Doubao-pro';
  plan.roles.review.driverId = 'workbuddy-ui';
  const team = s.getTeam('team-main');
  const body = { objective: '修一个锁泄漏', tasks: [{ title: '实现', brief: '按契约修 dispatch 同步段', acceptance: { minBytes: 100, mustContain: ['锁'] } }] };
  const out = expandPlan(plan, team, body, { driverKindOf: kindOf });
  ok('objective 用用户填的', out.objective === '修一个锁泄漏');
  ok('brief 含铁律段', out.tasks[0].brief.includes('【铁律】'));
  ok('brief 含角色分工段', out.tasks[0].brief.includes('【角色分工】'));
  ok('brief 含交接格式段', out.tasks[0].brief.includes('【交接格式】'));
  ok('brief 保留用户原指令', out.tasks[0].brief.includes('按契约修 dispatch 同步段'));
  ok('模型是纯标注段', out.tasks[0].brief.includes('【模型标注】') && out.tasks[0].brief.includes('系统不代为切换'));
  ok('不再注入「去切换模型」指令', !out.tasks[0].brief.includes('手动选择模型') && !out.tasks[0].brief.includes('强制指定'));
  ok('标注里带上了模型名', out.tasks[0].brief.includes('Doubao-pro'));
  const must = out.tasks[0].acceptance.mustContain;
  ok('验收锚点已注入', must.includes('diff') && must.includes('原始输出') && must.includes('未验证'));
  ok('用户原有锚点没被覆盖', must.includes('锁'));
  ok('锚点不重复', new Set(must).size === must.length);
  ok('meta 带方案与角色', out.tasks[0].meta.planId === 'plan-mine' && out.tasks[0].meta.roles.execute === 'doubao');
  ok('minBytes 未被改动', out.tasks[0].acceptance.minBytes === 100);

  const cliPlan = normalizePlan({ id: 'plan-cli', name: 'CLI', roles: { execute: { driverId: 'workbuddy-cli', model: 'gpt-x' }, review: { driverId: 'doubao' } } });
  const cliOut = expandPlan(cliPlan, null, { tasks: [{ title: 't', brief: 'b' }] }, { driverKindOf: kindOf });
  ok('CLI 成员同样只做标注', cliOut.tasks[0].brief.includes('【模型标注】') && cliOut.tasks[0].brief.includes('gpt-x'));

  throws('无任务模板且用户没填 → 报错不静默', () => expandPlan(normalizePlan({ id: 'plan-empty', name: '空' }), null, {}), '至少填一个任务');

  const tplPlan = normalizePlan({ id: 'plan-tpl', name: '带模板', objective: '模板目标', tasks: [{ title: '模板任务', brief: '模板指令', caps: ['file-write'], minBytes: 50, mustContain: ['验收'] }] });
  const tplOut = expandPlan(tplPlan, null, {}, { driverKindOf: kindOf });
  ok('没填任务时用方案模板', tplOut.tasks.length === 1 && tplOut.tasks[0].title === '模板任务');
  ok('objective 回落到方案', tplOut.objective === '模板目标');
  ok('模板能力被带上', JSON.stringify(tplOut.tasks[0].requiredCapabilities) === JSON.stringify(['file-write']));
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
process.exit(fail ? 1 : 0);