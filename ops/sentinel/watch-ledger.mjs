#!/usr/bin/env node
/**
 * 账本哨兵：盯住工作台各会话的 ledger.jsonl，把需要人拍板的事件通过消息通道喊出去。
 *
 * 为什么不挂在 DSH 里：DSH 是按需启动的（人打开窗口才在），它关掉时没人盯账本。
 * 这个进程只依赖 node 与账本文件，DSH 死活与它无关。
 *
 * 用法：
 *   node watch-ledger.mjs --root <sessions 绝对路径>            常驻
 *   node watch-ledger.mjs --root <...> --once                   跑一轮就退出
 *   node watch-ledger.mjs --root <...> --once --flush           先把 pending 补发掉
 *
 * 退出码：0 正常；2 参数不对；3 已有实例在跑；4 通道配置不可用。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unwatchFile, watch, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASK_OPTIONS, renderText } from './message.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// 状态与输出目录可用环境变量改到别处：测试要隔离，不能污染真哨兵的游标与已发集合
const STATE_DIR = process.env.SENTINEL_STATE_DIR ? resolve(process.env.SENTINEL_STATE_DIR) : join(HERE, 'state');
const OUTBOX_DIR = process.env.SENTINEL_OUTBOX_DIR ? resolve(process.env.SENTINEL_OUTBOX_DIR) : join(HERE, 'outbox');
const CURSOR_PATH = join(STATE_DIR, 'cursor.json');
const SENT_PATH = join(STATE_DIR, 'sent.jsonl');
const LOCK_PATH = join(STATE_DIR, 'sentinel.lock');
const RESET_LOG = join(STATE_DIR, 'reset.log');
const SKIPPED_LOG = join(STATE_DIR, 'skipped.jsonl');
const CHANNEL_PATH = join(HERE, 'channel.json');
const MAX_LINE_BYTES = 256 * 1024;
const SENT_KEEP = 20000;

// ---------------------------------------------------------------- 参数

function parseArgs(argv) {
  const out = { root: null, once: false, flush: false, channel: null, init: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--once') out.once = true;
    else if (a === '--flush') out.flush = true;
    else if (a === '--init') out.init = true;
    else if (a === '--root') { out.root = argv[i + 1] ?? null; i += 1; }
    else if (a.startsWith('--root=')) out.root = a.slice('--root='.length);
    else if (a === '--channel') { out.channel = argv[i + 1] ?? null; i += 1; }
    else if (a.startsWith('--channel=')) out.channel = a.slice('--channel='.length);
    else {
      console.error(`未知参数：${a}`);
      console.error('用法：node watch-ledger.mjs --root <sessions 绝对路径> [--once] [--flush]');
      process.exit(2);
    }
  }
  if (!out.root) {
    console.error('必须给 --root（sessions 目录的绝对路径）');
    process.exit(2);
  }
  if (!/^[A-Za-z]:[\\/]|^\\\\/.test(out.root)) {
    console.error(`--root 只接受绝对路径，收到：${out.root}`);
    process.exit(2);
  }
  out.root = resolve(out.root);
  return out;
}

// ---------------------------------------------------------------- 小工具

function ensureDirs() {
  for (const d of [STATE_DIR, OUTBOX_DIR, join(OUTBOX_DIR)]) mkdirSync(d, { recursive: true });
}

/** 读 JSON 容错：Windows 上别的程序写的配置常带 BOM，直接 JSON.parse 会炸。 */
function readJson(path, fallback) {
  try {
    const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** 原子写：先写 tmp 再 rename，半截文件不会被读到。 */
function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

function appendLine(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`, 'utf8');
}

const dayKey = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
};

// ---------------------------------------------------------------- 哪些事件要喊

const WAKE_RULES = {
  'task.failed': 'rerun',
  'task.blocked': 'rerun',
  'task.unroutable': 'approve',
  'task.pending-approval': 'approve',
  // 派单抛错直接返回 FAILED，不经过 task.failed，漏了就是静默失败
  'task.assign-failed': 'rerun',
  // 会话级（213）与任务级（498）都只写这一条，不写 task.failed
  'conversation.stale': 'rerun',
  'discussion.failed': 'rerun',
  'driver.circuit-tripped': 'approve',
  'artifact.report-format-missing': 'approve',
  'summary.written': 'approve',
};

const SILENT_STEPS = new Set([
  'session.created', 'tasks.decomposed', 'tasks.empty', 'task.assigned', 'task.skipped',
  'task.approved-run', 'task.rejected-by-human', 'resume.start', 'resume.done', 'discussion.done',
  'task.context-failed', 'task.after-hook-failed',
]);

/** 命中就返回 ask（approve/rerun/...），不命中返回 null。 */
export function shouldWake(entry) {
  if (!entry || typeof entry.step !== 'string') return null;
  // 验收不通过只记 task.verified{ok:false}，全仓没有 task.rejected
  if (entry.step === 'task.verified') return entry.ok === false ? 'rerun' : null;
  if (entry.step.startsWith('approval.')) return null;
  if (SILENT_STEPS.has(entry.step)) return null;
  return WAKE_RULES[entry.step] ?? null;
}

const ASK_FALLBACK = { notify: ['知道了'] };

function headlineOf(entry, ask, sessionLabel) {
  const who = sessionLabel ? `「${sessionLabel}」` : '';
  const task = entry.taskId ? `任务 ${entry.taskId}` : '这个会话';
  switch (entry.step) {
    case 'task.verified': return `${who}${task}验收没过：${entry.verdict ?? '看产物'}`;
    case 'task.failed': return `${who}${task}失败了${entry.timeout ? '（超时）' : ''}：${entry.detail ?? '无原因'}`;
    case 'task.blocked': return `${who}${task}卡住了：${entry.reason ?? '看产物里的 BLOCKED'}`;
    case 'task.assign-failed': return `${who}${task}派不出去：${entry.error ?? '无原因'}`;
    case 'conversation.stale': return `${who}${task}绑的对话失效了（${entry.code ?? 'stale'}）`;
    case 'task.pending-approval': return `${who}${task}等你批准才能跑`;
    case 'task.unroutable': return `${who}${task}没派出去：没有可用成员`;
    case 'discussion.failed': return `${who}讨论失败了：${entry.error ?? '无原因'}`;
    case 'driver.circuit-tripped': return `成员 ${entry.driverId ?? '?'} 被熔断：${entry.reason ?? '额度或错误'}`;
    case 'artifact.report-format-missing': return `${who}${task}的产物缺「## 回报」段`;
    case 'summary.written': return `${who}整单跑完了，等你看结论`;
    default: return `${who}${entry.step}`;
  }
}

function buildMessage({ sessionId, sessionLabel, entry, ask }) {
  const artifact = entry.path ?? entry.outputPath ?? null;
  return {
    sessionId,
    sessionLabel: String(sessionLabel ?? sessionId).slice(0, 60),
    step: entry.step,
    taskId: entry.taskId ?? null,
    at: entry.at ?? null,
    headline: headlineOf(entry, ask, String(sessionLabel ?? '').slice(0, 30)),
    ask,
    options: (ASK_OPTIONS[ask] ?? ASK_FALLBACK.notify),
    artifact,
    howToAct: `打开工作台 → 选会话 ${sessionId}${entry.taskId ? ` → 任务 ${entry.taskId}` : ''}`,
  };
}

// ---------------------------------------------------------------- 游标与去重

function loadCursor() {
  const raw = readJson(CURSOR_PATH, {});
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function loadSent() {
  if (!existsSync(SENT_PATH)) return new Set();
  try {
    const lines = readFileSync(SENT_PATH, 'utf8').split('\n').filter(Boolean);
    if (lines.length > 50000) {
      // 超过 5 万行按时间截断，只留后 2 万：文件再大启动就慢了
      const kept = lines.slice(-SENT_KEEP);
      writeFileSync(SENT_PATH, `${kept.join('\n')}\n`, 'utf8');
      return new Set(kept);
    }
    return new Set(lines);
  } catch {
    return new Set();
  }
}

const dedupeKeyOf = (sessionId, entry) =>
  `${sessionId}:${entry.step}:${entry.taskId ?? '-'}:${entry.at ?? ''}`;

// ---------------------------------------------------------------- 通道

async function loadChannel(explicitPath = null) {
  const path = explicitPath ? resolve(explicitPath) : CHANNEL_PATH;
  if (!existsSync(path)) return null;
  const cfg = readJson(path, null);
  if (!cfg || typeof cfg !== 'object' || !cfg.type) return null;
  try {
    const mod = await import(new URL(`./channels/${cfg.type}.mjs`, import.meta.url).href);
    return { cfg, send: mod.send };
  } catch (error) {
    console.error(`通道适配器加载失败（type=${cfg.type}）：${error.message}`);
    return { cfg, send: null };
  }
}

async function deliver(channel, message) {
  if (!channel?.send) return { ok: false, reason: '没有可用通道' };
  try {
    await channel.send(message, channel.cfg);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) };
  }
}

