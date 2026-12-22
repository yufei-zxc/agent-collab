#!/usr/bin/env node
/**
 * 任务动态（进度共享）：契约字段、快照与差分、动态记录、进度摘要、控制核心挂钩、接口、命令行。
 *
 * 只测会真出错的地方：
 *  - git 仓库里改了文件，能列出清单和行数，范围外的被单独标出，中文文件名不乱码；
 *  - 不是 git 仓库时走哈希，目录不存在时不抛错只记原因；
 *  - 没有挂钩时指令和原来一字不差；挂钩出错不影响派单；
 *  - 下一位成员收到的指令里，有上一位的结论、文件清单和人工留言。
 */
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { normalizeTask, TaskProtocolError } from '../src/protocol/task.mjs';
import {
  buildSummary, diffSnapshots, extractConclusion, formatChange, readActivity, takeSnapshot, scopeOf, withSummary, MAX_SUMMARY_CHARS,
} from '../src/panel/activity.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const execFileAsync = promisify(execFile);
const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-activity-'));
const SESSIONS = join(TMP, 'sessions');
const REPORT = '# 报告\n\n## 回报\n结论：把开关加到了派单请求的 urgent 字段\n遗留：还需要补文档\n';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(60);
  }
  return false;
}
function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
/** 抛错才算通过，并核对是哪个字段。 */
function throwsField(fn, field) {
  try { fn(); return `没有抛错`; } catch (error) {
    if (!(error instanceof TaskProtocolError)) return `抛的不是 TaskProtocolError：${error.message}`;
    return error.field === field ? null : `字段不对：${error.field}`;
  }
}

/** 会真改文件的假成员：记下收到的指令，按 onWork 改文件，再写报告。 */
class Worker extends MemberBase {
  constructor({ id, cost = 2, latencyMs = 60, onWork = null }) {
    super({ id, kind: 'cli', cost, capabilities: { 'file-write': 1 } });
    this.latencyMs = latencyMs;
    this.onWork = onWork;
    this.briefs = [];
  }
  async health() { return { ok: true, detail: '就绪' }; }
  async assign(task) {
    this.briefs.push(task.brief);
    return { taskId: task.taskId, startedAt: Date.now(), outputPath: task.outputPath, worked: false };
  }
  async readResult(h) {
    if (Date.now() - h.startedAt < this.latencyMs) return { status: 'running' };
    if (!h.worked) {
      this.onWork?.(h);
      writeFileSync(h.outputPath, REPORT, 'utf8');
      h.worked = true;
    }
    return { status: 'done' };
  }
  async abort() { return { ok: true }; }
}

const BASE = { title: '写要点', brief: '把结论写成要点清单。', requiredCapabilities: [], acceptance: { minBytes: 5 } };

// ---------------------------------------------------------------- [1] 契约字段
console.log('\n[1] 任务契约：workspace 与 allowedPaths');
{
  const plain = normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md') });
  ok('不填时 workspace 为 null、allowedPaths 为空数组', plain.workspace === null && Array.isArray(plain.allowedPaths) && plain.allowedPaths.length === 0, JSON.stringify([plain.workspace, plain.allowedPaths]));
  ok('不填时这两个键确实在返回对象里', Object.hasOwn(plain, 'workspace') && Object.hasOwn(plain, 'allowedPaths'));
  const full = normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), workspace: join(TMP, 'proj') + '\\', allowedPaths: ['src/', 'src', 'docs'] });
  ok('改动目录保留为绝对路径', full.workspace === join(TMP, 'proj').replace(/\\/g, '/'), String(full.workspace));
  ok('允许路径去掉结尾斜杠并去重', JSON.stringify(full.allowedPaths) === JSON.stringify(['src', 'docs']), JSON.stringify(full.allowedPaths));
  ok('相对路径的改动目录被拒绝', throwsField(() => normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), workspace: 'src/x' }), 'workspace') === null);
  ok('非字符串的改动目录被拒绝', throwsField(() => normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), workspace: 123 }), 'workspace') === null);
  ok('允许路径不能是绝对路径', throwsField(() => normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), allowedPaths: ['/etc'] }), 'allowedPaths') === null);
  ok('允许路径不能带盘符', throwsField(() => normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), allowedPaths: ['C:x'] }), 'allowedPaths') === null);
  ok('允许路径不能带 ..', throwsField(() => normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), allowedPaths: ['src/../x'] }), 'allowedPaths') === null);
  ok('允许路径最多 40 项', throwsField(() => normalizeTask({ ...BASE, outputPath: join(TMP, 'a.md'), allowedPaths: Array.from({ length: 41 }, (_, i) => `d${i}`) }), 'allowedPaths') === null);
}

