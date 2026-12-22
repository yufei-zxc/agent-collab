/**
 * V2.2 审批身份（B 方案）：飞书消息确认码审批桥。
 *
 * 流程：
 *  1. 任务进入 waiting_approval 且带 approval.nonce（TaskEngine 生成）；
 *  2. 本桥用 lark-cli 以当前用户身份把审批请求发到飞书（默认发给自己）；
 *  3. 轮询该会话的新消息，只接受批准发送者（默认 = 当前飞书账号本人）的
 *     精确回复：`同意 <确认码>` 或 `拒绝 <确认码>`；
 *  4. 命中后带 expectedVersion 调 TaskEngine.approve，审批人记为 `feishu:<open_id>`。
 *
 * 安全约束：
 *  - 请求消息本身按 message_id 排除，不会被误当成回复；
 *  - 确认码一次性（每个任务随机、持久化在 task.approval.nonce），过期/已处理任务不再接受；
 *  - 同一 open_id 可重复提交同一消息也不会重复审批（handled 集合 + 版本锁）；
 *  - 不接触任何凭据原文，lark-cli 自己维护登录态。
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const DEFAULT_POLL_MS = 3000;
const DEFAULT_CLI_TIMEOUT_MS = 15000;
const HANDLED_LIMIT = 500;

/** 调用 lark-cli 并解析 JSON 信封：{ ok, data } / { ok:false, error } */
export function defaultFeishuCliRunner(cliPath, args, { timeoutMs = DEFAULT_CLI_TIMEOUT_MS, env = null } = {}) {
  return new Promise((resolve) => {
    execFile(cliPath, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      ...(env ? { env: { ...process.env, ...env } } : {}),
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || '').trim().slice(0, 500);
        resolve({ ok: false, error: `lark-cli 调用失败：${detail || error.message}` });
        return;
      }
      const text = String(stdout ?? '').trim();
      if (!text) {
        resolve({ ok: false, error: 'lark-cli 无输出' });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        resolve({ ok: false, error: `lark-cli 输出不是 JSON：${text.slice(0, 200)}` });
        return;
      }
      if (parsed && parsed.ok === false) {
        resolve({ ok: false, error: parsed.error?.message ?? parsed.error ?? 'lark-cli 返回 ok:false', raw: parsed });
        return;
      }
      resolve({ ok: true, data: parsed?.data ?? parsed });
    });
  });
}

/** 把消息正文归一为纯文本（兼容 text JSON / 纯文本 / post 富文本）。 */
export function messagePlainText(content) {
  if (content == null) return '';
  let value = content;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try { value = JSON.parse(trimmed); } catch { return trimmed; }
    } else {
      return trimmed;
    }
  }
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  if (typeof value.text === 'string') return value.text.trim();
  // post：{ zh_cn: { content: [[{tag:'text', text:'...'}]] } } 或已解包的内容数组
  const candidates = [];
  if (Array.isArray(value.content)) candidates.push(value.content);
  for (const key of ['zh_cn', 'en_us', 'ja_jp']) {
    if (Array.isArray(value[key]?.content)) { candidates.push(value[key].content); break; }
  }
  if (Array.isArray(value)) candidates.push(value);
  for (const rows of candidates) {
    const parts = [];
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      for (const el of row) {
        if (el && typeof el.text === 'string') parts.push(el.text);
      }
    }
    const joined = parts.join('').trim();
    if (joined) return joined;
  }
  return '';
}

/**
 * 解析审批回复。仅接受整条消息就是「同意/拒绝 + 6 位确认码」；
 * 允许 lark-cli 以用户身份代发时自动追加的「（由豆包工作发送）」尾巴。
 * @returns {{decision:'approve'|'reject', code:string}|null}
 */
export function parseApprovalReply(content) {
  let text = messagePlainText(content);
  if (!text) return null;
  text = text.replace(/\s*（由豆包工作发送）\s*$/u, '').trim();
  const m = text.match(/^(同意|拒绝)\s*[:：]?\s*([A-Za-z0-9]{6})$/);
  if (!m) return null;
  return { decision: m[1] === '同意' ? 'approve' : 'reject', code: m[2].toUpperCase() };
}

