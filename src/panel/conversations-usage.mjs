/**
 * 工作台专用对话的用量：每个对话跑过多少单、累计多少字节的产物。
 *
 * 只读，扫最近若干会话的 results.json。
 * 时点取会话目录名里那个时间戳（results.json 本身不带时间）。
 *
 * 用途：判断一个对话的上下文是不是快满了，该不该换下一个（工作台豆包 → 工作台豆包-2）。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { driverLabel } from '../shared/driverMeta.mjs';

const DRIVER_LABELS = {
  doubao: '豆包',
  'workbuddy-ui': 'WorkBuddy',
  'qwenwork-ui': '千问办公',
  dsh: 'DSH',
  manual: '本人',
};

/** 目录名形如 20261207113156924-contract-v2，前 17 位是本地时间戳。 */
function parseDirTime(name) {
  const m = /^(\d{8})(\d{9})/.exec(String(name ?? ''));
  if (!m) return null;
  const [, d, hms] = m;
  const at = Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${hms.slice(0, 2)}:${hms.slice(2, 4)}:${hms.slice(4, 6)}.${hms.slice(6, 9)}+08:00`);
  return Number.isFinite(at) ? at : null;
}

/** 从验收清单里抠产物字节数（"12286 字节"）。 */
function artifactBytes(checks) {
  for (const c of Array.isArray(checks) ? checks : []) {
    if (c?.name !== '产物存在') continue;
    const m = /^(\d+)\s*字节/.exec(String(c.detail ?? ''));
    if (m) return Number(m[1]);
  }
  return 0;
}

export function readConversationUsage(sessionsRoot, { limit = 300, labelOf = null } = {}) {
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 2000) : 300;
  let names = [];
  try {
    names = readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== 'rooms')
      .map((d) => d.name)
      .sort();
  } catch {
    return { ok: true, conversations: [], scanned: 0 };
  }
  const picked = names.slice(-safeLimit);
  const map = new Map();
  let scanned = 0;

  for (const sessionId of picked) {
    const p = join(sessionsRoot, sessionId, 'results.json');
    if (!existsSync(p)) continue;
    let raw;
    try {
      raw = JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      continue;
    }
    scanned += 1;
    const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.results) ? raw.results : [raw]);
    const at = parseDirTime(sessionId);
    for (const r of rows) {
      const ref = r?.conversationRef;
      const conversationId = String(ref?.conversationId ?? '').trim();
      if (!conversationId) continue;
      const driverId = String(ref.driverId ?? r.driverId ?? '').trim() || null;
      if (!map.has(conversationId)) {
        map.set(conversationId, {
          conversationId,
          driverId,
          title: ref.title ?? null,
          accountKey: ref.accountKey ?? null,
          tasks: 0,
          done: 0,
          failed: 0,
          bytes: 0,
          firstAt: at,
          lastAt: at,
        });
      }
      const row = map.get(conversationId);
      if (!row.driverId && driverId) row.driverId = driverId;
      row.tasks += 1;
      if (r.status === 'done' && r.accepted) row.done += 1;
      else if (r.status !== 'done') row.failed += 1;
      row.bytes += artifactBytes(r?.verification?.checks);
      if (at) {
        if (row.firstAt == null || at < row.firstAt) row.firstAt = at;
        if (row.lastAt == null || at > row.lastAt) row.lastAt = at;
      }
    }
  }

  const conversations = [...map.values()]
    .map((row) => ({
      ...row,
      name: (typeof labelOf === 'function' ? labelOf(row.driverId) : null) ?? driverLabel(row.driverId),
      // 判定提示：到线就该换新对话了，具体换不换由人定
      level: row.tasks >= 20 || row.bytes >= 600000 ? 'full' : (row.tasks >= 12 || row.bytes >= 300000 ? 'warm' : 'ok'),
    }))
    .sort((a, b) => b.bytes - a.bytes);

  return { ok: true, conversations, scanned };
}
