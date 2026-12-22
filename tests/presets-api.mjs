#!/usr/bin/env node
/**
 * 方案 / 团队预设的 HTTP 层验收。
 *
 * 只测真会出事的：
 *  - CRUD 真落盘、真能重载（不是只在内存里改）；
 *  - 铁律在服务端也拦得住（前端校验绕过去也没用）；
 *  - 内置方案改/删被拒，clone 出来的能改；
 *  - plan-preview 不建会话（预览不该留垃圾目录）；
 *  - dispatch 带 planId 时真展开：brief 注入铁律、meta 带方案、验收锚点进 tasks.json；
 *  - 不存在的 planId / teamId 给明确 404，而不是静默忽略当成普通派单。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';

let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(60); }
  return false;
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-presets-api-'));
const ROOT = join(TMP, 'sessions');
const PRESETS = join(TMP, 'config', 'presets.json');

function makeServer() {
  const drivers = [
    new MockDriver({ id: 'doubao', latencyMs: 120, capabilities: { 'file-write': 0.9 } }),
    new MockDriver({ id: 'workbuddy-ui', latencyMs: 120, capabilities: { 'file-write': 0.9, 'doc-gen': 0.9 } }),
    new MockDriver({ id: 'dsh', latencyMs: 120, capabilities: { 'doc-gen': 0.95 } }),
  ];
  const controller = new CollabController({
    drivers, sessionsRoot: ROOT,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  return createPanelServer({ controller, sessionsRoot: ROOT, presetsPath: PRESETS });
}

async function req(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, data, text };
}

const panel = makeServer();
const { url: BASE } = await panel.listen(0);

console.log('\n[1] 汇总接口');
{
  const r = await req(BASE, 'GET', '/api/presets');
  ok('200', r.status === 200);
  ok('含内置三位置方案', r.data.plans.some((p) => p.id === 'builtin-three-roles'));
  ok('产品列表来自真实 drivers', r.data.products.map((p) => p.id).sort().join(',') === 'doubao,dsh,workbuddy-ui');
  ok('带角色定义', r.data.roles.join(',') === 'decide,execute,review');
  ok('初始团队为空', r.data.teams.length === 0);
}

console.log('\n[2] 团队 CRUD 真落盘');
{
  const r = await req(BASE, 'POST', '/api/teams', {
    id: 'team-main', name: '主力团队',
    members: [{ driverId: 'doubao', model: 'Doubao-pro' }, { driverId: 'workbuddy-ui', model: 'Claude' }, { driverId: 'dsh', model: 'DeepSeek' }],
  });
  ok('保存 200', r.status === 200);
  ok('模型标注为不可强制（GUI 无切换接口）', r.data.team.members.every((m) => m.modelEnforceable === false));
  ok('文件真落盘', existsSync(PRESETS));
  ok('落盘内容含团队', JSON.parse(readFileSync(PRESETS, 'utf8')).teams[0].id === 'team-main');
  const bad = await req(BASE, 'POST', '/api/teams', { id: 'team-empty', name: '空', members: [] });
  ok('空团队 400', bad.status === 400);
  ok('400 带 field', bad.data.field === 'members');
}

console.log('\n[3] 铁律在服务端也拦得住');
{
  const r = await req(BASE, 'POST', '/api/plans', {
    id: 'plan-selfreview', name: '自己审自己',
    roles: { execute: { driverId: 'doubao' }, review: { driverId: 'doubao' } },
  });
  ok('执行==审查 被拒 400', r.status === 400);
  ok('错误文案点明铁律', String(r.data.error).includes('执行与审查'));
  ok('没有落盘', !JSON.parse(readFileSync(PRESETS, 'utf8')).plans.some((p) => p.id === 'plan-selfreview'));
}

console.log('\n[4] 内置只读 + 复制');
{
  const mod = await req(BASE, 'POST', '/api/plans', { id: 'builtin-three-roles', name: '篡改' });
  ok('改内置 400', mod.status === 400);
  const del = await req(BASE, 'DELETE', '/api/plans?id=builtin-three-roles');
  ok('删内置 400', del.status === 400);
  const cl = await req(BASE, 'POST', '/api/plans/clone', { srcId: 'builtin-three-roles', id: 'plan-mine', name: '我的三位置' });
  ok('复制 200', cl.status === 200 && cl.data.plan.builtin === false);
  ok('副本带三条门槛', cl.data.plan.gates.length === 3);
}

console.log('\n[5] 方案编辑 + 绑定团队');
{
  const cl = await req(BASE, 'GET', '/api/plans');
  const mine = cl.data.plans.find((p) => p.id === 'plan-mine');
  const upd = await req(BASE, 'POST', '/api/plans', {
    ...mine,
    teamId: 'team-main',
    roles: {
      decide: { driverId: 'dsh', model: 'DeepSeek' },
      execute: { driverId: 'doubao', model: 'Doubao-pro' },
      review: { driverId: 'workbuddy-ui', model: 'Claude' },
    },
    tasks: [{ title: '实现并自验', brief: '按契约完成实现', caps: ['file-write'], minBytes: 20, mustContain: ['结论'] }],
  });
  ok('更新 200', upd.status === 200);
  ok('角色已写入', upd.data.plan.roles.execute.driverId === 'doubao');
  const badTeam = await req(BASE, 'POST', '/api/plans', { ...mine, id: 'plan-badteam', teamId: 'nope' });
  ok('绑定不存在团队 400', badTeam.status === 400);
  const delTeam = await req(BASE, 'DELETE', '/api/teams?id=team-main');
  ok('被引用团队不许删 400', delTeam.status === 400);
}

console.log('\n[6] 预览不建会话');
{
  const before = existsSync(ROOT) ? readdirSync(ROOT).length : 0;
  const r = await req(BASE, 'GET', '/api/plan-preview?id=plan-mine');
  ok('预览 200', r.status === 200);
  ok('预览含铁律', r.data.tasks[0].brief.includes('【铁律】'));
  ok('预览含模型标注', r.data.tasks[0].brief.includes('【模型标注】'));
  ok('预览不注入切换指令', !r.data.tasks[0].brief.includes('手动选择模型'));
  const after = existsSync(ROOT) ? readdirSync(ROOT).length : 0;
  ok('预览没建任何会话目录', before === after, `${before} → ${after}`);
  const miss = await req(BASE, 'GET', '/api/plan-preview?id=nope');
  ok('不存在方案 404', miss.status === 404);
  // 无模板任务的方案也要能预览（否则用户看不到会注入什么）
  const bare = await req(BASE, 'GET', '/api/plan-preview?id=builtin-three-roles');
  ok('无模板方案预览不报错', bare.status === 200, JSON.stringify(bare.data));
  ok('预览显式标注是示例', bare.data.sample === true);
  ok('示例预览仍展示铁律', bare.data.tasks[0].brief.includes('【铁律】'));
  const after2 = existsSync(ROOT) ? readdirSync(ROOT).length : 0;
  ok('示例预览也没建会话', after2 === before, `${before} → ${after2}`);
}

console.log('\n[7] 带方案派单：真展开、真落 tasks.json');
{
  // 这个文件的成员全是 mock，派单默认排除 mock，这里显式放开
  const r = await req(BASE, 'POST', '/api/dispatch', { planId: 'plan-mine', objective: '按三位置跑一单', sessionLabel: 'preset', excludeMocks: false });
  ok('派单 200', r.status === 200, JSON.stringify(r.data));
  const sid = r.data.sessionId;
  ok('返回会话 id', typeof sid === 'string' && sid.length > 0);
  const tasksPath = join(ROOT, sid, 'tasks.json');
  ok('tasks.json 已写', existsSync(tasksPath));
  const tasks = JSON.parse(readFileSync(tasksPath, 'utf8'));
  ok('用了方案模板任务', tasks[0].title === '实现并自验');
  ok('brief 注入铁律', tasks[0].brief.includes('【铁律】'));
  ok('brief 注入角色', tasks[0].brief.includes('执行：doubao'));
  ok('brief 保留原指令', tasks[0].brief.includes('按契约完成实现'));
  ok('meta 带方案 id', tasks[0].meta.planId === 'plan-mine');
  ok('meta 带团队 id', tasks[0].meta.teamId === 'team-main');
  ok('验收锚点已注入', tasks[0].acceptance.mustContain.includes('diff'));
  ok('用户锚点保留', tasks[0].acceptance.mustContain.includes('结论'));
  const done = await until(async () => {
    const s = await req(BASE, 'GET', `/api/session?id=${sid}`);
    return s.data?.results?.length > 0;
  }, 10000);
  ok('任务真跑完有结果', done);
  const final = await req(BASE, 'GET', `/api/session?id=${sid}`);
  ok('放开模拟成员后任务真的通过验收（不是因无人接单而失败）', final.data?.results?.[0]?.accepted === true, JSON.stringify(final.data?.results?.[0]?.reason));
}

console.log('\n[8] 坏 planId / teamId 不静默');
{
  const r = await req(BASE, 'POST', '/api/dispatch', { planId: 'nope', tasks: [{ title: 't', brief: 'b' }] });
  ok('不存在方案 404', r.status === 404);
  ok('field 指向 planId', r.data.field === 'planId');
  const r2 = await req(BASE, 'POST', '/api/dispatch', { planId: 'plan-mine', teamId: 'nope' });
  ok('不存在团队 404', r2.status === 404);
  ok('field 指向 teamId', r2.data.field === 'teamId');
  const r3 = await req(BASE, 'POST', '/api/dispatch', { planId: 'builtin-three-roles' });
  ok('内置无任务模板且没填任务 → 400 不静默', r3.status === 400);
}

console.log('\n[9] 重载后预设还在');
{
  await panel.close();
  const p2 = makeServer();
  const { url: B2 } = await p2.listen(0);
  const r = await req(B2, 'GET', '/api/presets');
  ok('团队重载还在', r.data.teams.some((t) => t.id === 'team-main'));
  ok('自定义方案重载还在', r.data.plans.some((p) => p.id === 'plan-mine'));
  ok('内置方案仍在且未被污染', r.data.plans.find((p) => p.id === 'builtin-three-roles').name === '批·做·查');
  await p2.close();
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
try { rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
process.exit(fail ? 1 : 0);