// ---------------------------------------------------------------- [2] git 仓库
console.log('\n[2] git 仓库：改动清单、行数、范围外标记、中文文件名、子目录');
{
  const repo = join(TMP, 'repo');
  const sess = join(TMP, 'sess');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'docs'), { recursive: true });
  mkdirSync(join(repo, 'sub'), { recursive: true });
  mkdirSync(sess, { recursive: true });
  writeFileSync(join(repo, 'src', 'a.txt'), 'l1\nl2\nl3\n', 'utf8');
  writeFileSync(join(repo, 'src', 'old.txt'), 'x\ny\n', 'utf8');
  writeFileSync(join(repo, 'sub', 'b.txt'), 'b1\nb2\n', 'utf8');
  writeFileSync(join(repo, 'docs', '说明.md'), '# 说明\n', 'utf8');
  git(repo, 'init', '-q');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init');

  const scope = scopeOf({ workspace: repo, allowedPaths: ['src'] }, sess);
  const before = await takeSnapshot(scope);
  ok('git 仓库走 git 方式并记下提交号', before.mode === 'git' && typeof before.commit === 'string' && before.commit.length >= 7, JSON.stringify({ mode: before.mode, commit: before.commit, error: before.error }));
  ok('干净的工作目录没有改动', before.files.size === 0, String(before.files.size));

  appendFileSync(join(repo, 'src', 'a.txt'), 'l4\nl5\n', 'utf8');
  writeFileSync(join(repo, 'src', '新文件.md'), '一行\n二行\n', 'utf8');
  unlinkSync(join(repo, 'src', 'old.txt'));
  writeFileSync(join(repo, 'docs', '越界.md'), '范围外\n', 'utf8');
  appendFileSync(join(repo, 'sub', 'b.txt'), 'b3\n', 'utf8');

  const after = await takeSnapshot(scope);
  const d = diffSnapshots(before, after, scope.allowedPaths);
  const byPath = Object.fromEntries(d.files.map((f) => [f.path, f]));
  ok('修改的文件带增删行数', byPath['src/a.txt']?.status === 'modified' && byPath['src/a.txt'].added === 2 && byPath['src/a.txt'].deleted === 0, JSON.stringify(byPath['src/a.txt']));
  ok('新文件记为新增并数出行数', byPath['src/新文件.md']?.status === 'added' && byPath['src/新文件.md'].added === 2, JSON.stringify(byPath['src/新文件.md']));
  ok('删除的文件记为删除', byPath['src/old.txt']?.status === 'deleted', JSON.stringify(byPath['src/old.txt']));
  ok('范围外的改动单独列出，不混进清单', d.files.every((f) => f.path.startsWith('src/')) && d.outOfScope.includes('docs/越界.md') && d.outOfScope.includes('sub/b.txt'), JSON.stringify(d.outOfScope));
  ok('提交号没有变：采集不提交、不暂存', after.commit === before.commit);

  const subScope = scopeOf({ workspace: join(repo, 'sub') }, sess);
  const subSnap = await takeSnapshot(subScope);
  const b = subSnap.files.get('b.txt');
  ok('工作目录是仓库子目录时，路径相对工作目录', subSnap.mode === 'git' && b?.status === 'M' && b.added === 1, JSON.stringify([...subSnap.files]));

  writeFileSync(join(repo, 'sub', 'b.txt'), 'b1\nb2\n', 'utf8');
  const subBack = await takeSnapshot(subScope);
  const dSub = diffSnapshots(subSnap, subBack, []);
  ok('改回原样的文件记为已还原', dSub.files.length === 1 && dSub.files[0].status === 'reverted', JSON.stringify(dSub));
}

