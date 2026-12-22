#!/usr/bin/env node
/**
 * 失败熔断验收。
 *
 * 要证明的不是「函数能调用」，而是：
 *  1. 额度类失败才熔断，其它失败不影响路由；
 *  2. 熔断期内路由**真的**不再选中它，且 rejected 里写明「已熔断」；
 *  3. 冷却到期自动解除，不需要重启；
 *  4. 状态能从 probeDrivers（/api/drivers 的数据源）看到；
 *  5. 全程只改内存：不写 config/collab.json。
 */
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CircuitBreaker, resolveCooldownMs, DEFAULT_COOLDOWN_MS, CREDIT_FAILURE_RE } from '../src/controller/circuitBreaker.mjs';
import { rankCandidates } from '../src/controller/router.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { Notifier } from '../src/notify/channels.mjs';

let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const TMP = mkdtempSync(join(tmpdir(), 'circuit-'));

console.log('\n[1] 模式匹配与冷却解析');
for (const s of ['积分不足', '额度已用尽', 'Credits exhausted', 'INSUFFICIENT balance', 'quota exceeded']) {
  ok(`命中：${s}`, CREDIT_FAILURE_RE.test(s));
}
for (const s of ['验收不通过：字节数不足', '网络超时', '产物缺失', '']) {
  ok(`不命中：${s || '(空)'}`, !CREDIT_FAILURE_RE.test(s));
}
ok('默认冷却 30 分钟', DEFAULT_COOLDOWN_MS === 1800000, String(DEFAULT_COOLDOWN_MS));
ok('显式入参优先', resolveCooldownMs(5000, {}) === 5000);
ok('环境变量可配', resolveCooldownMs(undefined, { AGENT_COLLAB_CIRCUIT_COOLDOWN_MS: '60000' }) === 60000);
ok('非法值回落默认', resolveCooldownMs(-1, {}) === DEFAULT_COOLDOWN_MS);
ok('0 回落默认（避免熔断成摆设）', resolveCooldownMs(0, {}) === DEFAULT_COOLDOWN_MS);
ok('NaN 回落默认', resolveCooldownMs('abc', {}) === DEFAULT_COOLDOWN_MS);

console.log('\n[2] 熔断状态机（用假时钟，不真等 30 分钟）');
{
  let t = 1_000_000;
  const cb = new CircuitBreaker({ cooldownMs: 60000, now: () => t });
  ok('初始未熔断', !cb.isTripped('wb'));
  const r = cb.noteFailure('wb', '积分不足，请充值');
  ok('额度失败触发熔断', r.tripped === true);
  ok('isTripped 为真', cb.isTripped('wb'));
  ok('describe 带 tripped/reason/expiresAt', cb.describe('wb').tripped === true && !!cb.describe('wb').expiresAt);
  ok('未熔断成员 describe 恒有字段', cb.describe('other').tripped === false);
  const nonCredit = cb.noteFailure('other', '网络超时');
  ok('非额度失败不熔断', nonCredit.tripped === false && !cb.isTripped('other'));
  t += 59_000;
  ok('冷却未到仍熔断', cb.isTripped('wb'));
  t += 2_000;
  ok('冷却到期自动解除（无需重启）', !cb.isTripped('wb'));
  ok('到期后 describe 回到 false', cb.describe('wb').tripped === false);
  ok('list 到期后为空', cb.list().length === 0);
}
{
  let t = 0;
  const cb = new CircuitBreaker({ cooldownMs: 60000, now: () => t });
  cb.noteFailure('wb', 'quota exceeded');
  t += 1000;
  cb.noteFailure('wb', 'quota exceeded again');
  ok('重复失败累加 hits', cb.stateOf('wb').hits === 2, String(cb.stateOf('wb').hits));
  ok('重复失败刷新到期时间', cb.stateOf('wb').remainingMs === 60000, String(cb.stateOf('wb').remainingMs));
  cb.noteSuccess('wb');
  ok('成功一次即解除', !cb.isTripped('wb'));
  cb.noteFailure('wb', '积分不足');
  cb.reset('wb');
  ok('手动 reset 生效', !cb.isTripped('wb'));
}
{
  let t = 0;
  const cb = new CircuitBreaker({ cooldownMs: 60000, now: () => t });
  const s = cb.trip('wb', '积分不足');
  ok('手动熔断立即生效并标记为手动', s?.tripped === true && s.manual === true);
  ok('手动熔断原因带前缀', s.reason === '手动熔断：积分不足', s.reason);
  const blank = cb.trip('wb2', '');
  ok('没填原因也有说明', blank?.reason === '手动熔断：未填写原因', blank?.reason);
  cb.noteSuccess('wb');
  ok('熔断前就在跑的任务跑成功，不会解除手动熔断', cb.isTripped('wb'));
  t += 59_000;
  ok('手动熔断冷却未到仍在', cb.isTripped('wb'));
  t += 2_000;
  ok('手动熔断到期自动解除', !cb.isTripped('wb'));
  cb.trip('wb', 'again');
  cb.reset('wb');
  ok('手动熔断可以手动解除', !cb.isTripped('wb'));
  ok('成员 id 为空时不熔断，返回 null', cb.trip('', 'x') === null && !cb.isTripped(''));
}

