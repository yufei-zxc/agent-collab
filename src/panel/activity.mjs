#!/usr/bin/env node
/**
 * 任务动态（进度共享）—— 让下一位成员知道「之前谁改了什么、还剩什么没做」。
 *
 * 对应 docs/工作台优化与任务动态方案-20261206.md 第 2 节。三条规矩：
 *  - 以机器采集为准，成员的自述只作说明：改动清单来自任务前后的两次快照相减，
 *    成员写的「## 回报 / 结论」只用来解释为什么改；
 *  - 快照一律异步串行，排在同一条队列里。第一次快照在成员开始执行之前完成（会等），
 *    之后每条任务结束时再补一次（不等，不拖慢下一位成员接单）；
 *  - 采集失败只记原因，不影响验收、不影响派单。
 *
 * 快照方式：改动目录是 git 仓库时读 git status 和 git diff --numstat（不暂存、不提交）；
 * 不是 git 仓库时对目录下的文件算哈希。两种方式都有数量和体积上限，大目录不会把面板拖死。
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 每个会话一份，追加写入会话目录。 */
export const ACTIVITY_FILE = 'activity.jsonl';
/** 注入指令的进度摘要的长度上限（字符数）。 */
export const MAX_SUMMARY_CHARS = 4000;
/** 一次快照最多记多少个文件。 */
export const MAX_SNAPSHOT_FILES = 2000;
/** 哈希方式最多走多少个目录项，防止把整块硬盘走一遍。 */
export const MAX_WALK_ENTRIES = 20000;
/** 单个文件超过这个体积只记体积，不算内容哈希。 */
export const MAX_HASH_BYTES = 2 * 1024 * 1024;
/** 一次快照读文件内容的总预算，超过后其余文件只记体积。 */
const MAX_TOTAL_HASH_BYTES = 64 * 1024 * 1024;
/** 哈希方式不进入的目录。 */
const SKIP_DIRS = new Set(['.git', 'node_modules']);

export const ACTIVITY_KINDS = ['assigned', 'change', 'blocked', 'failed', 'note', 'decision'];
const KINDS = new Set(ACTIVITY_KINDS);
const GIT_OPTS = { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30000 };
const SUMMARY_HEAD = '【进度共享｜开始前先读】';

const toPosix = (p) => String(p).replace(/\\/g, '/');

function hhmm(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ------------------------------------------------------------------ 记录的读写

/** 追加一条动态记录。类型不在清单里、或会话目录为空时抛错，由调用方决定怎么处理。 */
export function appendActivity(sessionDir, record) {
  if (!sessionDir || typeof sessionDir !== 'string') throw new Error('appendActivity 需要会话目录');
  if (!record || typeof record !== 'object' || !KINDS.has(record.kind)) {
    throw new Error(`未知的动态类型：${record?.kind ?? '(空)'}`);
  }
  const line = JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n';
  appendFileSync(join(sessionDir, ACTIVITY_FILE), line, 'utf8');
  return record;
}

/** 读出会话的全部动态。坏行跳过，不让一行坏数据挡住整个时间线。 */
export function readActivity(sessionDir) {
  const file = join(sessionDir, ACTIVITY_FILE);
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === 'object') out.push(rec);
    } catch { /* 跳过坏行 */ }
  }
  return out;
}

/**
 * 取产物「## 回报」一节里「结论」那一行，最多 200 字。
 * 取不到返回空串，由调用方写「未提供说明」。不看成员自己说「做完了」。
 */
