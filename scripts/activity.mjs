#!/usr/bin/env node
/**
 * 任务动态的命令行入口：给只会走接口的 agent 用。

 *   node scripts/activity.mjs show <会话号> [--json]
 *   node scripts/activity.mjs note <会话号> --text "留言内容" [--by 署名] [--task 任务号]

 * 都通过在跑的面板接口完成，面板没启动会直接报错。端口默认读面板写下的端口文件，
 * 读不到再从 7788 起试探；也可以用 --port 指定。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatChange } from '../src/panel/activity.mjs';

const args = process.argv.slice(2);
const cmd = args[0] ?? 'show';
/** 命令名之后的部分：以 -- 开头的是选项，后面跟的不是选项就是它的值（--json 这种不带值）；其余是位置参数（会话号）。 */
const positional = [];
const options = {};
for (let i = 1; i < args.length; i++) {
  if (args[i].startsWith('--')) {
    const hasValue = i + 1 < args.length && !args[i + 1].startsWith('--');
    options[args[i].slice(2)] = hasValue ? args[i + 1] : true;
    if (hasValue) i++;
  } else {
    positional.push(args[i]);
  }
}
function flag(name, fallback = null) {
  return options[name] !== undefined && options[name] !== '' ? options[name] : fallback;
}

const KIND = { assigned: '分派', change: '改动', blocked: '受阻', failed: '失败', note: '留言', decision: '人工决定' };

async function findPanel(explicit) {
  if (explicit) return (await probePanel(Number(explicit))) ?? throwPortError([Number(explicit)]);
  const recorded = readRecordedPort();
  if (recorded) {
    const base = await probePanel(recorded);
    if (base) return base;
  }
  const ports = Array.from({ length: 10 }, (_, i) => 7788 + i);
  for (const p of ports) {
    const base = await probePanel(p);
    if (base) return base;
  }
  throwPortError(ports);
}

function throwPortError(ports) {
  const list = ports.map(Number).filter((p) => Number.isInteger(p) && p > 0);
  const range = list.length > 1 ? `${list[0]}-${list[list.length - 1]}` : (list[0] ?? '指定端口');
  throw new Error(`找不到在跑的面板（试了 ${range}）。先启动工作台。`);
}

async function probePanel(port) {
  if (!Number.isInteger(port) || port <= 0) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return null;
    const j = await r.json();
    if (j && Object.prototype.hasOwnProperty.call(j, 'lock')) return `http://127.0.0.1:${port}`;
  } catch { /* 这个端口没有面板 */ }
  return null;
}

function readRecordedPort() {
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'sessions', '.panel-port.json');
    const j = JSON.parse(readFileSync(file, 'utf8'));
    return Number.isInteger(j?.port) ? j.port : null;
  } catch {
    return null;
  }
}

function hhmm(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function printLine(r) {
  const head = `${hhmm(r.at)}  ${KIND[r.kind] ?? r.kind}`;
  if (r.kind === 'assigned') return `${head}  ${r.taskId} → ${r.actor ?? '?'}`;
  if (r.kind === 'note') return `${head}  ${r.summary}（${r.actor ?? '未署名'}${r.taskId ? `，关于 ${r.taskId}` : ''}）`;
  if (r.kind === 'decision') {
    return `${head}  ${r.taskId} ${r.decision === 'reject' ? '拒绝' : '批准'}（${r.actor ?? '?'}）${r.summary ? `：${r.summary}` : ''}`;
  }
  const verdict = r.kind === 'change' ? (r.acceptance === 'passed' ? '验收通过' : '验收不通过') : '';
  const lines = [`${head}  ${r.taskId}（${r.actor ?? '无成员'}${verdict ? `，${verdict}` : ''}）`];
  if (r.collectError) lines.push(`        改动：采集失败：${r.collectError}`);
  else if (r.files?.length) lines.push(`        改动：${r.files.map(formatChange).join('、')}`);
  if (r.outOfScope?.length) lines.push(`        范围外改动：${r.outOfScope.join('、')}`);
  if (r.kind !== 'change') lines.push(`        原因：${r.summary ?? '未写原因'}`);
  else {
    lines.push(`        结论：${r.summary || '未提供说明'}`);
    if (r.reportPath) lines.push(`        报告：${r.reportPath}`);
  }
  return lines.join('\n');
}

try {
  const sessionId = positional[0];
  if (!sessionId) throw new Error(`用法：activity.mjs ${cmd === 'note' ? 'note <会话号> --text "留言"' : 'show <会话号>'}`);
  const base = await findPanel(flag('port'));
  if (cmd === 'show') {
    const r = await fetch(`${base}/api/session?id=${encodeURIComponent(sessionId)}`, { signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? `${r.status} ${r.statusText}`);
    const activity = j.activity ?? [];
    if (options.json === true) {
      console.log(JSON.stringify(activity, null, 2));
    } else {
      console.log(`会话 ${sessionId}  目标：${j.objective ?? '（未记录）'}`);
      if (!activity.length) console.log('还没有动态记录');
      for (const rec of activity) console.log(printLine(rec));
    }
  } else if (cmd === 'note') {
    const text = flag('text');
    if (!text || !text.trim()) throw new Error('note 需要 --text <留言内容>');
    const res = await fetch(`${base}/api/session/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, text, by: flag('by'), taskId: flag('task') }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error ?? `${res.status} ${res.statusText}`);
    console.log(`已留言：${j.note.summary}（${j.note.actor}）`);
  } else {
    throw new Error(`未知命令：${cmd}（可用 show / note）`);
  }
} catch (e) {
  console.error(`[activity] ${e.message}`);
  process.exit(1);
}