function toPending(message, reason) {
  appendLine(join(OUTBOX_DIR, 'pending.jsonl'), {
    ...message,
    delivered: false,
    attempts: 1,
    failedAt: new Date().toISOString(),
    error: reason,
  });
}

// ---------------------------------------------------------------- 扫账本

/** 某个会话从 offset 往后读增量行；返回新 offset、完整行数组、是否跳过异常行。 */
function readNewLines(file, offset) {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return { offset, lines: [], size: 0, reset: true };
  }
  if (size < offset) return { offset: 0, lines: [], size, reset: true };
  if (size === offset) return { offset, lines: [], size, reset: false };
  const buf = readFileSync(file);
  const slice = buf.subarray(offset, size).toString('utf8');
  const lines = [];
  let consumed = 0;
  for (const raw of slice.split('\n')) {
    // split 的最后一段可能是不完整尾行：没有换行就说明这行还没写完，留到下次
    const withNl = `${raw}\n`;
    if (!slice.slice(consumed).includes('\n')) break;
    consumed += Buffer.byteLength(withNl, 'utf8');
    if (!raw.trim()) continue;
    if (Buffer.byteLength(raw, 'utf8') > MAX_LINE_BYTES) {
      appendLine(SKIPPED_LOG, { at: new Date().toISOString(), file, reason: 'line-too-long' });
      continue;
    }
    try {
      lines.push(JSON.parse(raw));
    } catch {
      appendLine(SKIPPED_LOG, { at: new Date().toISOString(), file, reason: 'bad-json' });
    }
  }
  return { offset: offset + consumed, lines, size, reset: false };
}