export function extractConclusion(text) {
  if (typeof text !== 'string' || !text) return '';
  const lines = text.split(/\r?\n/);
  let inside = false;
  for (const line of lines) {
    if (/^#{1,6}\s*回报/.test(line.trim())) { inside = true; continue; }
    if (inside && /^#{1,6}\s/.test(line.trim())) break;
    if (!inside) continue;
    const m = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?结论(?:\*\*)?\s*[:：]\s*(.+)$/);
    if (m) return m[1].trim().replace(/\*\*/g, '').slice(0, 200);
  }
  return '';
}

// ------------------------------------------------------------------ 快照

/**
 * 这条任务要看哪个目录。
 * 任务没填 workspace 时看会话的 artifacts 目录：这时「改了什么」就是新写了哪些产物。
 * 会话目录如果落在改动目录里面，它自己不算改动（动态记录、账本都在里面，一直在变）。
 */
export function scopeOf(task, sessionDir) {
  const workspace = task?.workspace ? resolve(task.workspace) : join(sessionDir, 'artifacts');
  const allowedPaths = Array.isArray(task?.allowedPaths) ? task.allowedPaths.map(toPosix) : [];
  const rel = toPosix(relative(workspace, sessionDir));
  const ignore = rel && !rel.startsWith('..') ? [`${rel.replace(/\/+$/, '')}/`] : [];
  return { workspace, allowedPaths, ignore, explicit: Boolean(task?.workspace) };
}

function isIgnored(path, ignore) {
  return ignore.some((pre) => path === pre || path.startsWith(pre));
}

/** 文本文件数行数；含 NUL 字节判为二进制，返回 null。 */
function countLines(buf) {
  if (buf.length === 0) return 0;
  if (buf.subarray(0, 8000).includes(0)) return null;
  let lines = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) lines++;
  return buf[buf.length - 1] === 10 ? lines : lines + 1;
}