// ---------------------------------------------------------------- [2b] 改名、暂存、忽略
console.log('\n[2b] git 仓库：改名的文件、已暂存的新增、文件名带空格、被忽略的文件、复用仓库位置');
{
  const repo = join(TMP, 'repo');
  const sess = join(TMP, 'sess');
  const scope = scopeOf({ workspace: repo, allowedPaths: ['src'] }, sess);
  const base = await takeSnapshot(scope);
  ok('快照里带着仓库位置，下一次可以复用', base.root === repo.replace(/\\/g, '/') && base.prefix === '', JSON.stringify({ root: base.root, prefix: base.prefix }));

  git(repo, 'mv', 'src/a.txt', 'src/新 名字.txt');
  git(repo, 'add', 'src/新文件.md');
  unlinkSync(join(repo, 'docs', '说明.md'));
  appendFileSync(join(repo, '.git', 'info', 'exclude'), '被忽略.txt\n');
  writeFileSync(join(repo, 'src', '被忽略.txt'), '不该出现\n');

  scope.repo = { top: base.root, prefix: base.prefix };
  const snap = await takeSnapshot(scope);
  const get = (p) => snap.files.get(p);
  const listed = JSON.stringify([...snap.files]);
  ok('改名的文件记在新路径上，文件名里的空格保留，带增删行数', get('src/新 名字.txt')?.status === 'M' && get('src/新 名字.txt').added === 2 && get('src/新 名字.txt').deleted === 0 && !snap.files.has('src/a.txt'), listed);
  ok('已暂存的新增记为新增并数出行数', get('src/新文件.md')?.status === 'A' && get('src/新文件.md').added === 2, JSON.stringify(get('src/新文件.md')));
  ok('未暂存的删除记为删除', get('docs/说明.md')?.status === 'D', JSON.stringify(get('docs/说明.md')));
  ok('被忽略的文件不列入', !snap.files.has('src/被忽略.txt'), listed);
  ok('复用仓库位置后提交号照常取到，且和改动前一样', snap.commit === base.commit, `${snap.commit} / ${base.commit}`);

  const d = diffSnapshots(base, snap, scope.allowedPaths);
  ok('相对改动前：改名只记一条，写明原路径；原路径不再单独列成「已还原」', d.files.length === 1 && d.files[0].path === 'src/新 名字.txt' && d.files[0].status === 'renamed' && d.files[0].from === 'src/a.txt' && d.files[0].added === 2, JSON.stringify(d.files));
  ok('改名的说法', formatChange(d.files[0]) === 'src/新 名字.txt（由 src/a.txt 改名，另有修改 +2 −0）', formatChange(d.files[0]));
  ok('只是执行过暂存的文件不算改动', !d.files.some((f) => f.path === 'src/新文件.md'), JSON.stringify(d.files));
  ok('范围外新删的文件列在范围外清单里', d.outOfScope.includes('docs/说明.md'), JSON.stringify(d.outOfScope));
}

