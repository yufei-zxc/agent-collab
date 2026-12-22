#!/usr/bin/env node
/**
 * 「额度未核」不能被当成绿灯（v10）。
 *
 * 用户原话：「积分空了照样亮绿灯，非要派完一单才发现失败。」
 * 这条测试钉的是路由那一半：连得上但额度读不到的成员，availability 必须低于
 * 已确认可用的成员，同时不能被降成 0（降权不是禁用）。
 */
import { rankCandidates } from '../src/controller/router.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const task = { taskId: 't1', requiredCapabilities: [{ id: 'doc-gen', minLevel: 0.5 }] };
const mk = (id, cost = 1) => ({
  id, kind: 'workbuddy', cost,
  capabilities: { 'doc-gen': 1, 'local-exec': 1 },
});

console.log('\n[1] 同能力同成本：已确认可用的排在额度未核之前');
{
  const r = rankCandidates({
    task,
    drivers: [mk('wb-unknown'), mk('wb-known')],
    healthOf: (id) => (id === 'wb-unknown'
      ? { ok: true, detail: 'WorkBuddy 可驱动', creditProbe: 'ui-menu-only' }
      : { ok: true, detail: '可驱动', creditProbe: 'none' }),
  });
  const byId = Object.fromEntries(r.ranked.map((c) => [c.driverId, c]));
  ok('两个都在候选里（未因未核被淘汰）', r.ranked.length === 2);
  ok('未核的 availability 更低',
    byId['wb-unknown'].availability < byId['wb-known'].availability,
    `${byId['wb-unknown'].availability} vs ${byId['wb-known'].availability}`);
  ok('降权系数是 0.6 而不是 0', Math.abs(byId['wb-unknown'].availability - 0.6) < 1e-9,
    String(byId['wb-unknown'].availability));
  ok('选中了已确认可用的那个', r.picked.driver.id === 'wb-known');
}

console.log('\n[2] 只有额度未核的成员能接：仍然派得出去');
{
  const r = rankCandidates({
    task,
    drivers: [mk('wb-only')],
    healthOf: () => ({ ok: true, creditProbe: 'ui-menu-only' }),
  });
  ok('没被拒绝', r.picked?.driver?.id === 'wb-only', JSON.stringify(r.rejected));
  ok('availability 仍大于 0', r.ranked[0].availability > 0);
}

console.log('\n[3] 探活失败仍然硬淘汰（额度降权不能盖过「连不上」）');
{
  const r = rankCandidates({
    task,
    drivers: [mk('wb-dead')],
    healthOf: () => ({ ok: false, detail: '页面未响应', creditProbe: 'ui-menu-only' }),
  });
  ok('picked 为空', r.picked === null);
  ok('拒绝原因写的是探活失败',
    /探活失败/.test(r.rejected?.[0]?.reason ?? ''), JSON.stringify(r.rejected));
}

console.log('\n[4] 未探活（0.75）比额度未核（0.6）更轻：至少没被证明「有钱读不到」');
{
  const r = rankCandidates({
    task,
    drivers: [mk('wb-unprobed'), mk('wb-unknown')],
    healthOf: (id) => (id === 'wb-unknown' ? { ok: true, creditProbe: 'ui-menu-only' } : null),
  });
  const byId = Object.fromEntries(r.ranked.map((c) => [c.driverId, c]));
  ok('未探活 0.75 · 未核 0.6', byId['wb-unprobed'].availability > byId['wb-unknown'].availability,
    `${byId['wb-unprobed'].availability} vs ${byId['wb-unknown'].availability}`);
}

console.log(`\nPASS ${fail === 0 ? '全部通过' : '有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) { console.log('失败项：' + failures.join('、')); process.exit(1); }