function readSmall(abs, budget) {
  const st = statSync(abs, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return null;
  if (st.size > MAX_HASH_BYTES || budget.left <= 0) {
    return { hash: `size:${st.size}`, lines: null };
  }
  try {
    const buf = readFileSync(abs);
    budget.left -= buf.length;
    return { hash: createHash('sha1').update(buf).digest('hex'), lines: countLines(buf) };
  } catch {
    return null;
  }
}

/**
 * git 仓库：读工作区状态和相对 HEAD 的增删行数。
 * 每启动一次 git 在本机大约要 0.2 秒，所以这里只启动两到三次：
 * 仓库位置（同一目录只查一次）、状态（顺带取当前提交号）、有已跟踪文件被改过时再查一次行数。
 */
async function snapshotGit(scope) {
  const { workspace } = scope;
  let top = scope.repo?.top;
  let prefix = scope.repo?.prefix;
  if (top === undefined) {
    const out = (await execFileAsync('git', ['-C', workspace, 'rev-parse', '--show-toplevel', '--show-prefix'], GIT_OPTS)).stdout.split(/\r?\n/);
    top = toPosix((out[0] ?? '').trim());
    prefix = toPosix((out[1] ?? '').trim());
  }
  // 一律在仓库根目录下运行。实测 git 2.55：在子目录里运行时，第一版格式输出的路径相对仓库根目录，
  // 第二版却相对当前目录，两种混着用容易算错；固定在根目录运行，路径就只有一种含义。
  const run = (args) => execFileAsync('git', ['-c', 'core.quotepath=false', '-C', top, ...args], GIT_OPTS);
  const pathspec = prefix ? [prefix.replace(/\/$/, '')] : ['.'];

  /** git 输出的路径相对仓库根目录，换成相对工作目录的路径；不在工作目录下的不记。 */
  const toRel = (raw) => {
    const p = toPosix(raw.trim());
    if (prefix && !p.startsWith(prefix)) return null;
    return prefix ? p.slice(prefix.length) : p;
  };
  /**
   * 两个状态位：前一位是暂存区相对上次提交，后一位是工作目录相对暂存区。
   * 工作目录里已经没有这个文件就算删除；其余情况新增优先，再是删除，都算修改。
   */
  const statusOf = (xy) => {
    const [x, y] = xy;
    if (y === 'D') return 'D';
    if (x === '?' || y === '?') return '?';
    if (x === 'A' || y === 'A') return 'A';
    if (x === 'D') return 'D';
    return 'M';
  };

  const files = new Map();
  /** 改名的文件：新路径 → 原路径 */
  const renames = new Map();
  let truncated = false;
  let commit = null;
  let trackedChanged = false;
  const { stdout: statusOut } = await run(['status', '--porcelain=v2', '--branch', '-uall', '--', ...pathspec]);
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line) continue;
    const kind = line[0];
    if (kind === '#') {
      if (line.startsWith('# branch.oid ')) {
        const oid = line.slice('# branch.oid '.length).trim();
        commit = oid && oid !== '(initial)' ? oid.slice(0, 7) : null;
      }
      continue;
    }
    let status;
    let raw;
    let renamedFrom = null;
    if (kind === '?') {
      status = '?';
      raw = line.slice(2);
    } else if (kind === '1' || kind === 'u') {
      const parts = line.split(' ');
      status = statusOf(parts[1] ?? '');
      raw = parts.slice(kind === '1' ? 8 : 10).join(' ');
    } else if (kind === '2') {
      // 改名或复制：记录的是「新路径<TAB>原路径」，改动记在新路径上
      const rest = line.split(' ').slice(9).join(' ');
      const tab = rest.indexOf('\t');
      status = statusOf(line.split(' ')[1] ?? '');
      raw = tab < 0 ? rest : rest.slice(0, tab);
      renamedFrom = tab < 0 ? null : toRel(rest.slice(tab + 1));
    } else {
      continue; // '!' 是被忽略的文件
    }
    const path = toRel(raw);
    if (!path || isIgnored(path, scope.ignore)) continue;
    if (files.size >= MAX_SNAPSHOT_FILES) { truncated = true; break; }
    if (status !== '?') trackedChanged = true;
    files.set(path, { status, added: null, deleted: null, lines: null });
    if (renamedFrom) renames.set(path, renamedFrom);
  }
  if (trackedChanged) {
    try {
      const { stdout: numOut } = await run(['diff', '--numstat', 'HEAD', '--', ...pathspec]);
      for (const line of numOut.split(/\r?\n/)) {
        const [a, d, raw] = line.split('\t');
        if (raw === undefined) continue;
        // 改名的文件在行数统计里写成「目录/{原名 => 新名}」，换成实际的新路径
        const moved = /^(.*)\{.* => (.*)\}(.*)$/.exec(raw);
        const p = moved ? `${moved[1]}${moved[2]}${moved[3]}` : raw;
        const entry = files.get(toRel(p));
        if (!entry) continue;
        if (a === '-' || d === '-') { entry.binary = true; continue; }
        entry.added = Number(a) || 0;
        entry.deleted = Number(d) || 0;
      }
    } catch { /* 空仓库等情况没有差异可比，按状态记 */ }
  }
  const budget = { left: MAX_TOTAL_HASH_BYTES };
  for (const [path, entry] of files) {
    if (entry.status !== '?') continue;
    const info = readSmall(join(workspace, path), budget);
    if (info) entry.lines = info.lines;
  }
  return { mode: 'git', root: top, prefix, files, renames, commit, truncated, error: null };
}

/** 不是 git 仓库：对工作目录下的文件算哈希。 */
function snapshotHash(scope) {
  const { workspace } = scope;
  const files = new Map();
  const budget = { left: MAX_TOTAL_HASH_BYTES };
  let truncated = false;
  let visited = 0;
  const add = (rel, abs) => {
    const info = readSmall(abs, budget);
    if (!info) return true;
    if (files.size >= MAX_SNAPSHOT_FILES) { truncated = true; return false; }
    files.set(rel, { status: '?', hash: info.hash, lines: info.lines });
    return true;
  };
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (++visited > MAX_WALK_ENTRIES) { truncated = true; return; }
      if (ent.isSymbolicLink()) continue;
      const abs = join(dir, ent.name);
      const rel = toPosix(relative(workspace, abs));
      if (isIgnored(rel, scope.ignore)) continue;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(abs);
        continue;
      }
      if (!add(rel, abs)) return;
    }
  };
  walk(workspace);
  return { mode: 'hash', root: workspace, files, commit: null, truncated, error: null };
}