// ---------------------------------------------------------------- [3] 哈希方式
console.log('\n[3] 不是 git 仓库：走哈希；目录不存在时只记原因');
{
  const plain = join(TMP, 'plain');
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(plain, 'a.txt'), '1\n2\n3\n', 'utf8');
  writeFileSync(join(plain, 'b.txt'), 'x\n', 'utf8');
  const scope = scopeOf({ workspace: plain }, join(TMP, 'sess'));
  const before = await takeSnapshot(scope);
  ok('非 git 目录走哈希并说明原因', before.mode === 'hash' && Boolean(before.fallbackReason), JSON.stringify({ mode: before.mode, reason: before.fallbackReason, error: before.error }));

  appendFileSync(join(plain, 'a.txt'), '4\n', 'utf8');
  unlinkSync(join(plain, 'b.txt'));
  writeFileSync(join(plain, 'c.txt'), '1\n2\n3\n4\n', 'utf8');
  const after = await takeSnapshot(scope);
  const d = diffSnapshots(before, after, []);
  const byPath = Object.fromEntries(d.files.map((f) => [f.path, f]));
  ok('哈希方式：改过的文件算出多了一行', byPath['a.txt']?.status === 'modified' && byPath['a.txt'].added === 1 && byPath['a.txt'].deleted === 0, JSON.stringify(byPath['a.txt']));
  ok('哈希方式：删掉的文件记为删除', byPath['b.txt']?.status === 'deleted', JSON.stringify(byPath['b.txt']));
  ok('哈希方式：新文件记为新增', byPath['c.txt']?.status === 'added' && byPath['c.txt'].added === 4, JSON.stringify(byPath['c.txt']));
  const same = diffSnapshots(after, await takeSnapshot(scope), []);
  ok('没有再改动时清单为空', same.files.length === 0 && same.outOfScope.length === 0, JSON.stringify(same));

  const bad = await takeSnapshot({ workspace: join(TMP, 'no-such-dir'), allowedPaths: [], ignore: [] });
  ok('改动目录不存在：不抛错，写明原因', bad.error && /不存在/.test(bad.error) && bad.files.size === 0, JSON.stringify(bad.error));
}

// ---------------------------------------------------------------- [4] 结论提取
console.log('\n[4] 结论只取「## 回报」一节的第一行');
{
  ok('取到结论', extractConclusion(REPORT) === '把开关加到了派单请求的 urgent 字段', extractConclusion(REPORT));
  ok('加粗写法也能取到', extractConclusion('## 回报\n**结论**：第一种写法\n遗留：无') === '第一种写法');
  ok('别的小节里的「结论」不算', extractConclusion('## 分析\n结论：不是这一条\n\n## 回报\n结论：才是这一条') === '才是这一条');
  ok('没有回报一节时为空', extractConclusion('# 报告\n没有回报') === '');
  ok('超过 200 字会截断', extractConclusion(`## 回报\n结论：${'长'.repeat(300)}`).length === 200);
}

