#!/usr/bin/env node
/**
 * 求助命令：agent 在对话里卡住时，用它向另一个成员求助，同步拿回答案。
 *
 *   node scripts/ask.mjs <被求助成员> "<问题>" --from <自己的名字> [选项]
 *
 * 选项（放在问题后面）：
 *   --context-file <路径>   补充材料（报错原文、已试过的做法），拼在问题后面，最多 4000 字
 *   --format direct|quick   会议形式。direct 回答完整但慢；quick 只给 1–3 句，约 10–30 秒。默认读配置，没有就用 direct
 *   --conversation <id>     被求助成员的专用对话。不填则读 config/ask-helpers.json，再没有就用该成员默认绑定的对话
 *   --timeout <秒>          等回答的上限，默认 300
 *   --dry-run               只检查（面板、成员可用、限额），不建房、不提问、不记账
 *   --json                  输出 JSON
 *   --port <端口>           面板端口；默认读 sessions/.panel-port.json，再从 7788 试探
 *
 * 做了什么：在会议厅开一个两席小房——求助方是「本人席位」，由本命令代为发言；被求助方是目标成员。
 * 问题作为第一句发言，等对方发言，把它打印到标准输出。全程在面板会议厅里留有记录，你随时看得见。
 *
 * 三条硬规矩，都在这里强制，不靠 prompt 自觉：
 *   1. 不能问自己（同一个执行者）。
 *   2. 深度只有一层：你正在回答别人的求助时，不能再转手求助。
 *   3. 限额：同一个求助方在窗口内最多 N 次（默认 30 分钟 5 次）。
 *
 * 退出码：0 拿到回答；1 出错或被拒；2 等待超时（房间还在，面板里能看）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const ROOT = process.env.AGENT_COLLAB_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER = join(ROOT, 'sessions', '.ask-ledger.jsonl');
const CONFIG = join(ROOT, 'config', 'ask-helpers.json');

/** 内置名单：config/ask-helpers.json 里的同名条目会覆盖它。名字不区分大小写，也认 driverId。 */
const DEFAULT_HELPERS = {
  豆包: { driverId: 'doubao' },
  千问: { driverId: 'qwenwork-ui' },
  WorkBuddy: { driverId: 'workbuddy-ui' },
  DSH: { driverId: 'dsh' },
};
const DEFAULT_LIMITS = { maxPerWindow: 5, windowMinutes: 30, timeoutSec: 300 };
const MAX_QUESTION = 3000;
const MAX_CONTEXT = 4000;
const BOOLEAN_FLAGS = new Set(['json', 'dry-run']);

class AskError extends Error {
  constructor(message, code = 'ask-failed', exitCode = 1) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => process.stderr.write(`[ask] ${msg}\n`);

// ------------------------------------------------------------------ 参数

const args = process.argv.slice(2);
const positional = [];
const options = {};
for (let i = 0; i < args.length; i++) {
  if (!args[i].startsWith('--')) {
    positional.push(args[i]);
    continue;
  }
  const name = args[i].slice(2);
  if (BOOLEAN_FLAGS.has(name)) {
    options[name] = true;
    continue;
  }
  const hasValue = i + 1 < args.length && !args[i + 1].startsWith('--');
  options[name] = hasValue ? args[i + 1] : true;
  if (hasValue) i++;
}
const flag = (name, fallback = null) => (
  options[name] !== undefined && options[name] !== true && options[name] !== '' ? options[name] : fallback
);

// ------------------------------------------------------------------ 配置与成员

function loadConfig() {
  let raw = {};
  try {
    if (existsSync(CONFIG)) raw = JSON.parse(readFileSync(CONFIG, 'utf8'));
  } catch (e) {
    throw new AskError(`config/ask-helpers.json 读不了：${e.message}`, 'bad-config');
  }
  return {
    helpers: { ...DEFAULT_HELPERS, ...(raw.helpers ?? {}) },
    limits: { ...DEFAULT_LIMITS, ...(raw.limits ?? {}) },
    format: raw.format === 'quick' ? 'quick' : 'direct',
  };
}

function resolveMember(raw, helpers) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key) return null;
  for (const [name, h] of Object.entries(helpers)) {
    if (name.toLowerCase() === key || String(h.driverId ?? '').toLowerCase() === key) {
      return { name, driverId: h.driverId ?? null, conversationId: String(h.conversationId ?? '').trim() };
    }
  }
  return null;
}