/**
 * 给一个目录拍快照。目录不存在、git 出错等情况不抛错，返回 error 写明原因。
 * git 不可用或目录不是仓库时退回哈希方式。
 */
export async function takeSnapshot(scope) {
  const { workspace } = scope;
  let st = null;
  try { st = statSync(workspace, { throwIfNoEntry: false }); } catch { st = null; }
  if (!st || !st.isDirectory()) {
    return { mode: null, root: workspace, files: new Map(), commit: null, truncated: false, error: `改动目录不存在或不是目录：${workspace}` };
  }
  try {
    return await snapshotGit(scope);
  } catch (gitError) {
    // 不是 git 仓库（或本机没有 git）时走哈希；其他 git 错误同样退回哈希，原因写明
    const fallbackReason = gitError?.code === 'ENOENT'
      ? '本机没有 git，改用文件哈希'
      : `改动目录按 git 读取失败（${String(gitError?.stderr ?? gitError?.message ?? '').trim().split('\n')[0].slice(0, 120)}），改用文件哈希`;
    try {
      return { ...snapshotHash(scope), fallbackReason };
    } catch (error) {
      return { mode: null, root: workspace, files: new Map(), commit: null, truncated: false, error: `${fallbackReason}；哈希采集也失败：${error?.message ?? String(error)}` };
    }
  }
}

function inScope(path, allowedPaths) {
  if (!allowedPaths?.length) return true;
  return allowedPaths.some((p) => path === p || path.startsWith(`${p}/`));
}

/**
 * 两次快照相减，得到这段时间里的改动。
 * files 是允许范围内的改动，outOfScope 是范围外的改动（没填 allowedPaths 时恒为空）。
 */
export function diffSnapshots(before, after, allowedPaths = []) {
  const files = [];
  const outOfScope = [];
  // git 记下了哪些文件是改名来的：新路径 → 原路径。改名只记在新路径那一条上
  const renamedFrom = new Map(after?.renames ?? []);
  const renamedAway = new Set(renamedFrom.values());
  /** 增删行数；没统计行数的新文件用文件行数代替 */
  const linesOf = (e) => e.added ?? e.lines ?? 0;
  /** 现在工作目录里还有没有这个文件 */
  const live = (e) => e.status !== 'D';
  const keys = new Set([...(before?.files?.keys() ?? []), ...(after?.files?.keys() ?? [])]);
  for (const path of keys) {
    const b = before?.files?.get(path) ?? null;
    const a = after?.files?.get(path) ?? null;
    let change = null;
    if (b && !a) {
      if (after?.mode === 'git') {
        // git 方式下「现在不在状态里」表示相对上次提交已无改动，也就是被改回去了
        if (renamedAway.has(path)) continue;
        change = { path, status: 'reverted', added: 0, deleted: 0 };
      } else {
        change = { path, status: 'deleted', added: 0, deleted: b.lines ?? 0 };
      }
    } else if (!b && a) {
      if (!live(a)) change = { path, status: 'deleted', added: 0, deleted: 0 };
      else if (renamedFrom.has(path)) change = { path, status: 'renamed', from: renamedFrom.get(path), added: a.added ?? 0, deleted: a.deleted ?? 0 };
      else change = { path, status: (a.status === 'A' || a.status === '?') ? 'added' : 'modified', added: a.added ?? a.lines ?? 0, deleted: a.deleted ?? 0 };
    } else if (b && a) {
      if (after?.mode === 'git') {
        // 只看文件还在不在、行数变没变。暂存或取消暂存会变状态位，但文件内容没变，不算改动
        if (live(b) !== live(a) || linesOf(a) !== linesOf(b) || (a.deleted ?? 0) !== (b.deleted ?? 0)) {
          if (!live(a)) change = { path, status: 'deleted', added: 0, deleted: 0 };
          else if (!live(b)) change = { path, status: 'added', added: linesOf(a), deleted: 0 };
          else change = { path, status: 'modified', added: Math.max(0, linesOf(a) - linesOf(b)), deleted: Math.max(0, (a.deleted ?? 0) - (b.deleted ?? 0)) };
        }
      } else if (b.hash !== a.hash) {
        change = {
          path,
          status: 'modified',
          added: Math.max(0, (a.lines ?? 0) - (b.lines ?? 0)),
          deleted: Math.max(0, (b.lines ?? 0) - (a.lines ?? 0)),
        };
      }
    }
    if (!change) continue;
    // 范围外的只记路径：它们不该被改，列出来是为了让人看见，不需要行数
    if (inScope(path, allowedPaths)) files.push(change);
    else outOfScope.push(path);
  }
  const byPath = (x, y) => x.path.localeCompare(y.path);
  files.sort(byPath);
  outOfScope.sort((x, y) => x.localeCompare(y));
  return { files, outOfScope };
}

