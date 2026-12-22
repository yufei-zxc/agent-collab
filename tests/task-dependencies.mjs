#!/usr/bin/env node
/**
 * 任务依赖（M1）：协议字段、坏图拦截、跳过传播、待批准上游、续跑放行。
 *
 * 只测会真出错的地方：
 *  - normalizeTask 是否真的保留 dependsOn / onUpstreamFail（字段清单漏写会静默丢）；
 *  - 不存在、自依赖、成环、编号重复是否在落盘前挡住；
 *  - 上游失败 → 下游 skipped，continue 才照跑；上游待批准 → 下游 pending 而不是跳过；
 *  - 派单接口坏图 400 且不留会话目录。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { normalizeTask, validateTaskGraph, TaskProtocolError, TASK_STATUS } from '../src/protocol/task.mjs';
import { dispatch } from '../src/panel/workbench.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)}`);
}
async function throws(name, fn, match = null) {
  try {
    await fn();
    ok(name, false, '没有抛错');
  } catch (error) {
    const hit = error instanceof TaskProtocolError && (!match || String(error.message).includes(match));
    ok(name, hit, `实际抛：${error?.name}: ${error?.message}`);
  }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-deps-'));
const OUT = join(TMP, 'out.md');
let seq = 0;

/** 按任务号写固定内容：用于制造「通过 / 验收不过」两种结果。 */
class ScriptedDriver extends MemberBase {
  constructor(contents, { id = 'scripted', kind = 'mock', latencyMs = 0 } = {}) {
    super({ id, kind, capabilities: { 'file-write': 1 }, cost: 1 });
    this.contents = contents;
    this.latencyMs = latencyMs;
  }
  async health() { return { ok: true, detail: '脚本成员就绪' }; }
  async assign(task) { return { taskId: task.taskId, outputPath: task.outputPath, startedAt: Date.now() }; }
  async readResult(h) {
    if (Date.now() - h.startedAt < this.latencyMs) return { status: 'running' };
    writeFileSync(h.outputPath, this.contents[h.taskId] ?? `# ${h.taskId}\n`, 'utf8');
    return { status: 'done', message: 'ok' };
  }
  async abort() {}
}

function makeController({ contents = {}, scheduler } = {}) {
  const root = join(TMP, `s${++seq}`);
  const notifier = new Notifier({
    channels: [{ type: 'json', path: join(root, 'outbox.jsonl') }],
    outboxPath: join(root, 'outbox.jsonl'),
  });
  const controller = new CollabController({
    drivers: [new ScriptedDriver(contents)],
    sessionsRoot: root,
    notifier,
    scheduler,
  });
  return { controller, root };
}

console.log('\n[1] 协议字段');
{
  const t = normalizeTask({
    taskId: 't1', title: 'A', brief: 'a', permissionNeeded: 'write', outputPath: OUT,
    acceptance: { minBytes: 1 }, dependsOn: ['t0', 't0', ' t9 '],
  });
  eq('dependsOn 去重并去掉空白', t.dependsOn, ['t0', 't9']);
  eq('onUpstreamFail 默认 skip', t.onUpstreamFail, 'skip');
  const t2 = normalizeTask({ taskId: 't2', title: 'B', brief: 'b', outputPath: OUT, acceptance: { minBytes: 1 }, onUpstreamFail: 'continue' });
  eq('onUpstreamFail 可设 continue', t2.onUpstreamFail, 'continue');
  await throws('非法 onUpstreamFail 报错', () => normalizeTask({
    taskId: 't3', title: 'C', brief: 'c', outputPath: OUT, acceptance: { minBytes: 1 }, onUpstreamFail: 'ignore',
  }), 'onUpstreamFail');
  eq('老任务不写依赖是空数组', normalizeTask({ taskId: 't4', title: 'D', brief: 'd', outputPath: OUT, acceptance: { minBytes: 1 } }).dependsOn, []);
}

console.log('\n[2] 坏图拦截');
{
  const mk = (id, deps) => normalizeTask({
    taskId: id, title: id, brief: id, outputPath: join(TMP, `${id}.md`),
    acceptance: { minBytes: 1 }, dependsOn: deps,
  });
  await throws('依赖不存在', () => validateTaskGraph([mk('t1', ['t9'])]), '不存在');
  await throws('不能依赖自己', () => validateTaskGraph([mk('t1', ['t1'])]), '自己');
  await throws('成环报出路径', () => validateTaskGraph([mk('t1', ['t2']), mk('t2', ['t1'])]), '→');
  await throws('编号重复', () => validateTaskGraph([mk('t1', []), mk('t1', [])]), '重复');
  ok('合法前向依赖通过', validateTaskGraph([mk('t1', ['t2']), mk('t2', [])]).length === 2);
}