/** 同一个成员：两边都有 driverId 就比 driverId，否则比名字。 */
function sameMember(a, b) {
  if (a?.driverId && b?.driverId) return a.driverId === b.driverId;
  return String(a?.name ?? '') === String(b?.name ?? '');
}

// ------------------------------------------------------------------ 台账（深度与限额）

function readLedger() {
  if (!existsSync(LEDGER)) return [];
  return readFileSync(LEDGER, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

function writeLedger(rec) {
  mkdirSync(dirname(LEDGER), { recursive: true });
  appendFileSync(LEDGER, `${JSON.stringify(rec)}\n`);
}

function inFlight(entries, nowMs, staleMs) {
  const ended = new Set(entries.filter((e) => e.kind === 'end').map((e) => e.id));
  return entries.filter((e) => e.kind === 'start' && !ended.has(e.id) && nowMs - Date.parse(e.at) < staleMs);
}

function checkGuards({ asker, helper, limits, timeoutSec }) {
  if (sameMember(asker, helper)) {
    throw new AskError(`不能问自己（${asker.name}）。要找别的成员求助。`, 'self-ask');
  }
  const now = Date.now();
  const entries = readLedger();

  // 深度只有一层：有人正在向「我」求助，我就只能回答，不能再转手求助。
  const active = inFlight(entries, now, (timeoutSec + 120) * 1000);
  if (active.some((e) => sameMember(e.to, asker))) {
    throw new AskError(
      `你正在回答别人的求助，不能再转手求助（深度只有一层）。请直接回答，或者在回答里说明你缺什么。`,
      'depth-exceeded',
    );
  }

  // 限额：同一个求助方在窗口内的次数
  const windowMs = limits.windowMinutes * 60 * 1000;
  const mine = entries.filter((e) => e.kind === 'start' && sameMember(e.from, asker) && now - Date.parse(e.at) < windowMs);
  if (mine.length >= limits.maxPerWindow) {
    const frees = Math.ceil((Date.parse(mine[0].at) + windowMs - now) / 60000);
    throw new AskError(
      `求助次数到上限了：${limits.windowMinutes} 分钟内已求助 ${mine.length} 次（上限 ${limits.maxPerWindow}）。约 ${Math.max(frees, 1)} 分钟后恢复；现在请自己先想办法，或者告诉用户你卡在哪。`,
      'rate-limited',
    );
  }
}

// ------------------------------------------------------------------ 面板

async function findPanel(explicitPort) {
  if (explicitPort) {
    return (await probePanel(Number(explicitPort))) ?? throwPortError([Number(explicitPort)]);
  }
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
  return throwPortError(ports);
}

function throwPortError(ports) {
  const list = ports.filter((p) => Number.isInteger(p) && p > 0);
  const range = list.length > 1 ? `${list[0]}-${list[list.length - 1]}` : (list[0] ?? '指定端口');
  throw new AskError(`找不到在跑的面板（试了 ${range}）。先启动工作台。`, 'no-panel');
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
    const j = JSON.parse(readFileSync(join(ROOT, 'sessions', '.panel-port.json'), 'utf8'));
    return Number.isInteger(j?.port) ? j.port : null;
  } catch {
    return null;
  }
}

async function api(base, path, { method = 'GET', body, timeout = 15000 } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new AskError(j.error ?? `${res.status} ${res.statusText}`, 'api');
  return j;
}

// ------------------------------------------------------------------ 提问与等回答

function buildQuestion({ from, question, context, format }) {
  const lines = [`【求助】来自 ${from}。你是被求助方：请直接回答，不要再向别的成员求助。`, '', question.trim()];
  if (context) lines.push('', '【补充材料】', context);
  if (format === 'direct') lines.push('', '请给：结论 + 依据；没把握的地方直接说没把握。');
  return lines.join('\n');
}

async function submitQuestion(base, roomId, text, deadline) {
  while (Date.now() < deadline) {
    const j = await api(base, `/api/room/manual?id=${encodeURIComponent(roomId)}`);
    const p = j.pending;
    if (p?.actionId) {
      await api(base, '/api/room/speak', {
        method: 'POST',
        body: { roomId, actorId: p.actorId, actionId: p.actionId, content: text },
      });
      return;
    }
    await sleep(800);
  }
  throw new AskError('等不到求助方席位开口，房间可能没起来。去面板会议厅看一眼。', 'no-pending', 2);
}

const speechText = (e) => String(e?.payload?.content ?? e?.payload?.text ?? '').trim();

async function waitAnswer(base, roomId, helperName, deadline) {
  let deadPolls = 0;
  while (Date.now() < deadline) {
    const j = await api(base, `/api/room?id=${encodeURIComponent(roomId)}`);
    const events = Array.isArray(j.events) ? j.events : [];
    const seat = (j.room?.participants ?? []).find((p) => p.name === helperName)?.id;
    const spoken = events.filter((e) => e.type === 'speech' && e.actorId === seat && speechText(e)).pop();
    if (spoken) return speechText(spoken);
    // 房间已经收尾、或后台没在跑了却没有发言：对方没答上来
    deadPolls = j.run?.live === false ? deadPolls + 1 : 0;
    if (events.some((e) => e.type === 'game.ended') || deadPolls >= 6) {
      throw new AskError(`${helperName} 没有给出回答（房间已结束）。去面板会议厅看房间 ${roomId} 的失败原因。`, 'no-answer');
    }
    await sleep(1500);
  }
  throw new AskError(`等了太久，${helperName} 还没回答。房间 ${roomId} 还在，面板会议厅里能看到进度。`, 'timeout', 2);
}

// ------------------------------------------------------------------ 主流程

async function main() {
  const [helperRaw, questionRaw] = positional;
  const from = flag('from');
  if (!helperRaw || !questionRaw || !from) {
    throw new AskError('用法：ask.mjs <被求助成员> "<问题>" --from <自己的名字> [--context-file 路径] [--format direct|quick]', 'usage');
  }
  const cfg = loadConfig();
  const helper = resolveMember(helperRaw, cfg.helpers);
  if (!helper) {
    throw new AskError(`不认识的成员：${helperRaw}。可问：${Object.keys(cfg.helpers).join('、')}`, 'unknown-helper');
  }
  const asker = resolveMember(from, cfg.helpers) ?? { name: String(from).trim(), driverId: null, conversationId: '' };
  const timeoutSec = Math.max(5, Number(flag('timeout', cfg.limits.timeoutSec)) || cfg.limits.timeoutSec);
  const format = flag('format', cfg.format) === 'quick' ? 'quick' : 'direct';
  const conversationId = String(flag('conversation', helper.conversationId) ?? '').trim();

  const question = String(questionRaw).trim();
  if (!question) throw new AskError('问题不能为空', 'usage');
  if (question.length > MAX_QUESTION) {
    throw new AskError(`问题超过 ${MAX_QUESTION} 字。把长材料放进文件，用 --context-file 传，问题本身写短。`, 'question-too-long');
  }
  let context = '';
  const contextFile = flag('context-file');
  if (contextFile) {
    try {
      context = readFileSync(contextFile, 'utf8').trim();
    } catch (e) {
      throw new AskError(`补充材料读不了：${e.message}`, 'bad-context');
    }
    if (context.length > MAX_CONTEXT) {
      context = `${context.slice(0, MAX_CONTEXT)}\n…（材料过长，已截断到 ${MAX_CONTEXT} 字）`;
      log(`补充材料超过 ${MAX_CONTEXT} 字，已截断`);
    }
  }

  checkGuards({ asker, helper, limits: cfg.limits, timeoutSec });

  const base = await findPanel(flag('port'));

  // 先确认对方在线：不在线就当场告诉你，别建一个注定卡住的房
  try {
    const { drivers } = await api(base, '/api/drivers', { timeout: 20000 });
    const d = (drivers ?? []).find((x) => x.id === helper.driverId);
    if (!d) throw new AskError(`成员 ${helper.name}（${helper.driverId}）没在面板里启用。`, 'no-driver');
    if (d.ok === false) {
      throw new AskError(`成员 ${helper.name} 现在不可用：${String(d.detail ?? '').slice(0, 160)}`, 'unavailable');
    }
  } catch (e) {
    if (e instanceof AskError && e.code !== 'api') throw e;
    // 面板没有这个接口或暂时读不到：跳过预检，建房时服务端还会再探一次
  }

  if (options['dry-run']) {
    const plan = {
      ok: true,
      dryRun: true,
      from: asker.name,
      to: helper.name,
      driverId: helper.driverId,
      format,
      conversationId: conversationId || '（该成员默认绑定的对话）',
      timeoutSec,
    };
    console.log(options.json ? JSON.stringify(plan, null, 2) : `检查通过：${asker.name} → ${helper.name}（${helper.driverId}），形式 ${format}，对话 ${plan.conversationId}`);
    return;
  }

  const askId = `ask-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  writeLedger({
    kind: 'start', id: askId, at: new Date().toISOString(),
    from: { name: asker.name, driverId: asker.driverId },
    to: { name: helper.name, driverId: helper.driverId },
  });
  const startedAt = Date.now();
  const deadline = startedAt + timeoutSec * 1000;
  let status = 'error';
  try {
    const snippet = question.replace(/\s+/g, ' ').slice(0, 60);
    const room = await api(base, '/api/rooms', {
      method: 'POST',
      timeout: 60000,
      body: {
        topic: `求助｜${asker.name} → ${helper.name}：${snippet}`,
        format,
        passes: 1,
        members: [
          { name: asker.name, driverId: 'manual', title: '求助方' },
          { name: helper.name, driverId: helper.driverId, title: '被求助方', ...(conversationId ? { conversationId } : {}) },
        ],
      },
    });
    const roomId = room.roomId ?? room.id;
    if (!roomId) throw new AskError('面板没有返回房间号', 'no-room');
    log(`已向 ${helper.name} 提问（房间 ${roomId}），等待回答，最长 ${timeoutSec} 秒…`);

    await submitQuestion(base, roomId, buildQuestion({ from: asker.name, question, context, format }), deadline);
    const answer = await waitAnswer(base, roomId, helper.name, deadline);
    status = 'ok';

    const seconds = Math.round((Date.now() - startedAt) / 1000);
    if (options.json) {
      console.log(JSON.stringify({ ok: true, from: asker.name, to: helper.name, roomId, seconds, answer }, null, 2));
    } else {
      console.log(`【${helper.name} 的回答】\n${answer}\n\n（会议厅房间 ${roomId}，用时 ${seconds} 秒。这是对方的意见，不是事实：采用前请自己核实。）`);
    }
  } catch (e) {
    status = e instanceof AskError && e.code === 'timeout' ? 'timeout' : 'error';
    throw e;
  } finally {
    writeLedger({ kind: 'end', id: askId, at: new Date().toISOString(), status });
  }
}

try {
  await main();
} catch (e) {
  if (options.json) {
    console.log(JSON.stringify({ ok: false, code: e.code ?? 'error', error: e.message }, null, 2));
  } else {
    console.error(`[ask] ${e.message}`);
  }
  process.exit(e.exitCode ?? 1);
}