export function formatChange(change) {
  const name = change.path;
  if (change.status === 'added') return `${name}（新增${change.added ? ` ${change.added} 行` : ''}）`;
  if (change.status === 'deleted') return `${name}（删除）`;
  if (change.status === 'reverted') return `${name}（已还原）`;
  if (change.status === 'renamed') {
    return `${name}（由 ${change.from} 改名${change.added || change.deleted ? `，另有修改 +${change.added} −${change.deleted}` : ''}）`;
  }
  return `${name}（修改 +${change.added} −${change.deleted}）`;
}

/** 把进度摘要放在指令前面。摘要为空时返回原任务对象本身。 */
export function withSummary(task, summary) {
  if (!summary) return task;
  return { ...task, brief: `${summary}\n\n---\n\n${task.brief}` };
}

// ------------------------------------------------------------------ 进度摘要

function renderTaskBlock({ task, rec }, { foldFiles, withConclusion }) {
  const label = rec.kind === 'change'
    ? (rec.acceptance === 'passed' ? '验收通过' : '验收不通过')
    : (rec.kind === 'blocked' ? `受阻：${rec.summary ?? '未写原因'}` : `失败：${rec.summary ?? '未写原因'}`);
  const lines = [`- ${task.taskId} ${task.title}（${rec.actor ?? '无成员'}，${hhmm(rec.at)}，${label}）`];
  if (rec.collectError) lines.push('  改动：采集失败：' + rec.collectError);
  else if (rec.files?.length) {
    lines.push(`  改动：${foldFiles && rec.files.length > 5
      ? `共 ${rec.files.length} 个文件，前 5 个：${rec.files.slice(0, 5).map(formatChange).join('、')}`
      : rec.files.map(formatChange).join('、')}`);
  }
  if (rec.outOfScope?.length) lines.push(`  ⚠ 改了允许范围之外的文件：${rec.outOfScope.join('、')}`);
  if (withConclusion && rec.kind === 'change') lines.push(`  结论：${rec.summary || '未提供说明'}`);
  if (withConclusion && rec.reportPath) lines.push(`  报告：${rec.reportPath}`);
  return lines.join('\n');
}

/**
 * 拼出派单前注入指令的进度摘要。超长时先折叠文件清单，再去掉结论和报告，最后硬截断并注明。
 *
 * @param {object} p
 * @param {string} p.objective 会话目标
 * @param {Array} p.tasks 这张单的全部任务
 * @param {Array} p.activity 会话的动态记录
 * @param {string} [p.currentTaskId] 本次要派给成员的任务
 */