// ---------------------------------------------------------------- [5] 进度摘要
console.log('\n[5] 进度摘要：内容齐全，长度有上限，没有内容时不注入');
{
  const tasks = [
    { taskId: 'task-1', title: '设计方案', brief: 'x' },
    { taskId: 'task-2', title: '修改前端表单', brief: 'y' },
    { taskId: 'task-3', title: '审查', brief: 'z' },
  ];
  const activity = [
    { at: '2026-12-06T10:02:00.000Z', kind: 'assigned', taskId: 'task-1', actor: 'workbuddy-ui' },
    {
      at: '2026-12-06T10:03:00.000Z', kind: 'change', taskId: 'task-1', actor: 'workbuddy-ui',
      summary: '开关放在派单请求的 urgent 字段', files: [{ path: 'docs/方案.md', status: 'added', added: 86, deleted: 0 }],
      outOfScope: [], reportPath: 'C:/sessions/x/artifacts/task-1.md', acceptance: 'passed', collectError: null,
    },
    { at: '2026-12-06T10:03:30.000Z', kind: 'note', taskId: null, actor: '小鱼儿', summary: '开关默认关闭，不要改路由逻辑' },
    { at: '2026-12-06T10:03:40.000Z', kind: 'decision', taskId: 'task-3', decision: 'approve', actor: '哥哥', summary: '' },
  ];
  const text = buildSummary({ objective: '给派单表单加紧急开关', tasks, activity, currentTaskId: 'task-2' });
  ok('有开头标记和会话目标', text.startsWith('【进度共享｜开始前先读】\n会话目标：给派单表单加紧急开关'), text.slice(0, 60));
  ok('写明谁在什么时候做完、验收结果', /task-1 设计方案（workbuddy-ui，\d\d:\d\d，验收通过）/.test(text), text.split('\n')[3]);
  ok('带文件清单和行数', text.includes('改动：docs/方案.md（新增 86 行）'), '');
  ok('带上一位的结论和报告路径', text.includes('结论：开关放在派单请求的 urgent 字段') && text.includes('报告：C:/sessions/x/artifacts/task-1.md'), '');
  ok('标出本次派给谁、还有什么没派、什么已批准', text.includes('task-2 修改前端表单（本次派给你）') && text.includes('task-3 审查（已批准，待续跑）'), '');
  ok('带人工留言和署名', text.includes('开关默认关闭，不要改路由逻辑（小鱼儿，'), '');
  ok('没有内容时不注入', buildSummary({ objective: 'x', tasks: [tasks[0]], activity: [], currentTaskId: 'task-1' }) === '');

  const many = buildSummary({
    objective: 'x',
    tasks: [tasks[0], tasks[1]],
    activity: [{
      at: '2026-12-06T10:03:00.000Z', kind: 'change', taskId: 'task-1', actor: 'a', summary: '长'.repeat(200),
      files: Array.from({ length: 300 }, (_, i) => ({ path: `src/dir${i % 20}/file-${i}.mjs`, status: 'modified', added: 3, deleted: 1 })),
      outOfScope: [], reportPath: 'r', acceptance: 'passed', collectError: null,
    }],
    currentTaskId: 'task-2',
  });
  ok('文件太多时折叠成「共 N 个文件」', many.includes('共 300 个文件，前 5 个：'), '');
  ok('摘要不超过长度上限', many.length <= MAX_SUMMARY_CHARS, String(many.length));

  const notesOnly = buildSummary({
    objective: 'x', tasks: [tasks[0]],
    activity: Array.from({ length: 60 }, (_, i) => ({ at: '2026-12-06T10:03:00.000Z', kind: 'note', actor: `人${i}`, summary: '留'.repeat(2000) })),
    currentTaskId: 'task-1',
  });
  ok('留言很长很多时仍然不超过上限，并注明已截断', notesOnly.length <= MAX_SUMMARY_CHARS && notesOnly.includes('已截断'), String(notesOnly.length));

  const scoped = buildSummary({ objective: 'x', tasks: [{ ...tasks[0], workspace: 'C:/proj', allowedPaths: ['src/'] }], activity: [], currentTaskId: 'task-1' });
  ok('填了改动目录时提示允许范围', scoped.includes('本次允许改动的范围：src/') && scoped.includes('范围之外的改动会被记录'), scoped);
}

// ---------------------------------------------------------------- [6] 控制核心挂钩
console.log('\n[6] 控制核心挂钩：没有挂钩时指令不变，挂钩出错不影响派单');
{
  const cap = new Worker({ id: 'cap', latencyMs: 0 });
  const controller = new CollabController({
    drivers: [cap], sessionsRoot: join(TMP, 's6'),
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox6.jsonl') }),
  });
  const tasks = [{ ...BASE }, { ...BASE, title: '第二件', brief: '第二条原始指令' }];

  const r1 = await controller.run({ objective: '无挂钩', tasks, skipDiscussion: true });
  ok('没有挂钩：成员收到的指令和原始任务一致', cap.briefs.length === 2 && cap.briefs[0] === BASE.brief && cap.briefs[1] === '第二条原始指令', JSON.stringify(cap.briefs));
  ok('没有挂钩：结果里的任务指令也没被改', r1.results.every((r) => r.task.brief === BASE.brief || r.task.brief === '第二条原始指令'));

  cap.briefs = [];
  const seen = [];
  const r2 = await controller.run({
    objective: '有挂钩', tasks, skipDiscussion: true,
    hooks: {
      beforeAssign: async ({ task }) => withSummary(task, '【进度共享】上一条已完成'),
      afterTask: ({ result }) => { seen.push(result.task.taskId); },
    },
  });
  ok('有挂钩：摘要放在指令前面，原指令保留在后面', cap.briefs[0] === `【进度共享】上一条已完成\n\n---\n\n${BASE.brief}`, cap.briefs[0]);
  ok('挂钩只改下发给成员的那份，结果里仍是原指令', r2.results.every((r) => !r.task.brief.includes('进度共享')));
  ok('每条任务结束后都会通知挂钩', seen.length === 2, JSON.stringify(seen));

  cap.briefs = [];
  const r3 = await controller.run({
    objective: '挂钩抛错', tasks: [tasks[0]], skipDiscussion: true,
    hooks: {
      beforeAssign: async () => { throw new Error('摘要服务挂了'); },
      afterTask: () => Promise.reject(new Error('采集失败')),
    },
  });
  const ledger = readFileSync(join(r3.session.dir, 'ledger.jsonl'), 'utf8');
  ok('接单前挂钩抛错：照原任务派单', cap.briefs[0] === BASE.brief && r3.results[0].accepted, cap.briefs[0]);
  ok('两次挂钩出错都在账本里留痕', ledger.includes('task.context-failed') && ledger.includes('task.after-hook-failed'), '');
}