console.log('\n[3] 跳过传播（上游验收不过）');
{
  const { controller } = makeController({ contents: { t1: '这段写得不符合要求', t2: '关键内容 完整', t3: '关键内容 完整' } });
  const out = await controller.run({
    objective: '依赖跳过',
    skipDiscussion: true,
    tasks: [
      { taskId: 't1', title: '写初稿', brief: 'x', acceptance: { minBytes: 1, mustContain: ['关键内容'] } },
      { taskId: 't2', title: '加工', brief: 'x', dependsOn: ['t1'], acceptance: { minBytes: 1 } },
      { taskId: 't3', title: '定稿', brief: 'x', dependsOn: ['t2'], acceptance: { minBytes: 1 } },
    ],
  });
  const byId = Object.fromEntries(out.results.map((r) => [r.task.taskId, r]));
  eq('t1 验收不通过', byId.t1.status, TASK_STATUS.REJECTED);
  eq('t2 被跳过', byId.t2.status, TASK_STATUS.SKIPPED);
  eq('t2 原因指向上游', byId.t2.skippedReason, '上游 t1 未通过');
  eq('t3 级联跳过', byId.t3.status, TASK_STATUS.SKIPPED);
  ok('整体不算成功', out.ok === false);
  ok('sums：跳过单独计数', out.results.filter((r) => r.status === TASK_STATUS.SKIPPED).length === 2);
}

console.log('\n[4] continue 放行 + 上游待批准');
{
  const { controller } = makeController({ contents: { t1: '不合格', t2: '关键内容 收尾' } });
  const out = await controller.run({
    objective: 'continue',
    skipDiscussion: true,
    tasks: [
      { taskId: 't1', title: '初稿', brief: 'x', acceptance: { minBytes: 1, mustContain: ['关键内容'] } },
      { taskId: 't2', title: '收尾', brief: 'x', dependsOn: ['t1'], onUpstreamFail: 'continue', acceptance: { minBytes: 1 } },
    ],
  });
  const byId = Object.fromEntries(out.results.map((r) => [r.task.taskId, r]));
  eq('t1 仍不通过', byId.t1.status, TASK_STATUS.REJECTED);
  eq('continue 让 t2 照跑并通过', byId.t2.status, TASK_STATUS.DONE);
}
{
  const { controller } = makeController({ contents: { t3: '独立任务产物' } });
  const out = await controller.run({
    objective: '等批准',
    skipDiscussion: true,
    tasks: [
      { taskId: 't1', title: '不可逆', brief: 'x', permissionNeeded: 'irreversible', acceptance: { minBytes: 1 } },
      { taskId: 't2', title: '依赖不可逆', brief: 'x', dependsOn: ['t1'], acceptance: { minBytes: 1 } },
      { taskId: 't3', title: '独立', brief: 'x', acceptance: { minBytes: 1 } },
    ],
  });
  const byId = Object.fromEntries(out.results.map((r) => [r.task.taskId, r]));
  eq('上游待批准', byId.t1.status, TASK_STATUS.PENDING);
  eq('下游不跳过，保持等待', byId.t2.status, TASK_STATUS.PENDING);
  ok('下游原因写明等上游批准', String(byId.t2.reason).includes('等上游批准'));
  eq('互不依赖的任务照常跑完', byId.t3.status, TASK_STATUS.DONE);
}

console.log('\n[5] 派单接口：坏图 400 且不留会话目录');
{
  const sessionsRoot = join(TMP, 'dispatch-sessions');
  const calls = [];
  const stub = {
    controller: {
      drivers: [],
      previewRoute: () => ({ picked: null }),
      run: async (input) => { calls.push(input); return { ok: true }; },
    },
    sessionsRoot,
    lock: { acquire: () => ({ ok: true }), release: () => {} },
    jobs: { taskIndex: new Map(), start() {}, abort() {} },
    hub: { broadcast() {} },
    log() {},
  };
  const bad = dispatch(stub, {
    tasks: [
      { taskId: 't1', title: 'A', brief: 'a', acceptance: { minBytes: 1 }, dependsOn: ['t2'] },
      { taskId: 't2', title: 'B', brief: 'b', acceptance: { minBytes: 1 }, dependsOn: ['t1'] },
    ],
    skipDiscussion: true,
  });
  eq('成环派单 400', bad.status, 400);
  ok('错误定位到 dependsOn', bad.payload.field === 'dependsOn');
  ok('坏图没有建会话目录', !existsSync(sessionsRoot) || readdirSync(sessionsRoot).length === 0);

  const good = dispatch(stub, {
    tasks: [
      { taskId: 't1', title: 'A', brief: 'a', acceptance: { minBytes: 1 }, dependsOn: ['t2'] },
      { taskId: 't2', title: 'B', brief: 'b', acceptance: { minBytes: 1 } },
    ],
    skipDiscussion: true,
  });
  eq('合法依赖派单 200', good.status, 200);
  ok('run 收到的任务带 dependsOn', calls.length === 1 && calls[0].tasks[0].dependsOn?.[0] === 't2');
  ok('tasks.json 落盘带依赖字段', String(readFileSync(join(sessionsRoot, good.payload.sessionId, 'tasks.json'), 'utf8')).includes('"dependsOn"'));
}

console.log(`\n==================================================`);
if (fail) {
  console.log(`有失败：${fail} 项`);
  console.log(failures.map((f) => `  - ${f}`).join('\n'));
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