export function buildSummary({ objective, tasks = [], activity = [], currentTaskId = null }) {
  const settled = new Map();
  const notes = [];
  for (const rec of activity) {
    if (rec.kind === 'change' || rec.kind === 'blocked' || rec.kind === 'failed') settled.set(rec.taskId, rec);
    else if (rec.kind === 'decision' && rec.decision === 'reject') {
      // 人工拒绝的任务不会再执行，对后面的成员来说它已经结束
      settled.set(rec.taskId, { kind: 'failed', at: rec.at, actor: rec.actor, summary: `人工拒绝${rec.summary ? `：${rec.summary}` : ''}` });
    } else if (rec.kind === 'note') notes.push(rec);
  }
  const done = [];
  const problems = [];
  for (const task of tasks) {
    const rec = settled.get(task.taskId);
    if (!rec) continue;
    (rec.kind === 'change' ? done : problems).push({ task, rec });
  }
  const rest = tasks.filter((t) => !settled.has(t.taskId));
  const approved = new Set(activity.filter((r) => r.kind === 'decision' && r.decision === 'approve').map((r) => r.taskId));
  const current = tasks.find((t) => t.taskId === currentTaskId) ?? null;
  // 没有可共享的内容（第一单、没有留言）时不注入：指令和没有这个功能时一字不差
  if (!done.length && !problems.length && !notes.length && !current?.workspace && !current?.allowedPaths?.length) return '';

  const render = ({ foldFiles, withConclusion }) => {
    const lines = [SUMMARY_HEAD, `会话目标：${objective || '（未记录）'}`];
    lines.push('已完成：');
    if (!done.length) lines.push('（还没有）');
    for (const item of done) lines.push(renderTaskBlock(item, { foldFiles, withConclusion }));
    if (problems.length) {
      lines.push('受阻或失败：');
      for (const item of problems) lines.push(renderTaskBlock(item, { foldFiles, withConclusion }));
    }
    const parts = [];
    for (const t of rest) {
      let tag = '未派';
      if (t.taskId === currentTaskId) tag = '本次派给你';
      else if (approved.has(t.taskId)) tag = '已批准，待续跑';
      parts.push(`${t.taskId} ${t.title}（${tag}）`);
    }
    if (parts.length) lines.push(`未完成：${parts.join('、')}`);
    if (notes.length) {
      lines.push('人工留言：');
      for (const n of notes.slice(-10)) lines.push(`- ${n.summary}（${n.actor ?? '未署名'}，${hhmm(n.at)}）`);
    }
    const currentTask = tasks.find((t) => t.taskId === currentTaskId) ?? null;
    if (currentTask?.workspace) lines.push(`改动目录：${currentTask.workspace}`);
    if (currentTask?.allowedPaths?.length) {
      lines.push(`本次允许改动的范围：${currentTask.allowedPaths.join('、')}。范围之外的改动会被记录并标出来，没有必要的不要改。`);
    } else if (currentTask?.workspace) {
      lines.push(`本次允许改动的范围：${currentTask.workspace} 下的任何文件。`);
    }
    return lines.join('\n');
  };

  let text = render({ foldFiles: false, withConclusion: true });
  if (text.length > MAX_SUMMARY_CHARS) text = render({ foldFiles: true, withConclusion: true });
  if (text.length > MAX_SUMMARY_CHARS) text = render({ foldFiles: true, withConclusion: false });
  if (text.length > MAX_SUMMARY_CHARS) {
    text = `${text.slice(0, MAX_SUMMARY_CHARS - 40)}\n…（摘要过长已截断，完整记录见会话目录的 ${ACTIVITY_FILE}）`;
  }
  return text;
}

// ------------------------------------------------------------------ 采集器

function readJsonSafe(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}

/**
 * 一个会话的动态采集器。面板在派单和续跑时各建一个。
 * beforeAssign 在成员开始执行之前调用（控制核心会等它）；settle 在任务结束后调用（不等）。
 */
