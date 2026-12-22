/**
 * 会议派单的会话归属解析（多账号）。
 *
 * WorkBuddy 这类成员本机登录着多个账号，「当前账号」由 GUI 地址栏的 accountSnapshot
 * 决定，随时可能切走。绑定里存的 (accountKey, conversationId) 只对绑定那一刻的账号有效；
 * 切到别的账号后，那条会话根本不在新账号的侧栏里，硬派必然报「绑定会话打不开」。
 *
 * 策略（用户选定 A：自动跟随当前登录账号）：
 *  - 建房时探活驱动的当前账号 + 它的可见会话；
 *  - 绑定的会话还在当前账号里 → 用它，accountKey 取当前账号；
 *  - 不在 → 复用当前账号里一条可见会话（不新开对话），accountKey 取当前账号；
 *  - 探活失败/超时/驱动不支持 → 退回绑定值（旧行为），不阻断建房。
 *
 * 纯函数 + 注入驱动，便于离线测试；不碰真实网络/GUI。
 */

/** 给 promise 加墙钟上限；超时返回 null（让调用方走兜底），不抛错。 */
async function withTimeout(promise, ms) {
  if (!(ms > 0)) return promise;
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * @param {object} opts
 * @param {object|null} opts.driver           驱动实例（可有 listConversations()）
 * @param {string|null} opts.wantedConversationId  显式/绑定想用的会话
 * @param {string|null} opts.bindingAccountKey     绑定里存的账号 key（兜底用）
 * @param {string|null} opts.fallbackConversationId 探活失败时的备用会话
 * @param {number} opts.probeTimeoutMs        探活墙钟上限
 * @returns {Promise<{conversationId:string|null, accountKey:string|null, source:string}>}
 */
export async function resolveRoomConversation({
  driver = null,
  wantedConversationId = null,
  bindingAccountKey = null,
  fallbackConversationId = null,
  probeTimeoutMs = 8000,
} = {}) {
  if (driver && typeof driver.listConversations === 'function') {
    let live = null;
    try {
      live = await withTimeout(driver.listConversations(), probeTimeoutMs);
    } catch {
      live = null;
    }
    if (live && live.ok && live.accountKey) {
      const convs = Array.isArray(live.conversations) ? live.conversations : [];
      const inLive = Boolean(wantedConversationId)
        && convs.some((c) => c && c.conversationId === wantedConversationId);
      // 绑定会话在当前账号里就用它；否则复用当前账号里一条未失效的可见会话，避免新开
      const reused = convs.find((c) => c && c.status !== 'revoked')?.conversationId
        ?? convs[0]?.conversationId
        ?? null;
      const conversationId = inLive ? wantedConversationId : (reused ?? wantedConversationId ?? fallbackConversationId);
      return {
        conversationId: conversationId ?? null,
        accountKey: live.accountKey,
        source: inLive ? 'bound-in-live' : 'live-reuse',
      };
    }
  }
  // 探活不可用：退回绑定值（旧行为），accountKey 缺省时由派单层退回 driverId
  return {
    conversationId: wantedConversationId ?? fallbackConversationId ?? null,
    accountKey: bindingAccountKey ?? null,
    source: 'binding-fallback',
  };
}