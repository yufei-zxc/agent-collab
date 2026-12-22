#!/usr/bin/env node
/**
 * 面板运维接口：成员熔断、就绪门槛、派单自动生成进度。
 *
 * 只测会真出错的地方：
 *  - 手动熔断之后派单真的不会再选这个成员，解除之后恢复；
 *  - 门槛：探活类跟着成员状态走，人工确认类跟着确认记录走，并且重启后还在；
 *  - 派单不用跑推送脚本，进度批次会自己生成并随任务事件变化。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { CollabController, createSessionDir } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(60);
  }
  return false;
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-ops-'));
const ROOT = join(TMP, 'sessions');
const PRESETS = join(TMP, 'config', 'presets.json');

/** 会写真产物的假成员。 */
class FakeWriter extends MemberBase {
  constructor({ id, cost = 3, latencyMs = 80, writes = true }) {
    super({ id, kind: 'cli', cost, capabilities: { 'file-write': 1 } });
    this.latencyMs = latencyMs;
    this.writes = writes;
  }
  async health() { return { ok: true, detail: '就绪' }; }
  async assign(task) { return { taskId: task.taskId, startedAt: Date.now(), outputPath: task.outputPath }; }
  async readResult(h) {
    if (Date.now() - h.startedAt < this.latencyMs) return { status: 'running' };
    if (this.writes) writeFileSync(h.outputPath, '# 产物\n内容\n', 'utf8');
    return { status: 'done' };
  }
  async abort() { return { ok: true }; }
}

