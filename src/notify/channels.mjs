/**
 * 通知通道 —— 把「终稿完成 / 待批准 / 失败」推出去。
 *
 * 默认 json 通道：把消息落到本地 outbox 文件，无需外部服务即可演示全链路（P1 退出判据）。
 * wecom 通道：企业微信群机器人 webhook，key 从环境变量或配置读，绝不写进代码。
 *
 * P3 补强的三件事（都是真用起来才会疼的）：
 *  1. 待批准通知必须能直接点进面板 —— 消息里带深链，否则收到通知还得回终端找目录；
 *  2. @ 人：不可逆动作要有人认领，@all 会让人装死，默认只 @ 配置里的责任人；
 *  3. 失败不能静默：webhook 超时/限频时落回 outbox，并让调用方拿到 error，
 *     否则「通知发了」是一句谎话（微信群机器人限频 20 条/分钟，真会撞上）。
 */
import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultRegistry } from '../core/pluginRegistry.mjs';

/** 企业微信 markdown 上限 4096 字节，留点余量给标题和链接。 */
const MAX_MARKDOWN_BYTES = 3800;
const DEFAULT_TIMEOUT_MS = 8000;

/** @typedef {{type: 'console'|'json'|'wecom', [k: string]: any}} ChannelSpec */

export class Notifier {
  /**
   * @param {object} opts
   * @param {ChannelSpec[]} opts.channels
   * @param {string} [opts.outboxPath] json 通道落盘位置，也作为 wecom 失败后的降级落点
   * @param {string} [opts.panelUrl] 面板地址，逐条消息拼接深链用
   */
  constructor(opts) {
    this.channels = opts.channels?.length ? opts.channels : [{ type: 'json' }];
    this.outboxPath = opts.outboxPath;
    this.panelUrl = opts.panelUrl ?? null;
    this.registry = opts.registry ?? defaultRegistry;
    this.sent = [];
  }

  /** 拼面板深链；没有 panelUrl 就返回 null，由通道决定是否省略。 */
  #linkFor(meta) {
    if (!this.panelUrl) return null;
    const base = this.panelUrl.replace(/\/+$/, '');
    if (meta?.session) return `${base}/#session=${encodeURIComponent(meta.session)}`;
    return base;
  }

  /**
   * @param {{kind: string, title: string, text: string, meta?: object}} message
   */
  async send(message) {
    const envelope = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      at: new Date().toISOString(),
      kind: message.kind,
      title: message.title,
      text: message.text,
      meta: message.meta ?? {},
    };
    const results = [];
    for (const channel of this.channels) {
      let r;
      try {
        r = await this.#dispatch(channel, envelope);
      } catch (error) {
        r = { channel: channel.type, ok: false, error: error.message };
      }
      // 外部通道失败时兜底落盘：宁可重复，不可丢消息
      if (!r.ok && channel.type !== 'json' && channel.type !== 'console' && this.outboxPath) {
        try {
          mkdirSync(dirname(this.outboxPath), { recursive: true });
          appendFileSync(this.outboxPath, JSON.stringify({
            ...envelope,
            meta: { ...envelope.meta, deliveryFailed: { channel: channel.type, error: r.error ?? r.detail ?? 'unknown' } },
          }) + '\n', 'utf8');
          r.fallback = this.outboxPath;
        } catch { /* 落盘也失败就只剩返回值，不掩盖原始错误 */ }
      }
      results.push(r);
    }
    this.sent.push({ envelope, results });
    return { envelope, results };
  }

  async #dispatch(channel, envelope) {
    const ctx = {
      outboxPath: this.outboxPath,
      panelUrl: this.panelUrl,
      link: this.#linkFor(envelope.meta),
    };
    const plugin = this.registry?.getNotifier?.(channel.type);
    if (plugin) {
      return plugin.send(envelope, channel, ctx);
    }
    const builtin = BUILTIN_NOTIFIER_MAP[channel.type];
    if (builtin) {
      return builtin.send(envelope, channel, ctx);
    }
    return { channel: channel.type, ok: false, error: `未知通道 ${channel.type}` };
  }
}

