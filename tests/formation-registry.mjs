#!/usr/bin/env node
/**
 * V2 阶段 1 测试：成员仓库（Agent Registry）与职位系统（Role Registry）。
 * 隔离测试：tmp 目录落盘 + 内存 MockDriver，不碰项目 config、不发真实消息。
 * 跑法：node tests/formation-registry.mjs
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';
import { AgentProfileStore, buildAgentRegistry, AGENT_STATUS } from '../src/formation/agent-registry.mjs';
import { RoleManager, PRESET_ROLES, RoleError } from '../src/formation/role-manager.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

class DownDriver extends MemberBase {
  constructor(id) { super({ id, kind: 'cli', cost: 2, capabilities: { 'file-read': 0.8 } }); }
  async health() { return { ok: false, detail: '连接被拒绝（模拟离线）' }; }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-formation-'));
const ROOT = join(TMP, 'sessions');
const CONFIG_DIR = join(TMP, 'config');

async function call(base, method, path, { body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, data, text };
}

function makePanel({ driverSpecs } = {}) {
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'mock-writer', latencyMs: 50, capabilities: { 'file-write': 0.9 } }), new DownDriver('offline-driver')],
    sessionsRoot: ROOT,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  return createPanelServer({ controller, sessionsRoot: ROOT, configDir: CONFIG_DIR, driverSpecs });
}

const SPECS = [
  { id: 'mock-writer', kind: 'mock', capabilities: { 'file-write': 0.9, text: 0.9 }, enabled: true },
  { id: 'offline-driver', kind: 'cli', capabilities: { 'file-read': 0.8 }, enabled: true },
  { id: 'disabled-driver', kind: 'doubao', capabilities: { 'local-exec': 0.9 }, enabled: false },
];

console.log('\n[1] AgentProfileStore：白名单字段 + 落盘 + 重启可读');
{
  const p = join(CONFIG_DIR, 'agents.json');
  const s1 = new AgentProfileStore(p);
  const saved = s1.set('mock-writer', { displayName: '写作小助手', strengths: '擅长写报告', weaknesses: '不擅长审美', allowedRoles: ['writer', 'writer', 'executor'], capabilities: { hacked: 1 }, status: 'available' });
  ok('displayName 保存', saved.displayName === '写作小助手');
  ok('allowedRoles 去重', JSON.stringify(saved.allowedRoles) === JSON.stringify(['writer', 'executor']));
  ok('非白名单字段（capabilities/status）被忽略', !('capabilities' in saved) && !('status' in saved));
  const s2 = new AgentProfileStore(p);
  ok('新实例（重启）仍能读到', s2.get('mock-writer')?.strengths === '擅长写报告');
  ok('磁盘文件是合法 JSON 且带 version', JSON.parse(readFileSync(p, 'utf8')).version === 1);
  let threw = null;
  try { s2.set('mock-writer', { allowedRoles: 'writer' }); } catch (e) { threw = e; }
  ok('allowedRoles 非数组 → 报错', Boolean(threw) && threw.field === 'allowedRoles');
  const cleared = s2.set('mock-writer', { weaknesses: '' });
  ok('空字符串清除字段', !('weaknesses' in cleared));
}

console.log('\n[2] buildAgentRegistry：真实状态与能力，不编造');
{
  const store = new AgentProfileStore(join(CONFIG_DIR, 'agents.json'));
  const probes = [
    { id: 'mock-writer', ok: true, detail: 'mock 就绪' },
    { id: 'offline-driver', ok: false, detail: '连接被拒绝（模拟离线）' },
  ];
  const last = new Map([['mock-writer', '2026-12-17T06:00:00.000Z']]);
  const agents = buildAgentRegistry({
    driverSpecs: SPECS, probes, profileStore: store, lastConnectedAt: last,
    runtime: { loadOf: (id) => (id === 'mock-writer' ? 3 : 0), inFlightOf: (id) => (id === 'mock-writer' ? 1 : 0) },
  });
  ok('成员数与 collab.json drivers 一致（含已禁用）', agents.length === 3, `实际 ${agents.length}`);
  const m = agents.find((a) => a.id === 'mock-writer');
  ok('在线且在跑 → busy / running', m?.status === AGENT_STATUS.BUSY && m?.workState === 'running', JSON.stringify({ s: m?.status, w: m?.workState }));
  ok('当前负载取自运行时在跑数', m?.currentLoad === 1 && m?.totalAssigned === 3);
  ok('能力原样来自配置（无虚构分数）', JSON.stringify(m?.capabilities) === JSON.stringify({ 'file-write': 0.9, text: 0.9 }));
  ok('文字描述来自 profile', m?.strengths === '擅长写报告' && m?.name === '写作小助手');
  ok('最近连接时间是真实探活时间', m?.lastConnectedAt === '2026-12-17T06:00:00.000Z');
  ok('成功记录不编造（null 占位）', m?.successRecord === null);
  const d = agents.find((a) => a.id === 'offline-driver');
  ok('探活失败 → error（不是在线）', d?.status === AGENT_STATUS.ERROR && /拒绝/.test(d?.healthDetail ?? ''), JSON.stringify({ s: d?.status, h: d?.healthDetail }));
  ok('离线/异常成员不给 idle 工作状态', d?.workState === null, JSON.stringify({ w: d?.workState }));
  const x = agents.find((a) => a.id === 'disabled-driver');
  ok('enabled:false → disabled 且不编工作状态', x?.status === AGENT_STATUS.DISABLED && x?.workState === null);
  ok('disabled 成员没有探活也会列出', x?.id === 'disabled-driver');
}

console.log('\n[3] RoleManager：11 个预设 + 自定义职位持久化');
{
  ok('预设职位 11 个', PRESET_ROLES.length === 11);
  ok('预设 id 唯一', new Set(PRESET_ROLES.map((r) => r.id)).size === 11);
  const rp = join(CONFIG_DIR, 'roles.json');
  const rm1 = new RoleManager(rp);
  ok('初始只含预设', rm1.list().length === 11 && rm1.list().every((r) => r.preset === true));
  const custom = rm1.upsert({
    id: 'data-cleaner', name: '数据清洗员', description: '清洗表格',
    responsibilities: '把脏数据清洗成可分析格式', whenToUse: '输入是脏 CSV 时', whenNotToUse: '无数据输入时',
    requiredCapabilities: ['local-exec', 'file-write'], forbiddenActions: ['不得删除原始数据'],
    permissions: { canWriteFiles: true, canRunCommands: true },
  });
  ok('自定义职位已保存，权限位补齐为布尔', custom.permissions.canWriteFiles === true && custom.permissions.canRunCommands === true && custom.permissions.hasVeto === false);
  ok('预设 id 不可覆盖', (() => { try { rm1.upsert({ ...custom, id: 'tester', name: '假测试员' }); return false; } catch (e) { return e instanceof RoleError && e.status === 409; } })());
  ok('缺「负责什么」被拒', (() => { try { rm1.upsert({ ...custom, id: 'bad-role', responsibilities: '' }); return false; } catch (e) { return e.field === 'responsibilities'; } })());
  ok('缺「什么时候调用」被拒', (() => { try { rm1.upsert({ ...custom, id: 'bad-role2', whenToUse: '' }); return false; } catch (e) { return e.field === 'whenToUse'; } })());
  const rm2 = new RoleManager(rp);
  ok('新实例（重启）加载出自定义职位', rm2.list().length === 12 && rm2.get('data-cleaner')?.name === '数据清洗员');
  let threw = null; try { rm2.remove('tester'); } catch (e) { threw = e; }
  ok('预设职位不可删（403）', threw?.status === 403);
  ok('自定义职位可删', rm2.remove('data-cleaner') === true && new RoleManager(rp).get('data-cleaner') === null);
}

console.log('\n[4] 面板 HTTP：/api/formation/agents 与 /api/formation/roles');
{
  const panel = makePanel({ driverSpecs: SPECS });
  const { url } = await panel.listen(0);
  const list = await call(url, 'GET', '/api/formation/agents');
  ok('GET agents 200', list.status === 200 && list.data?.ok === true);
  ok('列出 3 个真实成员（含禁用）', list.data?.agents?.length === 3);
  const m = list.data?.agents?.find((a) => a.id === 'mock-writer');
  ok('mock-writer 在线且空闲', m?.status === 'connected' && m?.workState === 'idle');
  ok('offline-driver 显示异常离线', list.data?.agents?.find((a) => a.id === 'offline-driver')?.status === 'error');
  ok('disabled-driver 显示已禁用', list.data?.agents?.find((a) => a.id === 'disabled-driver')?.status === 'disabled');

  const prof = await call(url, 'POST', '/api/formation/agents/profile', { body: { id: 'mock-writer', strengths: '写文档快', allowedRoles: ['writer'] } });
  ok('保存 profile 200', prof.status === 200 && prof.data?.profile?.strengths === '写文档快');
  const nope = await call(url, 'POST', '/api/formation/agents/profile', { body: { id: 'ghost', strengths: 'x' } });
  ok('未知成员 → 404', nope.status === 404);
  const test = await call(url, 'POST', '/api/formation/agents/test', { body: { id: 'mock-writer' } });
  ok('真实探活 ok=true', test.status === 200 && test.data?.ok === true && test.data?.status === 'connected');
  const testDown = await call(url, 'POST', '/api/formation/agents/test', { body: { id: 'offline-driver' } });
  ok('离成员探活 ok=false', testDown.data?.ok === false && /拒绝/.test(testDown.data?.detail ?? ''));
  const testBad = await call(url, 'POST', '/api/formation/agents/test', { body: { id: 'ghost' } });
  ok('探活未知成员 → 404', testBad.status === 404);

  const roles = await call(url, 'GET', '/api/formation/roles');
  ok('GET roles 返回 11 个预设', roles.status === 200 && roles.data?.roles?.length === 11);
  const page = await call(url, 'GET', '/formation.html');
  ok('formation.html 页面可访问且含成员/职位区', page.status === 200 && /成员仓库/.test(page.text) && /Role Registry/.test(page.text));
  const created = await call(url, 'POST', '/api/formation/roles', {
    body: { id: 'ui-reviewer', name: '界面审查员', responsibilities: '检查界面可用性与视觉', whenToUse: '有 UI 改动时', permissions: { canReviewOthers: true } },
  });
  ok('POST 新建自定义职位 200', created.status === 200 && created.data?.role?.id === 'ui-reviewer');
  const badRole = await call(url, 'POST', '/api/formation/roles', { body: { id: 'ui-reviewer', name: 'x' } });
  ok('缺必填字段 → 400', badRole.status === 400);
  const presetDel = await call(url, 'DELETE', '/api/formation/roles?id=tester');
  ok('删除预设 → 403', presetDel.status === 403);
  await panel.close();

  // 模拟重启：同一 configDir 新建面板进程
  const panel2 = makePanel({ driverSpecs: SPECS });
  const u2 = await panel2.listen(0);
  const agents2 = await call(u2.url, 'GET', '/api/formation/agents');
  ok('重启后成员 profile 仍在', agents2.data?.agents?.find((a) => a.id === 'mock-writer')?.strengths === '写文档快');
  const roles2 = await call(u2.url, 'GET', '/api/formation/roles');
  ok('重启后自定义职位仍在（12 个）', roles2.data?.roles?.length === 12 && roles2.data.roles.some((r) => r.id === 'ui-reviewer'));
  const del = await call(u2.url, 'DELETE', '/api/formation/roles?id=ui-reviewer');
  ok('删除自定义职位 200', del.status === 200 && del.data?.ok === true);
  await panel2.close();
}

console.log('\n[5] 真实 collab.json：成员 ID 与能力不被改写（只读核对）');
{
  const realConfigUrl = new URL('../config/collab.json', import.meta.url);
  if (existsSync(realConfigUrl)) {
    const rawText = readFileSync(realConfigUrl, 'utf8');
    const raw = JSON.parse(rawText);
    const agents = buildAgentRegistry({ driverSpecs: raw.drivers, probes: [] });
    ok('成员 ID 与 collab.json 完全一致', JSON.stringify(agents.map((a) => a.id)) === JSON.stringify(raw.drivers.map((d) => d.id)));
    ok('未探活时一律 offline/disabled，不冒充在线', agents.every((a) => a.status === (a.enabled ? 'offline' : 'disabled')));
    ok('能力逐字段与配置一致', agents.every((a, i) => JSON.stringify(a.capabilities) === JSON.stringify(raw.drivers[i].capabilities ?? {})));
  } else {
    console.log('  - 跳过：当前仓库无 config/collab.json（脱敏发布库）');
  }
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