// ---------------------------------------------------------------- [7] 面板接口与真实采集
console.log('\n[7] 面板：派单自动采集改动，下一位成员的指令里有上一位的结论，留言接口');
{
  const repo = join(TMP, 'repo7');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'docs'), { recursive: true });
  writeFileSync(join(repo, 'src', 'a.txt'), '1\n2\n', 'utf8');
  writeFileSync(join(repo, 'docs', '说明.md'), '说明\n', 'utf8');
  git(repo, 'init', '-q');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init');

  const worker = new Worker({
    id: 'worker', latencyMs: 400,
    // 只有第一条任务真的改代码：第二条任务的改动清单应该是空的
    onWork: (h) => {
      if (h.taskId !== 'task-1') return;
      appendFileSync(join(repo, 'src', 'a.txt'), '3\n4\n5\n', 'utf8');
      writeFileSync(join(repo, 'docs', '越界.md'), '不该改的\n', 'utf8');
    },
  });
  const controller = new CollabController({
    drivers: [worker], sessionsRoot: SESSIONS,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox7.jsonl') }),
  });
  const panel = createPanelServer({ controller, sessionsRoot: SESSIONS, presetsPath: join(TMP, 'p7.json') });
  const { url } = await panel.listen(0);
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(url + path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json', ...headers } : headers,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, data, text };
  };

  const d = await call('POST', '/api/dispatch', {
    objective: '给派单表单加紧急开关',
    workspace: repo,
    allowedPaths: ['src'],
    tasks: [
      { ...BASE, title: '改代码' },
      { ...BASE, title: '补文档', brief: '把改法补进文档。' },
      { ...BASE, title: '上线', brief: '执行上线。', permissionNeeded: 'irreversible' },
      { ...BASE, title: '清缓存', brief: '清理缓存。', permissionNeeded: 'irreversible' },
    ],
  });
  const id = d.data.sessionId;
  ok('派单成功', d.status === 200 && typeof id === 'string', d.text.slice(0, 120));
  const session = () => call('GET', `/api/session?id=${id}`);

  const first = await session();
  ok('会话接口返回动态，开始时还没有改动记录', Array.isArray(first.data.activity) && first.data.activity.every((r) => r.kind === 'assigned'), JSON.stringify(first.data.activity?.map((r) => r.kind)));
  ok('任务里带着改动目录和允许路径', first.data.tasks.every((t) => typeof t.workspace === 'string' && t.allowedPaths[0] === 'src'), JSON.stringify(first.data.tasks[0]));

  const note = await call('POST', '/api/session/notes', { sessionId: id, text: '开关默认关闭，不要改路由逻辑', by: '小鱼儿' });
  ok('留言成功', note.status === 200 && note.data.note.actor === '小鱼儿', note.text.slice(0, 120));

  const done = await until(async () => {
    const j = await call('GET', `/api/job?id=${id}`);
    return j.data.phase !== 'running';
  });
  ok('这一单跑完（有一条待批准，所以整体不算成功）', done);
  const collected = await until(async () => {
    const s = await session();
    return s.data.activity.filter((r) => r.kind === 'change').length >= 2;
  }, 15000);
  ok('任务结束后异步补上了改动记录', collected);

  const fin = (await session()).data;
  const act = fin.activity;
  const change1 = act.find((r) => r.kind === 'change' && r.taskId === 'task-1');
  ok('改动记录列出文件和增删行数', change1?.files?.some((f) => f.path === 'src/a.txt' && f.status === 'modified' && f.added === 3), JSON.stringify(change1?.files));
  ok('范围外的改动被单独记下', change1?.outOfScope?.includes('docs/越界.md'), JSON.stringify(change1?.outOfScope));
  ok('改动记录带成员、结论、报告路径、验收结论', change1?.actor === 'worker' && change1.summary === '把开关加到了派单请求的 urgent 字段' && change1.acceptance === 'passed' && change1.reportPath?.endsWith('task-1.md'), JSON.stringify(change1));
  ok('改动记录带任务前后的提交号，且两次相同', change1?.commit?.before && change1.commit.before === change1.commit.after, JSON.stringify(change1?.commit));
  ok('没有改动文件的任务记为空清单', act.find((r) => r.kind === 'change' && r.taskId === 'task-2')?.files?.length === 0, '');
  ok('待批准的任务没有分派记录', !act.some((r) => r.kind === 'assigned' && r.taskId === 'task-3'), JSON.stringify(act.map((r) => [r.kind, r.taskId])));
  ok('留言出现在动态里', act.some((r) => r.kind === 'note' && r.summary === '开关默认关闭，不要改路由逻辑' && r.actor === '小鱼儿'), '');

  ok('第一位成员的指令里有允许范围提示', worker.briefs[0].includes('本次允许改动的范围：src'), worker.briefs[0].slice(0, 200));
  const brief2 = worker.briefs[1];
  ok('第二位成员的指令开头是进度摘要', brief2.startsWith('【进度共享｜开始前先读】'), brief2.slice(0, 80));
  ok('第二位成员能看到上一位的结论和文件清单', brief2.includes('结论：把开关加到了派单请求的 urgent 字段') && brief2.includes('src/a.txt（修改 +3 −0）'), '');
  ok('第二位成员能看到范围外的改动提醒', brief2.includes('改了允许范围之外的文件：docs/越界.md'), '');
  ok('第二位成员能看到人工留言', brief2.includes('开关默认关闭，不要改路由逻辑（小鱼儿，'), '');
  ok('第二位成员能看到还剩什么没做', brief2.includes('task-3 上线（未派）'), '');
  ok('摘要后面接着原指令', brief2.endsWith('---\n\n把改法补进文档。'), brief2.slice(-60));

  const empty = await call('POST', '/api/session/notes', { sessionId: id, text: '   ' });
  ok('空留言 → 400，指明字段', empty.status === 400 && empty.data.field === 'text', `${empty.status}`);
  const long = await call('POST', '/api/session/notes', { sessionId: id, text: '长'.repeat(2001) });
  ok('超长留言 → 400', long.status === 400, `${long.status}`);
  const noSession = await call('POST', '/api/session/notes', { sessionId: 'no-such-session', text: 'x' });
  ok('会话不存在 → 404', noSession.status === 404, `${noSession.status}`);
  const noTask = await call('POST', '/api/session/notes', { sessionId: id, text: 'x', taskId: 'task-99' });
  ok('任务不存在 → 404', noTask.status === 404, `${noTask.status}`);
  const plainText = await call('POST', '/api/session/notes', JSON.stringify({ sessionId: id, text: 'x' }), { 'content-type': 'text/plain' });
  ok('不是 JSON 的写请求 → 415', plainText.status === 415, `${plainText.status}`);
  const badScope = await call('POST', '/api/dispatch', { objective: 'x', workspace: 'relative/path', tasks: [BASE] });
  ok('改动目录写成相对路径 → 400，指明字段', badScope.status === 400 && badScope.data.field === 'workspace', `${badScope.status} ${badScope.text.slice(0, 80)}`);

  const decide = await call('POST', '/api/decide', { sessionId: id, taskIds: ['task-3'], decision: 'approve', resume: false, decidedBy: '哥哥', note: '可以上线' });
  ok('只记决定、不续跑', decide.status === 200 && decide.data.resumed === false, decide.text.slice(0, 120));
  const decided = (await session()).data.activity.find((r) => r.kind === 'decision');
  ok('人工决定记进动态', decided?.taskId === 'task-3' && decided.decision === 'approve' && decided.actor === '哥哥' && decided.summary === '可以上线', JSON.stringify(decided));

  // 续跑：批准的那条任务执行时，指令里要带上前面的进度。
  // 续跑会把「已有批准决定、结果仍是待批准」的任务一并执行，所以上一步只记决定的 task-3 也会在这一轮跑。
  worker.briefs = [];
  const resumed = await call('POST', '/api/decide', { sessionId: id, taskIds: ['task-4'], decision: 'approve', resume: true, decidedBy: '哥哥' });
  ok('续跑成功', resumed.status === 200 && resumed.data.resumed === true, resumed.text.slice(0, 160));
  ok('续跑把两条已批准的任务都执行了', worker.briefs.length === 2, String(worker.briefs.length));
  const briefLast = worker.briefs.at(-1) ?? '';
  ok('续跑的最后一条任务，指令里有之前完成的任务', briefLast.includes('task-1 改代码') && briefLast.includes('task-2 补文档') && briefLast.includes('task-4 清缓存（本次派给你）'), briefLast.slice(0, 400));
  ok('同一轮里刚完成的任务也进了「已完成」', briefLast.includes('task-3 上线（worker，') && briefLast.includes('验收通过'), '');
  ok('续跑的决定也记进动态', (await session()).data.activity.some((r) => r.kind === 'decision' && r.taskId === 'task-4'), '');
  await panel.close();
}