function makeServer({ drivers, presetsPath = PRESETS } = {}) {
  const controller = new CollabController({
    drivers: drivers ?? [new MockDriver({ id: 'mock-writer', latencyMs: 60 }), new FakeWriter({ id: 'fake-a', cost: 2 }), new FakeWriter({ id: 'fake-b', cost: 3 })],
    sessionsRoot: ROOT,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  return createPanelServer({ controller, sessionsRoot: ROOT, presetsPath });
}

async function call(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, data, text };
}

const TASK = { title: '写要点', brief: '把结论写成要点清单。', acceptance: { minBytes: 5 } };

async function driverOf(base, sessionId) {
  let id = null;
  await until(async () => {
    const s = await call(base, 'GET', `/api/session?id=${sessionId}`);
    id = s.data?.results?.[0]?.driverId ?? null;
    return id !== null;
  });
  return id;
}

/** 等上一单真正跑完：只等 driverId 会在任务仍占着成员时就做下一次熔断/解除，路由会因「忙」改派。 */
async function settle(base, sessionId) {
  await until(async () => {
    const s = await call(base, 'GET', `/api/session?id=${sessionId}`);
    const r = s.data?.results?.[0];
    return Boolean(r) && !['running', 'pending'].includes(r.status);
  }, 15000);
}

// ---------------------------------------------------------------- [0] 会话 ID
console.log('\n[0] 同一秒连续派单不会共用会话目录');
{
  const a = createSessionDir(ROOT, 'same-second');
  const b = createSessionDir(ROOT, 'same-second', { create: false });
  ok('第二次派单拿到不同 sessionId', a.id !== b.id, `${a.id} / ${b.id}`);
}

// ---------------------------------------------------------------- [1] 手动熔断
console.log('\n[1] 手动熔断：熔断后不派给它，解除后恢复');
{
  const panel = makeServer();
  const { url } = await panel.listen(0);

  const first = await call(url, 'POST', '/api/dispatch', { objective: '熔断前', tasks: [TASK] });
  ok('熔断前派给成本更低的 fake-a', await driverOf(url, first.data.sessionId) === 'fake-a');
  await settle(url, first.data.sessionId);

  const trip = await call(url, 'POST', '/api/drivers/circuit', { driverId: 'fake-a', action: 'trip', reason: '积分不足', by: '测试' });
  ok('trip 返回 200 且状态为手动熔断', trip.status === 200 && trip.data?.circuit?.tripped === true && trip.data?.circuit?.manual === true, trip.text.slice(0, 120));
  ok('熔断原因带「手动熔断」', String(trip.data?.circuit?.reason).includes('手动熔断：积分不足'), String(trip.data?.circuit?.reason));
  ok('熔断带到期时间', typeof trip.data?.circuit?.expiresAt === 'string');

  const drivers = await call(url, 'GET', '/api/drivers');
  const a = drivers.data.drivers.find((d) => d.id === 'fake-a');
  const b = drivers.data.drivers.find((d) => d.id === 'fake-b');
  ok('/api/drivers 里能看到熔断状态', a?.circuit?.tripped === true && b?.circuit?.tripped === false, JSON.stringify([a?.circuit, b?.circuit]));

  const second = await call(url, 'POST', '/api/dispatch', { objective: '熔断后', tasks: [TASK] });
  ok('熔断后改派给 fake-b', await driverOf(url, second.data.sessionId) === 'fake-b');
  await settle(url, second.data.sessionId);
  const detail = await call(url, 'GET', `/api/session?id=${second.data.sessionId}`);
  const rejected = detail.data?.results?.[0]?.routing?.rejected ?? [];
  ok('被熔断的成员出现在淘汰原因里', rejected.some((r) => r.driverId === 'fake-a' && /已熔断/.test(r.reason)), JSON.stringify(rejected));

  const reset = await call(url, 'POST', '/api/drivers/circuit', { driverId: 'fake-a', action: 'reset' });
  ok('reset 返回 200 且不再熔断', reset.status === 200 && reset.data?.circuit?.tripped === false, reset.text.slice(0, 120));
  const third = await call(url, 'POST', '/api/dispatch', { objective: '解除后', tasks: [TASK] });
  ok('解除后恢复派给 fake-a', await driverOf(url, third.data.sessionId) === 'fake-a');

  const badAction = await call(url, 'POST', '/api/drivers/circuit', { driverId: 'fake-a', action: 'nuke' });
  ok('动作写错 → 400，不会默认成熔断', badAction.status === 400 && badAction.data?.field === 'action', `实际 ${badAction.status}`);
  const afterBad = (await call(url, 'GET', '/api/drivers')).data.drivers.find((d) => d.id === 'fake-a');
  ok('动作写错后成员没有被熔断', afterBad?.circuit?.tripped === false, JSON.stringify(afterBad?.circuit));
  const unknown = await call(url, 'POST', '/api/drivers/circuit', { driverId: 'no-such', action: 'trip' });
  ok('不存在的成员 → 400', unknown.status === 400 && unknown.data?.field === 'driverId', `实际 ${unknown.status}`);
  await panel.close();
}

// ---------------------------------------------------------------- [2] 就绪门槛
console.log('\n[2] 就绪门槛：探活类看成员，人工确认类看记录，重启后还在');
{
  const panel = makeServer();
  const { url } = await panel.listen(0);
  const plan = {
    id: 'plan-gates', name: '门槛方案',
    roles: { execute: { driverId: 'fake-a' }, review: { driverId: 'fake-b' } },
    gates: [
      { id: 'g-health', label: '假成员可用', kind: 'health', driverId: 'fake-a' },
      { id: 'g-manual', label: '积分充足', kind: 'manual', driverId: 'fake-a', how: '系统查不出来，需要人工确认' },
      { id: 'g-gone', label: '成员不存在', kind: 'health', driverId: 'no-such' },
    ],
    tasks: [{ title: '模板任务', brief: '按契约完成' }],
  };
  const saved = await call(url, 'POST', '/api/plans', plan);
  ok('方案保存成功', saved.status === 200, saved.text.slice(0, 120));

  const preview = await call(url, 'GET', '/api/plan-preview?id=plan-gates');
  const gates = preview.data?.gates ?? [];
  ok('预览返回三条门槛的状态', gates.length === 3, JSON.stringify(gates.map((g) => [g.id, g.ok])));
  const health = gates.find((g) => g.id === 'g-health');
  const manual = gates.find((g) => g.id === 'g-manual');
  const gone = gates.find((g) => g.id === 'g-gone');
  ok('探活类：成员可用 → 通过', health?.ok === true && health?.kind === 'health', JSON.stringify(health));
  ok('人工确认类：没确认 → 未通过', manual?.ok === false && /等待人工确认/.test(manual?.detail), JSON.stringify(manual));
  ok('探活类：成员不存在 → 未通过', gone?.ok === false, JSON.stringify(gone));

  const confirm = await call(url, 'POST', '/api/gates/confirm', { planId: 'plan-gates', gateId: 'g-manual', by: '哥哥' });
  ok('确认返回 200 并记下确认人', confirm.status === 200 && confirm.data?.confirm?.by === '哥哥' && typeof confirm.data?.confirm?.at === 'string', confirm.text.slice(0, 120));
  const after = await call(url, 'GET', '/api/plan-preview?id=plan-gates');
  const manual2 = after.data.gates.find((g) => g.id === 'g-manual');
  ok('确认后人工确认类通过', manual2?.ok === true && manual2?.confirmedBy === '哥哥', JSON.stringify(manual2));
  const presets = await call(url, 'GET', '/api/presets');
  ok('/api/presets 带确认记录', presets.data?.gateConfirms?.['plan-gates']?.['g-manual']?.by === '哥哥', JSON.stringify(presets.data?.gateConfirms));

  const badGate = await call(url, 'POST', '/api/gates/confirm', { planId: 'plan-gates', gateId: 'nope', by: 'x' });
  ok('确认不存在的门槛 → 400', badGate.status === 400 && badGate.data?.field === 'gateId', `实际 ${badGate.status}`);
  const badPlan = await call(url, 'POST', '/api/gates/confirm', { planId: 'nope', gateId: 'g-manual', by: 'x' });
  ok('确认不存在的方案 → 400', badPlan.status === 400 && badPlan.data?.field === 'planId', `实际 ${badPlan.status}`);
  await panel.close();

  ok('确认记录已落盘', JSON.parse(readFileSync(PRESETS, 'utf8')).gateConfirms?.['plan-gates']?.['g-manual']?.by === '哥哥');
  const restarted = makeServer();
  const u2 = await restarted.listen(0);
  const persisted = await call(u2.url, 'GET', '/api/plan-preview?id=plan-gates');
  ok('面板重启后确认记录还在', persisted.data?.gates?.find((g) => g.id === 'g-manual')?.ok === true, JSON.stringify(persisted.data?.gates));

  const un = await call(u2.url, 'DELETE', '/api/gates/confirm?planId=plan-gates&gateId=g-manual');
  ok('取消确认返回 200', un.status === 200, un.text.slice(0, 120));
  const cleared = await call(u2.url, 'GET', '/api/plan-preview?id=plan-gates');
  ok('取消后门槛回到未通过', cleared.data?.gates?.find((g) => g.id === 'g-manual')?.ok === false, JSON.stringify(cleared.data?.gates?.find((g) => g.id === 'g-manual')));
  await restarted.close();
}

// ---------------------------------------------------------------- [3] 派单自动生成进度
console.log('\n[3] 派单自动生成进度批次，状态随任务事件变化');
{
  const panel = makeServer({ drivers: [new FakeWriter({ id: 'fake-a', cost: 2, latencyMs: 500 }), new FakeWriter({ id: 'fake-b', cost: 3, latencyMs: 80, writes: false })] });
  const { url } = await panel.listen(0);
  const d = await call(url, 'POST', '/api/dispatch', {
    objective: '自动进度夹具', tasks: [TASK, { ...TASK, title: '不会通过的任务', requiredCapabilities: ['nothing-has-this'] }],
  });
  const id = d.data.sessionId;
  const now = await call(url, 'GET', '/api/agent-tasks');
  const run = now.data?.current;
  ok('派单后立刻有批次，id 为 dispatch-<会话号>', run?.id === `dispatch-${id}`, JSON.stringify(run?.id));
  ok('批次标题是派单目标', run?.title === '自动进度夹具', String(run?.title));
  ok('一条任务对应一项，派单返回时都还没做完', run?.tasks?.length === 2 && run.tasks.every((t) => ['pending', 'in_progress'].includes(t.status)), JSON.stringify(run?.tasks?.map((t) => t.status)));

  ok('任务分派后变成进行中', await until(async () => {
    const cur = (await call(url, 'GET', '/api/agent-tasks')).data?.current;
    return cur?.id === `dispatch-${id}` && cur.tasks.some((t) => t.status === 'in_progress');
  }));
  ok('整单跑完后进度更新完毕', await until(async () => {
    const cur = (await call(url, 'GET', '/api/agent-tasks')).data?.current;
    return cur?.id === `dispatch-${id}` && cur.tasks.every((t) => t.status !== 'pending' && t.status !== 'in_progress');
  }));
  const final = (await call(url, 'GET', '/api/agent-tasks')).data.current;
  const byTitle = Object.fromEntries(final.tasks.map((t) => [t.subject, t]));
  ok('通过的任务记为已完成', byTitle['写要点']?.status === 'completed' && byTitle['写要点']?.detail === '验收通过', JSON.stringify(byTitle['写要点']));
  ok('无人能接的任务记为受阻并写明原因', byTitle['不会通过的任务']?.status === 'blocked' && /无人接单/.test(byTitle['不会通过的任务']?.detail), JSON.stringify(byTitle['不会通过的任务']));
  ok('进度条按完成的任务计算', final.progress?.percent === 50, JSON.stringify(final.progress));
  await panel.close();
}

try {
  rmSync(TMP, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
} catch (error) {
  // Windows 上临时目录可能被刚关闭的面板进程短暂占用；清理失败不影响测试结论
  console.log(`  ! 临时目录清理失败（不影响结论）：${error.code ?? error.message}`);
}
console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
