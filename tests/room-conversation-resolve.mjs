#!/usr/bin/env node
/**
 * 多账号会话归属解析验收（resolveRoomConversation）。
 *
 * 只测会真出错的地方：
 *  - 绑定会话还在当前登录账号里 → 用它，accountKey 取当前账号；
 *  - 切到别的账号（绑定会话不在）→ 复用当前账号一条可见会话，不新开；
 *  - 跳过 revoked 会话；
 *  - 探活失败/超时/驱动不支持 → 退回绑定值，不抛错、不阻断建房；
 *  - 假驱动绝不打真实网络/GUI。
 */
import { resolveRoomConversation } from '../src/room/index.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)} ≠ 期望 ${JSON.stringify(expected)}`);
}

// 假驱动：可配置当前账号 + 可见会话 + 行为（正常/抛错/挂起）
function fakeDriver({ accountKey, conversations = [], mode = 'ok', delayMs = 0 }) {
  return {
    id: 'workbuddy-ui',
    async listConversations() {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (mode === 'throw') throw new Error('CDP 连接断了');
      if (mode === 'hang') await new Promise(() => {}); // 永不 resolve，靠超时兜底
      if (mode === 'not-ok') return { ok: false, error: '读不到会话' };
      return { ok: true, accountKey, conversations };
    },
  };
}

const LIVE = 'workbuddy:aaaa-1111';
const OTHER = 'workbuddy:bbbb-2222';

console.log('\n[1] 绑定会话在当前账号里 → 用它 + 当前账号 key');
{
  const driver = fakeDriver({ accountKey: LIVE, conversations: [{ conversationId: 'conv-bound' }, { conversationId: 'conv-other' }] });
  const r = await resolveRoomConversation({ driver, wantedConversationId: 'conv-bound', bindingAccountKey: LIVE });
  eq('conversationId 用绑定会话', r.conversationId, 'conv-bound');
  eq('accountKey 取当前账号', r.accountKey, LIVE);
  eq('source=bound-in-live', r.source, 'bound-in-live');
}

console.log('\n[2] 切到别的账号（绑定会话不在）→ 复用当前账号可见会话');
{
  const driver = fakeDriver({ accountKey: OTHER, conversations: [{ conversationId: 'conv-in-other' }] });
  const r = await resolveRoomConversation({ driver, wantedConversationId: 'conv-bound', bindingAccountKey: LIVE });
  eq('conversationId 复用当前账号会话', r.conversationId, 'conv-in-other');
  eq('accountKey 取当前账号（不是绑定的旧账号）', r.accountKey, OTHER);
  eq('source=live-reuse', r.source, 'live-reuse');
  ok('accountKey 不等于旧绑定账号', r.accountKey !== LIVE);
}

console.log('\n[3] 跳过 revoked，复用第一条未失效会话');
{
  const driver = fakeDriver({ accountKey: OTHER, conversations: [{ conversationId: 'conv-dead', status: 'revoked' }, { conversationId: 'conv-live', status: 'active' }] });
  const r = await resolveRoomConversation({ driver, wantedConversationId: 'conv-bound', bindingAccountKey: LIVE });
  eq('跳过 revoked 用 active', r.conversationId, 'conv-live');
}

console.log('\n[4] 当前账号没有任何可见会话 → 退回 wanted/fallback，accountKey 仍取当前账号');
{
  const driver = fakeDriver({ accountKey: OTHER, conversations: [] });
  const r = await resolveRoomConversation({ driver, wantedConversationId: 'conv-bound', bindingAccountKey: LIVE, fallbackConversationId: 'conv-fb' });
  eq('无可见会话退回 wanted', r.conversationId, 'conv-bound');
  eq('accountKey 仍取当前账号', r.accountKey, OTHER);
}

console.log('\n[5] 探活抛错 → 退回绑定值，不抛错');
{
  const driver = fakeDriver({ accountKey: LIVE, mode: 'throw' });
  const r = await resolveRoomConversation({ driver, wantedConversationId: 'conv-bound', bindingAccountKey: LIVE });
  eq('conversationId 退回绑定', r.conversationId, 'conv-bound');
  eq('accountKey 退回绑定账号', r.accountKey, LIVE);
  eq('source=binding-fallback', r.source, 'binding-fallback');
}

console.log('\n[6] 探活返回 not-ok → 退回绑定值');
{
  const driver = fakeDriver({ accountKey: LIVE, mode: 'not-ok' });
  const r = await resolveRoomConversation({ driver, wantedConversationId: 'conv-bound', bindingAccountKey: LIVE });
  eq('source=binding-fallback', r.source, 'binding-fallback');
  eq('accountKey 退回绑定', r.accountKey, LIVE);
}

console.log('\n[7] 探活挂起 → 超时兜底退回绑定值（不卡建房）');
{
  const driver = fakeDriver({ accountKey: LIVE, mode: 'hang' });
  const t0 = Date.now();
  const r = await resolveRoomConversation({ driver, wantedConversationId: 'conv-bound', bindingAccountKey: LIVE, probeTimeoutMs: 120 });
  const elapsed = Date.now() - t0;
  eq('source=binding-fallback', r.source, 'binding-fallback');
  ok('在超时附近返回（<1s）', elapsed < 1000, `elapsed=${elapsed}ms`);
}

console.log('\n[8] 驱动不支持 listConversations → 退回绑定值');
{
  const r = await resolveRoomConversation({ driver: { id: 'doubao' }, wantedConversationId: 'conv-x', bindingAccountKey: null, fallbackConversationId: 'conv-fb' });
  eq('conversationId 用 wanted', r.conversationId, 'conv-x');
  eq('accountKey 缺省为 null（派单层退回 driverId）', r.accountKey, null);
  eq('source=binding-fallback', r.source, 'binding-fallback');
}

console.log('\n[9] 无 driver 无 wanted → 用 fallback');
{
  const r = await resolveRoomConversation({ driver: null, wantedConversationId: null, fallbackConversationId: 'conv-fb' });
  eq('conversationId 用 fallback', r.conversationId, 'conv-fb');
  eq('accountKey null', r.accountKey, null);
}

console.log(`\n${fail === 0 ? 'PASS 全部通过' : 'FAIL 有失败'}：${pass} 项通过，${fail} 项失败`);
if (fail) console.log(failures.map((f) => `  - ${f}`).join('\n'));
process.exit(fail ? 1 : 0);