/**
 * onebot 通道：走本机 SnowLuma 网关（OneBot v11）发 QQ 私信。
 *
 * 令牌与收件人默认从 C:/Users/<user>/.dsh/qq-bridge/config.json 取：
 *   - snowluma.accessToken 是「当前在线账号」的 HTTP token（账号换了它跟着换，不要两边硬比对）
 *   - ownerQQ 是收件人
 * channel.json 里显式写了 accessToken / userId 就以它为准。
 *
 * 发之前可以用 verify 验一次（get_login_info），别把 token 错了当成网络问题。
 */
import { existsSync, readFileSync } from 'node:fs';

const BRIDGE_CONFIG = 'C:/Users/<user>/.dsh/qq-bridge/config.json';

function readBridge() {
  try {
    if (!existsSync(BRIDGE_CONFIG)) return null;
    // 这个文件是别的程序写的，带 BOM，先剥掉再解析
    return JSON.parse(readFileSync(BRIDGE_CONFIG, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function resolveCreds(cfg) {
  const bridge = readBridge();
  const token = cfg?.accessToken || bridge?.snowluma?.accessToken || '';
  const target = String(cfg?.target ?? '');
  const userId = Number(cfg?.userId ?? (/^private:(\d+)$/.exec(target)?.[1]) ?? bridge?.ownerQQ ?? 0);
  const httpUrl = String(cfg?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const timeoutMs = Number(cfg?.timeoutMs ?? 3000);
  return { token, userId, httpUrl, timeoutMs };
}

async function post(href, body, token, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(href, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* 非 JSON 就当失败 */ }
    return { status: res.status, ok: res.ok, parsed, text };
  } finally {
    clearTimeout(timer);
  }
}

/** 探活：token 对不对、账号在不在线。 */
export async function verify(cfg) {
  const { token, httpUrl, timeoutMs } = resolveCreds(cfg);
  if (!token) return { ok: false, reason: '没有 token（channel.json 与 qq-bridge/config.json 都没读到）' };
  try {
    const r = await post(`${httpUrl}/get_login_info`, {}, token, timeoutMs);
    if (!r.parsed || r.parsed.status !== 'ok' || r.parsed.retcode !== 0) {
      return { ok: false, reason: `get_login_info 返回异常：HTTP ${r.status} ${r.text.slice(0, 120)}` };
    }
    return { ok: true, account: r.parsed.data?.user_id ?? null, nickname: r.parsed.data?.nickname ?? null };
  } catch (error) {
    return { ok: false, reason: `连不上 ${httpUrl}：${error?.message ?? error}` };
  }
}

export async function send(message, cfg) {
  const { token, userId, httpUrl, timeoutMs } = resolveCreds(cfg);
  if (!token) throw new Error('没有 token：channel.json 没写，qq-bridge/config.json 也读不到');
  if (!userId) throw new Error('没有收件人：channel.json 的 target/userId 与 qq-bridge 的 ownerQQ 都取不到');
  // 正文由调用方拼好放在 text 里；这里只负责发
  const body = {
    user_id: userId,
    message: [{ type: 'text', data: { text: String(message.text ?? message.headline ?? '') } }],
  };
  const r = await post(`${httpUrl}/send_private_msg`, body, token, timeoutMs);
  const ok = r.ok && r.parsed?.status === 'ok' && r.parsed?.retcode === 0;
  if (!ok) {
    throw new Error(`send_private_msg 失败：HTTP ${r.status} ${r.text.slice(0, 160)}`);
  }
  return { ok: true, messageId: r.parsed?.data?.message_id ?? null };
}