console.log('\n[3] 路由硬约束：熔断期内不得选中');
{
  const drivers = [
    { id: 'wb', kind: 'workbuddy', cost: 1, capabilities: { 'doc-gen': 0.9 } },
    { id: 'db', kind: 'doubao', cost: 3, capabilities: { 'doc-gen': 0.5 } },
  ];
  const task = { requiredCapabilities: ['doc-gen'] };
  const base = { task, drivers, healthOf: () => ({ ok: true }) };
  const before = rankCandidates(base);
  ok('熔断前选能力更强的 wb', before.picked?.driver.id === 'wb', before.picked?.driver.id);
  const circuit = { wb: { tripped: true, reason: '积分不足', remainingMs: 1_700_000 } };
  const after = rankCandidates({ ...base, circuitOf: (id) => circuit[id] ?? null });
  ok('熔断后改选 db', after.picked?.driver.id === 'db', after.picked?.driver.id);
  const rej = after.rejected.find((r) => r.driverId === 'wb');
  ok('wb 进 rejected', Boolean(rej));
  ok('淘汰原因写明「已熔断」', /已熔断/.test(rej?.reason ?? ''), rej?.reason);
  ok('原因带剩余冷却分钟', /分钟/.test(rej?.reason ?? ''), rej?.reason);
  ok('熔断者不进 ranked（不参与打分）', !after.ranked.some((r) => r.driverId === 'wb'));
  const allTripped = rankCandidates({ ...base, circuitOf: () => ({ tripped: true, reason: 'quota', remainingMs: 1000 }) });
  ok('全员熔断时 picked 为 null', allTripped.picked === null);
  ok('全员熔断时理由都是已熔断', allTripped.rejected.every((r) => /已熔断/.test(r.reason)));
}