async function sendConsole(envelope) {
  console.log(`\n[通知:${envelope.kind}] ${envelope.title}\n${envelope.text}\n`);
  return { channel: 'console', ok: true };
}

async function sendJson(envelope, channel, ctx) {
  const target = channel.path ?? ctx?.outboxPath;
  if (!target) return { channel: 'json', ok: false, error: '未指定 outbox 路径' };
  mkdirSync(dirname(target), { recursive: true });
  appendFileSync(target, JSON.stringify(envelope) + '\n', 'utf8');
  return { channel: 'json', ok: true, path: target };
}

/** 企业微信智能机器人通道：调用本机 wecom-cli 的 message aibot send 发 markdown（P1-1/P1-5 替代飞书）。 */
function sendWecomCli(envelope, channel, ctx) {
  const cliPath = channel.cliPath || process.env.WECOM_CLI_EXE || '';
  const chatId = channel.chatId || process.env.WECOM_CHAT_ID || '';
  if (!cliPath || !chatId) {
    return Promise.resolve({ channel: 'wecom-cli', ok: false, skipped: true, error: '未配置 wecom-cli 的 cliPath/chatId' });
  }
  const link = ctx?.link ?? null;
  const lines = [`**${envelope.title}**`, envelope.text];
  if (envelope.kind === 'approval') lines.push('', '> 不可逆动作已挂起，需人工批准后才执行');
  if (link) lines.push('', `[打开协作面板](${link})`);
  const content = truncateBytes(lines.join('\n'), 18000);
  const payload = JSON.stringify({ chat_id: chatId, msg_type: 'markdown', markdown: { content } });
  const configDir = channel.configDir || process.env.WECOM_CLI_CONFIG_DIR || '';
  const timeoutMs = Math.max(1000, Number(channel.timeoutMs) || DEFAULT_TIMEOUT_MS);
  // 只传最小必要环境变量给 wecom-cli；PATH 用干净的系统路径（宿主注入的 PATH 可能被沙箱 shim 改写导致 CLI 退出码 5）
  let childEnv;
  if (process.platform === 'win32') {
    const winRoot = process.env.SYSTEMROOT || process.env.SystemRoot || 'C:\\Windows';
    childEnv = {
      PATH: [join(winRoot, 'System32'), winRoot, join(winRoot, 'System32', 'Wbem')].join(';'),
      SYSTEMROOT: winRoot,
      USERPROFILE: process.env.USERPROFILE || 'C:\\Users\\Default',
      TEMP: process.env.TEMP || process.env.TMP || 'C:\\Windows\\Temp',
      TMP: process.env.TMP || process.env.TEMP || 'C:\\Windows\\Temp',
    };
  } else {
    const tmp = process.env.TMPDIR || process.env.TMP || tmpdir();
    childEnv = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME || homedir(),
      TMPDIR: tmp,
      TMP: tmp,
    };
  }
  if (configDir) childEnv.WECOM_CLI_CONFIG_DIR = configDir;
  return new Promise((resolve) => {
    execFile(cliPath, ['message', 'aibot', 'send', '--json', payload], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
      env: childEnv,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || '').trim() || String(stdout || '').trim() || String(error.message || '');
        resolve({ channel: 'wecom-cli', ok: false, error: `wecom-cli 调用失败(${error.code ?? 'exit'},cwd=${process.cwd()},len=${payload.length}): ${detail.slice(0, 260)}`, code: error.code ?? null });
        return;
      }
      const text = String(stdout ?? '').trim();
      try {
        const j = JSON.parse(text);
        if (j?.success === true) { resolve({ channel: 'wecom-cli', ok: true }); return; }
        resolve({ channel: 'wecom-cli', ok: false, error: j?.errmsg || j?.error || 'wecom-cli 返回 success!=true', errcode: j?.errcode });
      } catch {
        resolve({ channel: 'wecom-cli', ok: false, error: `wecom-cli 输出不是 JSON：${text.slice(0, 200)}` });
      }
    });
  });
}