export class ActivityTracker {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.#baselines = new Map();
    this.#queue = Promise.resolve();
  }

  #baselines;
  #queue;
  /** 改动目录 → {top, prefix}。git 仓库的位置在一次派单里不会变，不必每条任务都查。 */
  #repos = new Map();

  /** 所有快照排同一条队列：先后顺序清楚了，前后两次相减才有意义。 */
  #enqueue(fn) {
    const next = this.#queue.then(fn, fn);
    this.#queue = next.catch(() => {});
    return next;
  }

  /**
   * 等已经排队的快照全部做完。收尾之后要读改动记录的调用方（例如自动派审查单）先等它，
   * 否则执行会话刚结束时改动记录可能还没写完，读到的清单会是空的。
   */
  idle() {
    return this.#queue.then(() => undefined, () => undefined);
  }

  #warn(action, error, task) {
    try {
      this.log({ at: new Date().toISOString(), action, taskId: task?.taskId ?? null, error: error?.message ?? String(error) });
    } catch { /* 日志通道抛错不影响采集 */ }
  }

  /**
   * 成员接单前：记一条分派、做第一次快照、返回进度摘要。
   * 任何一步出错都返回空串，调用方照常派单。
   * @returns {Promise<string>} 进度摘要；拿不到时为空串
   */
  async beforeAssign({ task, driver, session }) {
    try {
      try { appendActivity(session.dir, { kind: 'assigned', taskId: task.taskId, actor: driver?.id ?? null }); }
      catch (error) { this.#warn('activity-assigned-failed', error, task); }
      const scope = scopeOf(task, session.dir);
      // 仓库位置同一个目录只查一次：这次派单里后面的任务直接复用
      scope.repo = this.#repos.get(scope.workspace) ?? null;
      const snap = await this.#enqueue(() => takeSnapshot(scope));
      if (snap.mode === 'git' && !scope.repo) this.#repos.set(scope.workspace, { top: snap.root, prefix: snap.prefix });
      this.#baselines.set(task.taskId, { snap, scope, sessionDir: session.dir });
      return buildSummary({
        objective: readJsonSafe(join(session.dir, 'meta.json'), {})?.objective ?? '',
        tasks: readJsonSafe(join(session.dir, 'tasks.json'), []) ?? [],
        activity: readActivity(session.dir),
        currentTaskId: task.taskId,
      });
    } catch (error) {
      this.#warn('activity-before-assign-failed', error, task);
      return '';
    }
  }

  /**
   * 任务结束后：排队补一次快照，和第一次相减，落一条改动记录。不等待。
   * 待批准的任务没有执行，不记。
   */
  settle({ task, result, session }) {
    if (!result || result.status === 'pending') return Promise.resolve();
    const base = this.#baselines.get(task.taskId) ?? null;
    this.#baselines.delete(task.taskId);
    const snapshot = {
      taskId: task.taskId,
      title: task.title,
      actor: result.driverId ?? null,
      reason: result.reason ?? null,
      ran: Boolean(base),
    };
    return this.#enqueue(async () => {
      let files = [];
      let outOfScope = [];
      let collectError = null;
      let commit = null;
      try {
        if (base) {
          const after = await takeSnapshot(base.scope);
          if (base.snap.error || after.error) collectError = base.snap.error ?? after.error;
          else ({ files, outOfScope } = diffSnapshots(base.snap, after, base.scope.allowedPaths));
          if (base.snap.commit) commit = { before: base.snap.commit, after: after.commit ?? null };
        }
        let summary = '';
        if (result.verification && existsSync(task.outputPath)) {
          summary = extractConclusion(readFileSync(task.outputPath, 'utf8'));
        }
        const blocked = result.status === 'blocked';
        appendActivity(session.dir, {
          kind: blocked ? 'blocked' : (result.verification ? 'change' : 'failed'),
          taskId: snapshot.taskId,
          actor: snapshot.actor,
          summary: summary || (snapshot.reason ?? '未提供说明'),
          files,
          outOfScope,
          commit,
          reportPath: result.verification ? task.outputPath : null,
          acceptance: blocked ? 'blocked' : (result.accepted ? 'passed' : 'failed'),
          collectError,
        });
      } catch (error) {
        this.#warn('activity-settle-failed', error, task);
      }
    });
  }
}