function listSessions(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== 'rooms')
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function sessionLabelOf(root, sessionId) {
  try {
    const meta = JSON.parse(readFileSync(join(root, sessionId, 'meta.json'), 'utf8'));
    return String(meta.objective ?? meta.label ?? sessionId).trim() || sessionId;
  } catch {
    return sessionId;
  }
}

/** 一轮扫描；返回这一轮的实际结果（供 --once 与测试用）。 */
export async function scanOnce(root, { channel, channelPath = null, dryRun = false } = {}) {
  ensureDirs();
  const cursor = loadCursor();
  const sent = loadSent();
  const channelInfo = channel ?? await loadChannel(channelPath);
  const result = { scanned: 0, woken: 0, delivered: 0, pending: 0, failed: 0 };

  for (const sessionId of listSessions(root)) {
    const dir = join(root, sessionId);
    if (!existsSync(join(dir, 'meta.json'))) continue;
    const ledger = join(dir, 'ledger.jsonl');
    if (!existsSync(ledger)) continue;
    result.scanned += 1;
    const prev = cursor[sessionId]?.offset ?? 0;
    const read = readNewLines(ledger, prev);
    if (read.reset) appendLine(RESET_LOG, { at: new Date().toISOString(), sessionId, prev });
    if (!read.lines.length) {
      cursor[sessionId] = { offset: read.offset, size: read.size, at: new Date().toISOString() };
      continue;
    }
    const label = sessionLabelOf(root, sessionId);
    for (const entry of read.lines) {
      const ask = shouldWake(entry);
      if (!ask) continue;
      result.woken += 1;
      const message = buildMessage({ sessionId, sessionLabel: label, entry, ask });
      message.text = renderText(message);
      const key = dedupeKeyOf(sessionId, entry);
      if (sent.has(key)) continue;
      if (dryRun) { result.delivered += 1; continue; }
      const out = await deliver(channelInfo, message);
      if (out.ok) {
        result.delivered += 1;
        appendLine(SENT_PATH, key);
        sent.add(key);
      } else {
        result.pending += 1;
        toPending(message, out.reason);
      }
      // 游标只在「已发」或「已落 pending」之后推进（第 2 节顺序）
    }
    if (!dryRun) cursor[sessionId] = { offset: read.offset, size: read.size, at: new Date().toISOString() };
  }

  if (!dryRun) {
    // 目录消失的会话清掉游标项，避免 cursor 无限长
    for (const id of Object.keys(cursor)) {
      if (!existsSync(join(root, id))) delete cursor[id];
    }
    writeJsonAtomic(CURSOR_PATH, cursor);
  }
  return result;
}