async function sendWecom(envelope, channel, ctx) {
  const url = channel.webhook ?? process.env.WECOM_WEBHOOK_URL;
  if (!url) {
    // 不抛错：没配置就是不启用，不该让主流程失败
    return { channel: 'wecom', ok: false, skipped: true, error: '未配置 webhook（WECOM_WEBHOOK_URL 或 channels[].webhook）' };
  }

  const link = ctx?.link ?? null;
  const lines = [`**${envelope.title}**`, envelope.text];
  if (envelope.kind === 'approval') {
    lines.push('', '> 不可逆动作已挂起，需人工批准后才执行');
  }
  if (link) lines.push('', `[打开协作面板](${link})`);
  const content = truncateBytes(lines.join('\n'), MAX_MARKDOWN_BYTES);

  const markdown = { content };
  // @ 只对「需要人动手」的消息生效，完成类通知不打扰
  const mention = channel.mention ?? (envelope.kind === 'approval' ? (channel.mentionOnApproval ?? []) : []);
  const list = normalizeMentions(mention);
  if (list.length) {
    if (list.includes('@all')) markdown.mentioned_list = ['@all'];
    else markdown.mentioned_list = list;
  }
  if (channel.mentionMobile?.length) markdown.mentioned_mobile_list = channel.mentionMobile;

  const timeoutMs = channel.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? `超时（${timeoutMs}ms）` : error.message;
    return { channel: 'wecom', ok: false, error: reason };
  }

  const data = await res.json().catch(() => ({}));
  const errcode = data.errcode ?? 0;
  if (!res.ok || errcode !== 0) {
    // 45009 = 接口调用超过限制，是最常见的失败；把原因原样带出去，方便判断要不要重试
    return {
      channel: 'wecom',
      ok: false,
      error: `HTTP ${res.status} errcode ${errcode}${data.errmsg ? ` ${data.errmsg}` : ''}`,
      errcode,
    };
  }
  return { channel: 'wecom', ok: true, mentioned: markdown.mentioned_list ?? [] };
}

const BUILTIN_NOTIFIERS = [
  { type: 'console', send: sendConsole, manifest: { builtin: true, protocol: 'stdio' } },
  { type: 'json', send: sendJson, manifest: { builtin: true, protocol: 'jsonl-file' } },
  { type: 'wecom', send: sendWecom, manifest: { builtin: true, protocol: 'webhook' } },
  { type: 'wecom-cli', send: sendWecomCli, manifest: { builtin: true, protocol: 'cli' } },
];

const BUILTIN_NOTIFIER_MAP = Object.fromEntries(BUILTIN_NOTIFIERS.map((p) => [p.type, p]));

/** 将全部内置通知通道（含现网 wecom-cli）注册到指定 PluginRegistry。 */
export function registerBuiltinNotifiers(registry = defaultRegistry) {
  for (const plugin of BUILTIN_NOTIFIERS) {
    if (!registry.getNotifier(plugin.type)) registry.registerNotifier(plugin);
  }
  return registry;
}

/** 注册外部 NotifyPlugin（如飞书 / Slack / 自定义 Webhook）。 */
export function registerNotifierPlugin(plugin, registry = defaultRegistry) {
  return registry.registerNotifier(plugin);
}

registerBuiltinNotifiers(defaultRegistry);

/** 统一 @ 写法：支持字符串 / 数组 / {id} 对象，过滤空值。 */
export function normalizeMentions(raw) {
  const arr = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const out = [];
  for (const item of arr) {
    const v = typeof item === 'string' ? item : item?.id ?? item?.userid;
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  }
  return [...new Set(out)];
}

/** 按 UTF-8 字节截断，避免中文被切成半个字导致企微返回 40058。 */
export function truncateBytes(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  // 提示语本身也占字节，先留出来，否则截完还是超（第一版就是这么错的）
  const suffix = '\n…（已截断）';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  const sliced = buf.subarray(0, budget).toString('utf8');
  // toString 可能停在半个字符上，去掉尾部替换符
  return sliced.replace(/\uFFFD+$/, '') + suffix;
}

/** 便捷构造：只落本地 outbox，用于测试与离线演示。 */
export function fileOutbox(dir) {
  return [{ type: 'json', path: join(dir, 'outbox.jsonl') }];
}
