#!/usr/bin/env node
/**
 * P3 验收：面板 API + 通知通道。
 *
 * 只测「会真出错的地方」：
 *  - 面板能批准不可逆动作 → 目录穿越防护必须真的挡住；
 *  - 双击「批准并续跑」→ 同一个任务不能被跑两遍；
 *  - 企业微信失败 → 消息必须落到 outbox，不能静默丢；
 *  - 中文截断 → 不能切出半个字（企微会返回 40058）。
 * 其余（HTML 渲染、样式）靠人工看，不写成断言。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier, normalizeMentions, truncateBytes } from '../src/notify/channels.mjs';
import {
  createPanelServer, resolveSessionDir, listSessions, listPendingApprovals,
  summarizeSession, readLedgerTail,
} from '../src/panel/server.mjs';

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

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-p3-'));
const ROOT = join(TMP, 'sessions');

const PLAIN_TASK = {
  taskId: 'task-a',
  title: '整理结论要点',
  brief: '把讨论结论整理成要点清单。',
  requiredCapabilities: ['file-write'],
  permissionNeeded: 'write',
  acceptance: { minBytes: 40, mustContain: ['要点'] },
};

const IRREVERSIBLE_TASK = {
  taskId: 'task-wipe',
  title: '清理并归档临时目录',
  brief: '把 <workspace>/tmp-demo 归档到 archive 后删除原文件。',
  requiredCapabilities: ['file-write'],
  permissionNeeded: 'irreversible',
  acceptance: { minBytes: 30, mustContain: ['归档'] },
};

function makeController(notifier) {
  const driver = new MockDriver({ id: 'mock-writer', latencyMs: 15, capabilities: { 'file-write': 0.9 } });
  const controller = new CollabController({
    drivers: [driver],
    sessionsRoot: ROOT,
    notifier: notifier ?? new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  return { controller, driver };
}

async function seed(controller, label) {
  const r = await controller.run({
    objective: `P3 夹具 ${label}`,
    tasks: [PLAIN_TASK, IRREVERSIBLE_TASK],
    skipDiscussion: true,
    sessionLabel: label,
  });
  return r;
}

// ------------------------------------------------------------------ 会话读取层

console.log('\n[1] 会话目录解析与摘要');
{
  const { controller } = makeController();
  const run = await seed(controller, 'fixture-a');
  const id = run.session.id;

  const dir = resolveSessionDir(ROOT, id);
  ok('正常会话 id 解析成功', dir.endsWith(id));

  try { resolveSessionDir(ROOT, '../etc'); ok('拒绝 ../ 穿越', false); }
  catch (e) { eq('拒绝 ../ 穿越', e.code, 'bad-session-id'); }

  try { resolveSessionDir(ROOT, 'a/b'); ok('拒绝含斜杠的 id', false); }
  catch (e) { eq('拒绝含斜杠的 id', e.code, 'bad-session-id'); }

  try { resolveSessionDir(ROOT, 'not-exist-123'); ok('不存在的会话报 404', false); }
  catch (e) { eq('不存在的会话报 404', [e.status, e.code], [404, 'not-found']); }

  const s = summarizeSession(dir);
  eq('摘要计数：2 个任务、1 条待批准', [s.counts.total, s.counts.pending, s.pendingApprovals], [2, 1, 1]);
  ok('摘要带 objective', String(s.objective).includes('fixture-a'));

  const list = listSessions(ROOT);
  ok('listSessions 至少返回 1 条', list.length >= 1);
  ok('listSessions 按时间倒序', list.length < 2 || String(list[0].startedAt) >= String(list[1].startedAt));

  const pending = listPendingApprovals(ROOT);
  ok('跨会话待审批队列命中 1 条', pending.length === 1, `实际 ${pending.length}`);
  eq('待审批条目带 sessionId', pending[0].sessionId, id);
  ok('待审批条目带输出路径', typeof pending[0].outputPath === 'string');

  const tail = readLedgerTail(dir, 3);
  ok('账本尾部最多 3 条', tail.length === 3, `实际 ${tail.length}`);
  ok('账本条目已解析为对象', tail.every((e) => typeof e.step === 'string'));

  // ---- 面板服务
  const panel = createPanelServer({ controller, sessionsRoot: ROOT });
  const { url } = await panel.listen(0);

  const get = async (p) => {
    const res = await fetch(url + p);
    const body = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
    return { status: res.status, body };
  };
  const post = async (p, payload) => {
    const res = await fetch(url + p, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  console.log('\n[2] 面板 HTTP 接口');
  const health = await get('/api/health');
  eq('GET /api/health → 200 ok', [health.status, health.body.ok], [200, true]);

  const sessions = await get('/api/sessions');
  ok('GET /api/sessions 返回数组', Array.isArray(sessions.body.sessions) && sessions.body.sessions.length >= 1);

  const approvals = await get('/api/approvals');
  eq('GET /api/approvals 返回 1 条待批', approvals.body.pending.length, 1);

  const drivers = await get('/api/drivers');
  ok('GET /api/drivers 探活返回成员', Array.isArray(drivers.body.drivers) && drivers.body.drivers[0].ok === true);

  const detail = await get(`/api/session?id=${id}`);
  eq('GET /api/session 返回任务与结果', [detail.body.tasks.length, detail.body.results.length], [2, 2]);
  ok('详情的 results 里含 pending 状态', detail.body.results.some((r) => r.status === 'pending'));
  ok('详情带账本', Array.isArray(detail.body.ledger) && detail.body.ledger.length > 0);

  const escaped = await get('/api/session?id=..%2F..%2Fetc');
  eq('详情接口拒绝穿越', escaped.status, 400);

  const route = await get(`/api/route?id=${id}&taskId=task-wipe`);
  eq('路由预览命中成员', route.body.picked?.driverId, 'mock-writer');
  ok('路由预览给出候选打分', Array.isArray(route.body.ranked) && route.body.ranked.length === 1);
  ok('路由预览带淘汰原因字段', Array.isArray(route.body.rejected));

  const badRoute = await get(`/api/route?id=${id}&taskId=task-nope`);
  eq('未知任务路由 → 404', badRoute.status, 404);

  const html = await get('/');
  ok('根路径返回面板 HTML', typeof html.body === 'string' && html.body.includes('agent-collab'));

  const staticEscape = await get('/..%2F..%2Fpackage.json');
  eq('静态资源拒绝穿越', staticEscape.status, 400);

  const unknown = await get('/api/nope');
  eq('未知接口 → 404', unknown.status, 404);

  // ---- 只记决定不续跑
  const decidOnly = await post('/api/decide', {
    sessionId: id, taskIds: ['task-wipe'], decision: 'approve', decidedBy: 'tester', resume: false,
  });
  eq('resume:false 只记决定', [decidOnly.status, decidOnly.body.resumed], [200, false]);

  const afterDecide = await get(`/api/session?id=${id}`);
  const rec = afterDecide.body.approvals.find((a) => a.taskId === 'task-wipe');
  eq('批准记录状态已更新', [rec.status, rec.decidedBy], ['approved', 'tester']);
  const stillPending = afterDecide.body.results.find((r) => r.taskId === 'task-wipe');
  eq('未续跑时结果仍为 pending', stillPending.status, 'pending');

  const empty = await post('/api/decide', { sessionId: id, taskIds: [], decision: 'approve' });
  eq('空 taskIds → 400', empty.status, 400);

  await panel.close();
}

// ------------------------------------------------------------------ 续跑与并发锁

console.log('\n[3] 一键批准续跑与并发锁');
{
  const { controller, driver } = makeController();
  const run = await seed(controller, 'fixture-b');
  const id = run.session.id;
  const panel = createPanelServer({ controller, sessionsRoot: ROOT });
  const { url } = await panel.listen(0);

  const decide = (taskIds) => fetch(url + '/api/decide', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: id, taskIds, decision: 'approve', decidedBy: 'panel' }),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  // 同一个会话同时点两次「批准并续跑」：只能真跑一遍。
  // 第二个请求到达时第一个续跑还在执行，入口直接 409，不再排队等它结束后再跑一轮。
  const before = driver.calls.assign;
  const [a, b] = await Promise.all([decide(['task-wipe']), decide(['task-wipe'])]);
  const statuses = [a.status, b.status].sort();
  eq('并发批准：一次成功，另一次被 409 挡在入口', statuses, [200, 409]);
  const rejected = [a, b].find((r) => r.status === 409);
  eq('409 带 code 与会话号', [rejected?.body?.code, rejected?.body?.sessionId], ['resume-in-progress', id]);

  const assignedDelta = driver.calls.assign - before;
  eq('并发批准只真派单一次', assignedDelta, 1);

  const detail = await fetch(url + `/api/session?id=${id}`).then((r) => r.json());
  const wiped = detail.results.find((r) => r.taskId === 'task-wipe');
  ok('续跑后任务已执行并通过验收', wiped.accepted === true, JSON.stringify(wiped.reason));
  ok('产物真的落盘', existsSync(wiped && join(detail.dir, 'artifacts', 'task-wipe.md')));

  // 已决定的任务不能再批一次
  const again = await decide(['task-wipe']);
  eq('重复批准 → 500 already-decided', again.status, 500);

  await panel.close();
}

// ------------------------------------------------------------------ 通知

console.log('\n[4] 通知通道');
{
  eq('@ 归一化去重并过滤空值', normalizeMentions(['a', 'a', '', null, { id: 'b' }]), ['a', 'b']);
  eq('@ 字符串入参', normalizeMentions('@all'), ['@all']);

  const long = '风险'.repeat(2000);
  const cut = truncateBytes(long, 200);
  ok('中文截断不超字节', Buffer.byteLength(cut, 'utf8') <= 200, `实际 ${Buffer.byteLength(cut, 'utf8')}`);
  ok('中文截断不留半个字', !cut.includes('\uFFFD'));
  ok('截断有提示', cut.includes('已截断'));

  // 假 webhook
  const received = [];
  const hook = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push(body);
      if (body.markdown?.content?.includes('LIMIT')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ errcode: 45009, errmsg: 'api freq out of limit' }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
      }
    });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const hookUrl = `http://127.0.0.1:${hook.address().port}/hook`;

  // 未配置 webhook：跳过而不是抛错
  const noHook = new Notifier({ channels: [{ type: 'wecom' }] });
  const skipped = await noHook.send({ kind: 'done', title: 't', text: 'x' });
  eq('无 webhook 时跳过而非抛错', [skipped.results[0].ok, skipped.results[0].skipped], [false, true]);

  // P1-1 wecom-cli 通道：缺配置跳过、调用失败如实报错
  const noCli = new Notifier({ channels: [{ type: 'wecom-cli' }] });
  const skippedCli = await noCli.send({ kind: 'invitation', title: 't', text: 'x' });
  eq('wecom-cli 未配置 cliPath/chatId 时跳过而非抛错', [skippedCli.results[0].ok, skippedCli.results[0].skipped], [false, true]);
  const badCli = new Notifier({ channels: [{ type: 'wecom-cli', cliPath: join(TMP, 'no-such-wecom-cli.exe'), chatId: 'u1' }] });
  const badCliRes = await badCli.send({ kind: 'invitation', title: 't', text: 'x' });
  ok('wecom-cli 调用失败如实返回 ok=false 与错误', badCliRes.results[0].ok === false && /wecom-cli 调用失败/.test(badCliRes.results[0].error || ''), JSON.stringify(badCliRes.results[0]));

  // 成功：@ 人 + 面板深链
  const outbox = join(TMP, 'outbox-wecom.jsonl');
  const notifier = new Notifier({
    channels: [{ type: 'wecom', webhook: hookUrl, mentionOnApproval: ['zhangsan', 'zhangsan'] }],
    outboxPath: outbox,
    panelUrl: 'http://127.0.0.1:7788/',
  });
  const sent = await notifier.send({
    kind: 'approval', title: '有 1 个任务待批准', text: '任务：清理并归档临时目录',
    meta: { session: '20261204-demo' },
  });
  eq('webhook 发送成功', sent.results[0].ok, true);
  const last = received.at(-1);
  eq('@ 只 @ 一次（去重）', last.markdown.mentioned_list, ['zhangsan']);
  ok('消息带面板深链', last.markdown.content.includes('http://127.0.0.1:7788/#session=20261204-demo'));
  ok('待批准消息带提示语', last.markdown.content.includes('需人工批准'));

  // 完成类通知不带 @
  await notifier.send({ kind: 'done', title: '协作完成', text: '3/3 通过', meta: {} });
  ok('完成通知不 @ 人', received.at(-1).markdown.mentioned_list === undefined);

  // 限频失败 → 落 outbox 兜底
  const limited = await notifier.send({ kind: 'done', title: 'LIMIT', text: '触发限频' });
  eq('errcode 非 0 判为失败', limited.results[0].ok, false);
  ok('失败原因带 errcode', String(limited.results[0].error).includes('45009'));
  ok('失败消息降级落 outbox', existsSync(outbox));
  const fallbackLine = readFileSync(outbox, 'utf8').trim().split('\n').at(-1);
  ok('降级记录标注 deliveryFailed', JSON.parse(fallbackLine).meta.deliveryFailed.channel === 'wecom');

  // 超时保护：服务端不响应，50ms 必须返回失败而不是挂死
  const blackhole = createServer(() => { /* 故意不响应 */ });
  await new Promise((r) => blackhole.listen(0, '127.0.0.1', r));
  const slow = new Notifier({ channels: [{ type: 'wecom', webhook: `http://127.0.0.1:${blackhole.address().port}/x`, timeoutMs: 60 }] });
  const t0 = Date.now();
  const timedOut = await slow.send({ kind: 'done', title: 't', text: 'x' });
  const cost = Date.now() - t0;
  eq('超时判为失败', timedOut.results[0].ok, false);
  ok('超时在 2s 内返回', cost < 2000, `实际 ${cost}ms`);

  await new Promise((r) => hook.close(r));
  await new Promise((r) => blackhole.close(r));
}

// ------------------------------------------------------------------ 清理

rmSync(TMP, { recursive: true, force: true });

console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n  - ')}`);
  process.exitCode = 1;
} else {
  console.log(`全部通过：${pass} 项`);
}