/** 补发 pending：成功一条删一条，写回 sent。 */
export async function flushPending({ channel, channelPath = null } = {}) {
  ensureDirs();
  const pendingPath = join(OUTBOX_DIR, 'pending.jsonl');
  if (!existsSync(pendingPath)) return { flushed: 0, left: 0 };
  const channelInfo = channel ?? await loadChannel();
  const sent = loadSent();
  const rows = readFileSync(pendingPath, 'utf8').split('\n').filter(Boolean);
  const left = [];
  let flushed = 0;
  for (const line of rows) {
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const out = await deliver(channelInfo, msg);
    if (out.ok) {
      flushed += 1;
      const key = `${msg.sessionId}:${msg.step}:${msg.taskId ?? '-'}:${msg.at ?? ''}`;
      if (!sent.has(key)) { appendLine(SENT_PATH, key); sent.add(key); }
    } else {
      left.push(line);
    }
  }
  writeFileSync(pendingPath, left.length ? `${left.join('\n')}\n` : '', 'utf8');
  return { flushed, left: left.length };
}

// ---------------------------------------------------------------- 单实例锁

function acquireLock() {
  ensureDirs();
  if (existsSync(LOCK_PATH)) {
    const prev = readJson(LOCK_PATH, null);
    const pid = Number(prev?.pid ?? 0);
    if (pid > 0) {
      try {
        process.kill(pid, 0); // 发信号 0 只探活，不真杀
        console.error(`已有哨兵在跑（pid ${pid}，启动于 ${prev.startedAt ?? '?'}）`);
        process.exit(3);
      } catch { /* 进程已不在，抢锁 */ }
    }
  }
  writeJsonAtomic(LOCK_PATH, { pid: process.pid, startedAt: new Date().toISOString() });
  const release = () => {
    try {
      const cur = readJson(LOCK_PATH, null);
      if (Number(cur?.pid) === process.pid) writeFileSync(LOCK_PATH, '', 'utf8');
    } catch { /* 退出阶段忽略 */ }
  };
  process.on('exit', release);
  process.on('SIGINT', () => { release(); process.exit(0); });
  process.on('SIGTERM', () => { release(); process.exit(0); });
}

// ---------------------------------------------------------------- 主流程

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!existsSync(args.root)) {
    console.error(`root 不存在：${args.root}`);
    process.exit(2);
  }
  ensureDirs();
  if (args.init) {
    // 首次启动：把游标推到每个账本当前末尾但不发消息，免得把历史失败一次性喊一遍
    const cursor = {};
    let n = 0;
    for (const sessionId of listSessions(args.root)) {
      const dir = join(args.root, sessionId);
      if (!existsSync(join(dir, 'meta.json'))) continue;
      const ledger = join(dir, 'ledger.jsonl');
      if (!existsSync(ledger)) continue;
      try {
        const st = statSync(ledger);
        cursor[sessionId] = { offset: st.size, size: st.size, at: new Date().toISOString() };
        n += 1;
      } catch { /* 读不到就跳过 */ }
    }
    writeJsonAtomic(CURSOR_PATH, cursor);
    console.log(`init: 已把 ${n} 个会话的游标推到现在，不会喊历史事件`);
    process.exit(0);
  }
  if (args.flush) {
    const r = await flushPending({ channelPath: args.channel });
    console.log(`flush: 补发 ${r.flushed} 条，剩 ${r.left} 条`);
  }
  if (args.once) {
    const r = await scanOnce(args.root, { channelPath: args.channel });
    console.log(`once: 扫 ${r.scanned} 个会话，命中 ${r.woken} 条，发出 ${r.delivered}，落 pending ${r.pending}`);
    process.exit(0);
  }
  acquireLock();
  console.log(`哨兵启动：root=${args.root} pid=${process.pid}`);
  await scanOnce(args.root, { channelPath: args.channel });
  setInterval(() => { scanOnce(args.root, { channelPath: args.channel }).catch((e) => console.error(`扫描失败：${e.message}`)); }, 1000);
  try {
    watch(args.root, { persistent: true }, () => {
      scanOnce(args.root).catch((e) => console.error(`扫描失败：${e.message}`));
    });
  } catch (error) {
    console.error(`fs.watch 不可用（靠 1s 定时兜底）：${error.message}`);
  }
  process.on('SIGINT', () => { try { unwatchFile(args.root); } catch { /* 忽略 */ } process.exit(0); });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`哨兵异常退出：${error?.stack ?? error}`);
    process.exit(1);
  });
}