function sanitizeOneLine(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** P1-5：读取本地凭据环境文件（KEY=VALUE，# 注释，值两侧引号会被剥掉）；只给 lark-cli 子进程用，不打印内容。 */
function readEnvFile(path) {
  const out = {};
  if (!path || !existsSync(path)) return out;
  try {
    for (const rawLine of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = val;
    }
  } catch { /* 读不到就按无额外凭据处理，由 lark-cli 自己报 not_configured */ }
  return out;
}

export class FeishuApprovalBridge {
  /**
   * @param {object} opts
   * @param {import('../formation/task-engine.mjs').TaskEngine} opts.engine
   * @param {Array<object>} [opts.channels] notify.channels 配置数组
   * @param {(entry: object) => void} [opts.log]
   * @param {typeof defaultFeishuCliRunner} [opts.runCli]
   * @param {() => number} [opts.now]
   * @param {string|null} [opts.selfOpenId]
   */
  constructor({ engine, channels = [], log = () => {}, runCli = defaultFeishuCliRunner, now = () => Date.now(), selfOpenId = null } = {}) {
    const channel = Array.isArray(channels)
      ? channels.find((c) => c && c.type === 'feishu' && c.enabled !== false)
      : null;
    this.engine = engine;
    this.channel = channel ?? null;
    this.cliPath = channel?.cliPath ?? null;
    this.userId = channel?.userId ?? null;
    this.chatId = channel?.chatId ?? null;
    this.approverOpenIds = Array.isArray(channel?.approverOpenIds)
      ? channel.approverOpenIds.map((x) => String(x).trim()).filter(Boolean)
      : [];
    this.pollIntervalMs = Math.max(500, Number(channel?.pollIntervalMs) || DEFAULT_POLL_MS);
    this.timeoutMs = Math.max(1000, Number(channel?.timeoutMs) || DEFAULT_CLI_TIMEOUT_MS);
    this.log = typeof log === 'function' ? log : () => {};
    this.runCli = runCli;
    this.now = now;
    this.selfOpenId = selfOpenId ? String(selfOpenId) : null;
    // P1-5：桌面启动面板不继承豆包会话环境变量；允许通过 channel.env / channel.envFile 提供 lark-cli 所需凭据
    const fileEnv = readEnvFile(channel?.envFile ?? null);
    const inlineEnv = channel?.env && typeof channel.env === 'object' && !Array.isArray(channel.env) ? channel.env : {};
    const mergedEnv = { ...fileEnv, ...inlineEnv };
    this.cliEnv = Object.keys(mergedEnv).length ? mergedEnv : null;
    this.enabled = Boolean(channel && this.cliPath && engine && typeof engine.ask === 'function');
    this.active = new Map(); // taskId → { taskId, nonce, chatId, messageId, sentAtMs }
    this.handled = new Set();
    this.timer = null;
    this.polling = false;
    this.closed = false;
    // 桌面图标启动的面板没有豆包注入的 lark-cli 凭据，自查 open_id 会持续失败；
    // 失败后退避重试并限频日志，避免每 3 秒刷一行同一错误。
    this.selfLookupRetryAt = 0;
    this.selfLookupFailureLogAt = 0;
  }

  #log(action, extra = {}) {
    try { this.log({ at: new Date().toISOString(), action, ...extra }); } catch { /* 日志失败不影响业务 */ }
  }

  async #run(args) {
    try {
      return await this.runCli(this.cliPath, args, { timeoutMs: this.timeoutMs, ...(this.cliEnv ? { env: this.cliEnv } : {}) });
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  async #resolveSelfOpenId() {
    if (this.selfOpenId) return this.selfOpenId;
    const now = this.now();
    if (this.selfLookupRetryAt && now < this.selfLookupRetryAt) return null;
    const res = await this.#run(['contact', '+get-user', '--format', 'json']);
    if (!res.ok) {
      this.selfLookupRetryAt = this.now() + 60_000;
      if (!this.selfLookupFailureLogAt || this.now() - this.selfLookupFailureLogAt >= 300_000) {
        this.selfLookupFailureLogAt = this.now();
        this.#log('feishu-approval-self-lookup-failed', { error: res.error });
      }
      return null;
    }
    this.selfLookupRetryAt = 0;
    const id = res.data?.user?.open_id ?? res.data?.open_id ?? null;
    if (id) this.selfOpenId = String(id);
    return this.selfOpenId;
  }

  async #allowedSenders() {
    const ids = new Set(this.approverOpenIds);
    const self = await this.#resolveSelfOpenId();
    if (self) ids.add(self);
    return ids;
  }

  #rememberHandled(key) {
    this.handled.add(key);
    if (this.handled.size > HANDLED_LIMIT) {
      const first = this.handled.values().next().value;
      if (first) this.handled.delete(first);
    }
  }

  #formatRequest(task) {
    const nonce = task.approval?.nonce ?? '';
    const title = sanitizeOneLine(task.title, 120);
    const summary = sanitizeOneLine(task.prompt, 300);
    let expiresText = '';
    if (task.approval?.expiresAt) {
      try {
        expiresText = new Date(task.approval.expiresAt).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
      } catch { expiresText = String(task.approval.expiresAt); }
    }
    return [
      '【Agent 工作台审批请求】',
      `任务：${task.taskId}`,
      `标题：${title || '（无标题）'}`,
      `目标成员：${task.targetMemberId}`,
      `发起人：${task.requesterId}`,
      `操作摘要：${summary || '（无）'}`,
      `确认码：${nonce}`,
      expiresText ? `有效期至：${expiresText}` : null,
      `回复方式：直接回复「同意 ${nonce}」或「拒绝 ${nonce}」，每条只认一次。`,
      '说明：仅接受当前飞书账号的回复；批准后任务才会执行。',
    ].filter(Boolean).join('\n');
  }

  /** 启动：恢复已发送待审批任务的轮询，并为尚未发送的任务发消息。 */
  start() {
    if (!this.enabled || this.closed || this.timer) return;
    try { this.engine.expireApprovals?.(); } catch { /* ignore */ }
    let pending = [];
    try { pending = this.engine.list({ status: 'waiting_approval', limit: 200 }); } catch { pending = []; }
    for (const task of pending) {
      const sent = task.approval?.feishu;
      if (sent?.status === 'sent' && sent.chatId && sent.messageId && task.approval?.nonce) {
        this.active.set(task.taskId, {
          taskId: task.taskId,
          nonce: task.approval.nonce,
          chatId: sent.chatId,
          messageId: sent.messageId,
          sentAtMs: Date.parse(sent.sentAt || '') || this.now(),
        });
      } else if (sent?.status !== 'failed') {
        this.request(task).catch((error) => this.#log('feishu-approval-request-crashed', { taskId: task.taskId, error: error?.message ?? String(error) }));
      }
    }
    this.timer = setInterval(() => {
      if (this.closed || this.polling) return;
      this.polling = true;
      this.pollOnce()
        .catch((error) => this.#log('feishu-approval-poll-crashed', { error: error?.message ?? String(error) }))
        .finally(() => { this.polling = false; });
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  close() {
    this.closed = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** 为单个待审批任务发送飞书请求消息（幂等：同一任务已在 active 中则跳过）。 */
  async request(taskOrId) {
    if (!this.enabled) return { ok: false, skipped: true, error: 'feishu 通道未启用' };
    const taskId = typeof taskOrId === 'string' ? taskOrId : taskOrId?.taskId;
    if (!taskId) return { ok: false, error: '缺少 taskId' };
    if (this.active.has(taskId)) return { ok: true, already: true };
    const task = typeof taskOrId === 'string' ? this.engine.get(taskId) : taskOrId;
    if (!task || task.status !== 'waiting_approval') return { ok: false, skipped: true };
    const nonce = task.approval?.nonce;
    if (!nonce) {
      this.#log('feishu-approval-missing-nonce', { taskId });
      return { ok: false, error: '任务缺少确认码' };
    }

    let targetArgs;
    if (this.chatId) {
      targetArgs = ['--chat-id', this.chatId];
    } else {
      const uid = this.userId || await this.#resolveSelfOpenId();
      if (!uid) {
        this.engine.recordApprovalChannel?.(taskId, { channel: 'feishu', status: 'failed', error: '无法解析飞书用户 open_id' });
        return { ok: false, error: '无法解析飞书用户 open_id' };
      }
      targetArgs = ['--user-id', uid];
    }

    const text = this.#formatRequest(task);
    const args = [
      'im', '+messages-send', '--as', 'user', ...targetArgs,
      '--text', text,
      '--idempotency-key', `approval-${taskId}`.slice(0, 50),
      '--format', 'json',
    ];
    const res = await this.#run(args);
    if (!res.ok) {
      this.engine.recordApprovalChannel?.(taskId, { channel: 'feishu', status: 'failed', error: res.error });
      this.#log('feishu-approval-send-failed', { taskId, error: res.error });
      return { ok: false, error: res.error };
    }
    const messageId = res.data?.message_id ?? res.data?.message?.message_id ?? null;
    const chatId = res.data?.chat_id ?? res.data?.message?.chat_id ?? this.chatId ?? null;
    if (!messageId || !chatId) {
      const error = 'lark-cli 返回缺少 message_id 或 chat_id';
      this.engine.recordApprovalChannel?.(taskId, { channel: 'feishu', status: 'failed', error });
      this.#log('feishu-approval-send-bad-response', { taskId, error });
      return { ok: false, error };
    }
    const sentAt = new Date(this.now()).toISOString();
    this.engine.recordApprovalChannel?.(taskId, {
      channel: 'feishu', status: 'sent', messageId, chatId, sentAt,
    });
    this.active.set(taskId, { taskId, nonce, chatId, messageId, sentAtMs: this.now() });
    this.#log('feishu-approval-requested', { taskId, messageId, chatId });
    return { ok: true, messageId, chatId };
  }

  /** P1-1：通过同一飞书通道推送任意文本消息（如动态协作邀请）；不接触凭据，复用 lark-cli 登录态。 */
  async sendText(text, { idempotencyKey = null } = {}) {
    if (!this.enabled) return { ok: false, skipped: true, error: 'feishu 通道未启用' };
    let targetArgs;
    if (this.chatId) {
      targetArgs = ['--chat-id', this.chatId];
    } else {
      const uid = this.userId || await this.#resolveSelfOpenId();
      if (!uid) return { ok: false, error: '无法解析飞书用户 open_id' };
      targetArgs = ['--user-id', uid];
    }
    const args = [
      'im', '+messages-send', '--as', 'user', ...targetArgs,
      '--text', String(text ?? '').slice(0, 4000),
      ...(idempotencyKey ? ['--idempotency-key', String(idempotencyKey).slice(0, 50)] : []),
      '--format', 'json',
    ];
    const res = await this.#run(args);
    if (!res.ok) return { ok: false, error: res.error };
    const messageId = res.data?.message_id ?? res.data?.message?.message_id ?? null;
    const chatId = res.data?.chat_id ?? res.data?.message?.chat_id ?? this.chatId ?? null;
    return { ok: true, messageId, chatId };
  }

  /** 轮询一次：拉取 active 任务所在会话的最新消息并匹配回复。 */
  async pollOnce() {
    if (!this.enabled || this.closed) return { checked: 0, decisions: 0 };
    try { this.engine.expireApprovals?.(); } catch { /* ignore */ }
    const byChat = new Map();
    for (const [taskId, entry] of [...this.active.entries()]) {
      const task = this.engine.get(taskId);
      if (!task || task.status !== 'waiting_approval') {
        this.active.delete(taskId);
        continue;
      }
      if (!byChat.has(entry.chatId)) byChat.set(entry.chatId, []);
      byChat.get(entry.chatId).push(entry);
    }
    let checked = 0;
    let decisions = 0;
    // 没有任何待确认任务时不必调用 lark-cli（否则桌面启动环境下每 3 秒报一次 not_configured）。
    if (!byChat.size) return { checked, decisions };
    const allowed = await this.#allowedSenders();
    if (!allowed.size) return { checked, decisions };
    for (const [chatId, entries] of byChat) {
      const res = await this.#run([
        'im', '+chat-messages-list', '--chat-id', chatId,
        '--order', 'desc', '--page-size', '50', '--no-reactions', '--format', 'json',
      ]);
      if (!res.ok) {
        this.#log('feishu-approval-poll-failed', { chatId, error: res.error });
        continue;
      }
      const messages = Array.isArray(res.data?.messages) ? res.data.messages : [];
      checked += messages.length;
      for (const entry of entries) {
        const freshTask = this.engine.get(entry.taskId);
        if (!freshTask || freshTask.status !== 'waiting_approval') {
          this.active.delete(entry.taskId);
          continue;
        }
        for (const msg of messages) {
          if (!msg || msg.deleted) continue;
          const messageId = String(msg.message_id ?? '');
          if (!messageId || messageId === entry.messageId) continue;
          const senderId = msg.sender?.id ?? msg.sender?.open_id ?? null;
          if (!senderId || !allowed.has(senderId)) continue;
          const parsed = parseApprovalReply(msg.content);
          if (!parsed || parsed.code !== entry.nonce) continue;
          const handleKey = `${entry.taskId}:${messageId}`;
          if (this.handled.has(handleKey)) continue;
          this.#rememberHandled(handleKey);
          try {
            const current = this.engine.get(entry.taskId);
            const result = this.engine.approve(entry.taskId, {
              decision: parsed.decision,
              by: `feishu:${senderId}`,
              note: `feishu:${messageId}`,
              expectedVersion: current?.version,
            });
            this.engine.recordApprovalChannel?.(entry.taskId, {
              channel: 'feishu', status: 'confirmed', decision: parsed.decision,
              confirmedBy: `feishu:${senderId}`, confirmMessageId: messageId,
              confirmedAt: new Date().toISOString(),
            });
            this.active.delete(entry.taskId);
            decisions += 1;
            this.#log('feishu-approval-confirmed', {
              taskId: entry.taskId, decision: parsed.decision, by: `feishu:${senderId}`, messageId,
              approved: result?.approved,
            });
            break;
          } catch (error) {
            this.#log('feishu-approval-apply-failed', {
              taskId: entry.taskId, messageId, error: error?.message ?? String(error), code: error?.code ?? null,
            });
            const after = this.engine.get(entry.taskId);
            if (!after || after.status !== 'waiting_approval') this.active.delete(entry.taskId);
          }
        }
      }
    }
    return { checked, decisions };
  }
}