// ---------------------------------------------------------------- [8] 命令行
console.log('\n[8] 命令行：查看动态、写留言');
{
  const worker = new Worker({ id: 'worker', latencyMs: 0 });
  const controller = new CollabController({
    drivers: [worker], sessionsRoot: SESSIONS,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox8.jsonl') }),
  });
  const panel = createPanelServer({ controller, sessionsRoot: SESSIONS, presetsPath: join(TMP, 'p8.json') });
  const { url, port } = await panel.listen(0);
  const script = join(ROOT, 'scripts', 'activity.mjs');
  // 必须用异步的 execFile：同步版本会卡住本进程的事件循环，面板和测试在同一个进程里，就没人应答子进程的请求了
  const run = async (...args) => (await execFileAsync(process.execPath, [script, ...args, '--port', String(port)], { cwd: ROOT, encoding: 'utf8' })).stdout;

  const res = await fetch(url + '/api/dispatch', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ objective: '命令行测试', tasks: [{ ...BASE }] }),
  });
  const id = (await res.json()).sessionId;
  await until(async () => {
    const j = await (await fetch(url + `/api/job?id=${id}`)).json();
    return j.phase !== 'running';
  });
  await until(async () => (await (await fetch(url + `/api/session?id=${id}`)).json()).activity.some((r) => r.kind === 'change'));

  const json = JSON.parse(await run('show', id, '--json'));
  ok('show --json 输出的是动态数组', Array.isArray(json) && json.some((r) => r.kind === 'change'), String(Array.isArray(json) && json.length));
  const shown = await run('show', id);
  ok('show 输出里有分派和改动', shown.includes('分派') && shown.includes('改动') && shown.includes('结论：把开关加到了派单请求的 urgent 字段'), shown.slice(0, 200));
  const noted = await run('note', id, '--text', '命令行留言', '--by', '小鱼儿', '--task', 'task-1');
  ok('note 成功', noted.includes('已留言：命令行留言'), noted.trim());
  const after = JSON.parse(await run('show', id, '--json'));
  ok('留言能再查到', after.some((r) => r.kind === 'note' && r.summary === '命令行留言' && r.actor === '小鱼儿' && r.taskId === 'task-1'), '');
  await panel.close();
}

rmSync(TMP, { recursive: true, force: true });
console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
