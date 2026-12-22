/**
 * 会话注册表（M2）：账号 epoch、会话墓碑、任务启动冻结校验。
 *
 * 边界：
 *  - 只做本地持久化，不负责枚举 GUI 客户端的会话列表；
 *  - 账号切换是显式动作，不假装能自动识别 WorkBuddy/千问的登录账号；
 *  - 会话绑定永远按 (accountKey, conversationId) 查，不按标题猜。
 *
 * 落盘：<sessionsRoot>/conversations.json
 *   { version: 1, accounts: { [accountKey]: { epoch, updatedAt, lastSwitchReason } },
 *     conversations: [{ accountKey, conversationId, driverId, title, status, epoch, ... }] }
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const VERSION = 1;
const MAX_ACCOUNT = 160;
const MAX_CONVERSATION = 200;
const MAX_DRIVER = 80;
const MAX_TITLE = 200;

export class ConversationError extends Error {
  constructor(message, code, field = 'conversationRef') {
    super(message);
    this.name = 'ConversationError';
    this.code = code;
    this.field = field;
  }
}

function text(value, field, max, { allowWhitespace = false } = {}) {
  if (typeof value !== 'string') throw new ConversationError(`${field} 必须是字符串`, 'conversation_invalid', field);
  const out = value.trim();
  if (!out) throw new ConversationError(`${field} 不能为空`, 'conversation_invalid', field);
  if (out.length > max) throw new ConversationError(`${field} 最长 ${max} 个字符`, 'conversation_invalid', field);
  if (out.includes('\0') || /[\r\n]/.test(out) || (!allowWhitespace && /\s/.test(out))) {
    throw new ConversationError(`${field} 不能包含空白或控制字符`, 'conversation_invalid', field);
  }
  return out;
}

function copyRow(row) {
  return {
    accountKey: row.accountKey,
    conversationId: row.conversationId,
    driverId: row.driverId,
    title: row.title,
    status: row.status,
    epoch: row.epoch,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revokedAt: row.revokedAt ?? null,
    revokedEpoch: row.revokedEpoch ?? null,
  };
}

export class ConversationRegistry {
  constructor({ path, now = () => new Date().toISOString() } = {}) {
    if (!path) throw new Error('ConversationRegistry 需要 path');
    this.path = path;
    this.now = now;
    this.data = this.#load();
  }

  static under(sessionsRoot) {
    return new ConversationRegistry({ path: join(sessionsRoot, 'conversations.json') });
  }

  #empty() {
    return { version: VERSION, accounts: {}, conversations: [] };
  }

  #load() {
    if (!existsSync(this.path)) return this.#empty();
    let raw;
    try {
      raw = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch (error) {
      throw new ConversationError(`会话注册表损坏：${this.path}（${error?.message ?? error}）`, 'conversation_registry_corrupt');
    }
    if (!raw || typeof raw !== 'object' || raw.version !== VERSION
      || !raw.accounts || typeof raw.accounts !== 'object' || Array.isArray(raw.accounts)
      || !Array.isArray(raw.conversations)) {
      throw new ConversationError(`会话注册表形状不合法：${this.path}`, 'conversation_registry_corrupt');
    }
    // 只接受可识别的字段，坏行不静默保留，否则 epoch 会变成一句空话
    for (const [accountKey, rec] of Object.entries(raw.accounts)) {
      if (!rec || !Number.isInteger(rec.epoch) || rec.epoch < 1) {
        throw new ConversationError(`账号 ${accountKey} 的 epoch 不合法`, 'conversation_registry_corrupt');
      }
    }
    for (const row of raw.conversations) {
      if (!row || typeof row.accountKey !== 'string' || typeof row.conversationId !== 'string'
        || (row.status !== 'active' && row.status !== 'revoked')
        || !Number.isInteger(row.epoch) || row.epoch < 1) {
        throw new ConversationError('会话注册表存在坏行', 'conversation_registry_corrupt');
      }
    }
    return raw;
  }

  #save() {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  #ensureAccount(accountKey, at = this.now()) {
    let rec = this.data.accounts[accountKey];
    if (rec) return rec;
    rec = { epoch: 1, updatedAt: at, lastSwitchReason: 'created' };
    this.data.accounts[accountKey] = rec;
    this.#save();
    return rec;
  }

  #find(accountKey, conversationId) {
    return this.data.conversations.find((row) => row.accountKey === accountKey && row.conversationId === conversationId) ?? null;
  }

  account(accountKey) {
    const key = text(accountKey, 'accountKey', MAX_ACCOUNT);
    const rec = this.data.accounts[key];
    return rec ? { accountKey: key, epoch: rec.epoch, updatedAt: rec.updatedAt, lastSwitchReason: rec.lastSwitchReason ?? null } : null;
  }

  listConversations(accountKey) {
    const key = text(accountKey, 'accountKey', MAX_ACCOUNT);
    const rec = this.data.accounts[key] ?? null;
    const rows = this.data.conversations
      .filter((row) => row.accountKey === key)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map(copyRow);
    return { accountKey: key, epoch: rec?.epoch ?? 1, exists: Boolean(rec), conversations: rows };
  }

  /**
   * 登记一个已选中的会话。revoked 的墓碑不能被“重新登记”复活；
   * 账号切换后要重新选会话，必须在新 epoch 下建立新绑定。
   */
  registerConversation(input = {}) {
    const accountKey = text(input.accountKey, 'accountKey', MAX_ACCOUNT);
    const conversationId = text(input.conversationId, 'conversationId', MAX_CONVERSATION);
    const driverId = text(input.driverId, 'driverId', MAX_DRIVER);
    const title = input.title === undefined || input.title === null || input.title === ''
      ? conversationId
      : text(input.title, 'title', MAX_TITLE, { allowWhitespace: true });
    const at = this.now();
    const account = this.#ensureAccount(accountKey, at);
    const existing = this.#find(accountKey, conversationId);
    if (existing) {
      if (existing.status === 'revoked') {
        throw new ConversationError(
          `会话已失效（账号 ${accountKey} / epoch ${existing.revokedEpoch ?? existing.epoch}）：${conversationId}`,
          'conversation_revoked',
        );
      }
      if (existing.driverId !== driverId) {
        throw new ConversationError(
          `会话已绑定 ${existing.driverId}，不能改绑到 ${driverId}：${conversationId}`,
          'conversation_driver_mismatch',
        );
      }
      existing.title = title;
      existing.epoch = account.epoch;
      existing.updatedAt = at;
      this.#save();
      return copyRow(existing);
    }
    const row = {
      accountKey,
      conversationId,
      driverId,
      title,
      status: 'active',
      epoch: account.epoch,
      createdAt: at,
      updatedAt: at,
      revokedAt: null,
      revokedEpoch: null,
    };
    this.data.conversations.push(row);
    this.#save();
    return copyRow(row);
  }

  /**
   * 账号切换：epoch 单调加一，并把该账号当前活跃会话全部标为 revoked。
   * 回切也不复位 epoch；旧会话只能作为墓碑查看，不能继续写。
   */
  switchAccount(accountKey, { reason = 'manual-switch' } = {}) {
    const key = text(accountKey, 'accountKey', MAX_ACCOUNT);
    const at = this.now();
    const account = this.#ensureAccount(key, at);
    account.epoch += 1;
    account.updatedAt = at;
    account.lastSwitchReason = String(reason ?? 'manual-switch').slice(0, 200);
    let revoked = 0;
    for (const row of this.data.conversations) {
      if (row.accountKey !== key || row.status !== 'active') continue;
      row.status = 'revoked';
      row.revokedAt = at;
      row.revokedEpoch = account.epoch;
      row.updatedAt = at;
      revoked += 1;
    }
    this.#save();
    return { accountKey: key, epoch: account.epoch, revoked };
  }

  /**
   * 校验任务里的会话引用。accountEpoch 缺省时：
   *  - 账号 epoch 仍为 1：允许，并按 1 冻结；
   *  - 账号已切换过：拒绝，避免旧引用悄悄绑到新账号的同名会话。
   */
  validateRef(ref) {
    if (!ref) return { ok: true, epoch: null, conversation: null };
    let accountKey;
    let conversationId;
    let driverId;
    try {
      accountKey = text(ref.accountKey, 'accountKey', MAX_ACCOUNT);
      conversationId = text(ref.conversationId, 'conversationId', MAX_CONVERSATION);
      driverId = text(ref.driverId, 'driverId', MAX_DRIVER);
    } catch (error) {
      return { ok: false, code: error.code ?? 'conversation_invalid', reason: error.message };
    }
    const account = this.data.accounts[accountKey] ?? null;
    const current = account?.epoch ?? 1;
    if (ref.accountEpoch === undefined || ref.accountEpoch === null) {
      if (current > 1) {
        return {
          ok: false,
          code: 'conversation_stale',
          reason: `账号 ${accountKey} 已切换（epoch ${current}），旧会话引用缺少 accountEpoch`,
          epoch: current,
        };
      }
    } else if (!Number.isInteger(ref.accountEpoch) || ref.accountEpoch < 1) {
      return { ok: false, code: 'conversation_invalid', reason: 'accountEpoch 必须是大于 0 的整数' };
    } else if (ref.accountEpoch !== current) {
      return {
        ok: false,
        code: 'conversation_stale',
        reason: `会话 epoch ${ref.accountEpoch} 已过期（当前 ${current}）：${accountKey}`,
        epoch: current,
      };
    }

    const row = this.#find(accountKey, conversationId);
    if (row) {
      if (row.status === 'revoked') {
        return {
          ok: false,
          code: 'conversation_revoked',
          reason: `会话已失效（epoch ${row.revokedEpoch ?? row.epoch}）：${conversationId}`,
          epoch: current,
        };
      }
      if (row.driverId !== driverId) {
        return {
          ok: false,
          code: 'conversation_driver_mismatch',
          reason: `会话属于 ${row.driverId}，不是 ${driverId}：${conversationId}`,
          epoch: current,
        };
      }
      if (row.epoch !== current) {
        return {
          ok: false,
          code: 'conversation_stale',
          reason: `会话 epoch ${row.epoch} 已过期（当前 ${current}）：${conversationId}`,
          epoch: current,
        };
      }
    }
    return { ok: true, epoch: current, conversation: row ? copyRow(row) : null };
  }

  /**
   * 任务启动时调用：校验并冻结 accountEpoch；未登记的会话按当前 epoch 登记。
   * 失败抛 ConversationError，调用方据此返回 conversation_stale，不自动换会话。
   */
  freezeRef(ref) {
    if (!ref) return null;
    const check = this.validateRef(ref);
    if (!check.ok) throw new ConversationError(check.reason, check.code);
    const at = this.now();
    const account = this.#ensureAccount(ref.accountKey, at);
    let row = this.#find(ref.accountKey, ref.conversationId);
    if (!row) {
      row = {
        accountKey: ref.accountKey,
        conversationId: ref.conversationId,
        driverId: ref.driverId,
        title: ref.title ?? ref.conversationId,
        status: 'active',
        epoch: account.epoch,
        createdAt: at,
        updatedAt: at,
        revokedAt: null,
        revokedEpoch: null,
      };
      this.data.conversations.push(row);
      this.#save();
    } else if (ref.title && row.title !== ref.title) {
      row.title = ref.title;
      row.updatedAt = at;
      this.#save();
    }
    return { ...ref, accountEpoch: account.epoch };
  }
}
