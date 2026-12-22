/**
 * file 通道：把消息写进 ops/sentinel/outbox/<yyyyMMdd>.jsonl。
 *
 * 用途：本地开发、验收、以及真实通道不在时的降级目标。永远不失败。
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// 测试要写到临时目录，别污染真 outbox
const OUTBOX = process.env.SENTINEL_OUTBOX_DIR
  ? resolve(process.env.SENTINEL_OUTBOX_DIR)
  : join(dirname(HERE), 'outbox');

const dayKey = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
};

export async function send(message) {
  mkdirSync(OUTBOX, { recursive: true });
  const row = { ...message, delivered: true, deliveredAt: new Date().toISOString(), channel: 'file' };
  appendFileSync(join(OUTBOX, `${dayKey()}.jsonl`), `${JSON.stringify(row)}\n`, 'utf8');
  return { ok: true };
}