console.log('\n[4] 端到端：真 CollabController 失败后自动换人');
{
  const dir = join(TMP, 'e2e');
  // 一个「必然因额度失败」的成员 + 一个正常 mock 成员
  const broke = {
    id: 'broke-wb', kind: 'workbuddy', cost: 1,
    capabilities: { 'file-write': 0.95 },
    async health() { return { ok: true, detail: '端口通、输入框在' }; },   // 探活永远 ok —— 正是问题所在
    async assign() { throw new Error('积分不足，请充值后重试'); },
    async readResult() { return { status: 'failed', message: '积分不足' }; },
    async abort() {},
  };
  const good = new MockDriver({ id: 'good-mock', latencyMs: 1 });
  good.capabilities = { 'file-write': 0.9 };
  const events = [];
  const ctl = new CollabController({
    drivers: [broke, good],
    sessionsRoot: dir,
    notifier: new Notifier({ channels: [{ type: 'json', path: join(dir, 'outbox.jsonl') }], outboxPath: join(dir, 'outbox.jsonl') }),
    onEvent: (e) => events.push(e),
    routePolicy: { circuitCooldownMs: 60000 },
  });
  const mkTask = (id) => ({
    taskId: id, title: '写点东西', brief: '生成要点清单', requiredCapabilities: ['file-write'],
    permissionNeeded: 'write', acceptance: { minBytes: 1 },
  });

  const preview0 = ctl.previewRoute(mkTask('t0'));
  ok('第一次预览仍选 broke-wb（探活看不出额度）', preview0.picked?.driver.id === 'broke-wb', preview0.picked?.driver.id);

  const r1 = await ctl.run({ objective: '熔断验收', sessionLabel: 'c1', skipDiscussion: true, tasks: [mkTask('t1')] });
  ok('第一单落到 broke-wb 并失败', r1.results?.[0]?.driverId === 'broke-wb' && r1.results[0].accepted === false,
    JSON.stringify(r1.results?.[0]?.reason));
  ok('失败后 broke-wb 已熔断', ctl.circuit.isTripped('broke-wb'));
  ok('发出了 driver.circuit-tripped 事件', events.some((e) => e.type === 'driver.circuit-tripped'));

  const preview1 = ctl.previewRoute(mkTask('t2'));
  ok('熔断后预览不再选 broke-wb', preview1.picked?.driver.id !== 'broke-wb', preview1.picked?.driver.id);
  ok('预览 rejected 写明已熔断', preview1.rejected.some((r) => r.driverId === 'broke-wb' && /已熔断/.test(r.reason)),
    JSON.stringify(preview1.rejected));

  const r2 = await ctl.run({ objective: '熔断验收第二单', sessionLabel: 'c2', skipDiscussion: true, tasks: [mkTask('t2')] });
  ok('第二单自动改派 good-mock', r2.results?.[0]?.driverId === 'good-mock', r2.results?.[0]?.driverId);
  ok('第二单成功', r2.results?.[0]?.accepted === true, JSON.stringify(r2.results?.[0]?.reason));

  const probes = await ctl.probeDrivers();
  const p = probes.find((x) => x.id === 'broke-wb');
  ok('/api/drivers 数据源含 circuit 字段', p && typeof p.circuit === 'object', JSON.stringify(p?.circuit));
  ok('circuit.tripped 为真', p?.circuit?.tripped === true);
  ok('探活仍报 ok（证明熔断与探活是两回事）', p?.ok === true, String(p?.ok));
  ok('circuit 带到期时间', Boolean(p?.circuit?.expiresAt));
  const pg = probes.find((x) => x.id === 'good-mock');
  ok('正常成员 circuit.tripped 为 false', pg?.circuit?.tripped === false);

  ctl.circuit.reset('broke-wb');
  ok('解除后预览重新可选 broke-wb', ctl.previewRoute(mkTask('t3')).picked?.driver.id === 'broke-wb');
}

console.log('\n[5] 只改内存：不写 config、不做持久化禁用');
{
  const cfgDir = join(TMP, 'cfg');
  const cfgPath = join(cfgDir, 'collab.json');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(cfgDir, { recursive: true });
  const original = JSON.stringify({ version: 1, drivers: [{ id: 'broke-wb', enabled: true }] }, null, 2);
  writeFileSync(cfgPath, original, 'utf8');
  const cb = new CircuitBreaker({ cooldownMs: 1000 });
  cb.noteFailure('broke-wb', 'credits insufficient');
  ok('熔断后 config/collab.json 内容未变', readFileSync(cfgPath, 'utf8') === original);
  const src = readFileSync(new URL('../src/controller/circuitBreaker.mjs', import.meta.url), 'utf8');
  // 只看代码，不看注释：文件头的说明里本来就写了「不写 config/collab.json」这几个字。
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  ok('熔断模块不含任何写盘 API', !/writeFileSync|writeFile|appendFile|mkdirSync|renameSync/.test(code));
  ok('熔断模块不引用 config 路径', !/collab\.json|config\//.test(code));
  const fresh = new CircuitBreaker({ cooldownMs: 1000 });
  ok('新实例（等价进程重启）无残留熔断', !fresh.isTripped('broke-wb'));
  ok('sessions 目录未被本测试删除', existsSync(TMP));
}

rmSync(TMP, { recursive: true, force: true });
console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：${failures.join(' / ')}`);
  console.log(`通过 ${pass} 项`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
process.exit(0);