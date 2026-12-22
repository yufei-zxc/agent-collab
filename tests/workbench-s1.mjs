#!/usr/bin/env node
/**
 * S1 工作台验收：派单接口 / SSE / 产物读取 / 全局 GUI 锁。
 *
 * 只测会真出错的地方：
 *  - dispatch 必须同步返回（HTTP 不 await 整个 run），校验失败要定位到字段且不留空会话；
 *  - 产物接口的越界/二进制/截断三条防线；
 *  - SSE 三类事件 + 心跳 + 断开清理（连接泄漏会让面板越跑越慢）；
 *  - GUI 锁：第二单 409 带 blockedBy/busySince，mock 不受限，跑完释放，死进程锁可清理。
 * GUI 成员用假 driver（kind=workbuddy、慢速写文件）持锁，不碰真桌面。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer, listSessions } from '../src/panel/server.mjs';
import { forwardEvent } from '../src/panel/workbench.mjs';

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(60);
  }
  return false;
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-s1-'));
const ROOT = join(TMP, 'sessions');

/**
 * 假成员：延迟 latencyMs 后才写产物，其余行为与真实成员一致。
 * kind 默认 workbuddy（占桌面口径）；传别的 kind 就是一个普通的非桌面成员。
 * 派单默认排除模拟成员，所以夹具里除了 mock 还要有一个非 mock 的成员，否则无人接单。
 */
class FakeMemberDriver extends MemberBase {
  constructor({ id = 'gui-fake', kind = 'workbuddy', latencyMs = 500, capabilities = { 'file-write': 0.9 } } = {}) {
    super({ id, kind, cost: 3, capabilities });
    this.latencyMs = latencyMs;
  }
  async health() { return { ok: true, detail: '假成员就绪' }; }
  async assign(task) { return { taskId: task.taskId, startedAt: Date.now(), outputPath: task.outputPath }; }
  async readResult(h) {
    if (Date.now() - h.startedAt < this.latencyMs) return { status: 'running' };
    writeFileSync(h.outputPath, `# 假成员产物\n${h.taskId}\n`, 'utf8');
    return { status: 'done' };
  }
  async abort() { return { ok: true }; }
}

function makeServer({ gui = false, latencyMs = 300, ssePingMs = 15000 } = {}) {
  const drivers = [
    new MockDriver({ id: 'mock-writer', latencyMs, capabilities: { 'file-write': 0.9 } }),
    new FakeMemberDriver({ id: 'fake-writer', kind: 'cli', latencyMs }),
  ];
  // 只有占桌面的假成员具备 gui-control，桌面任务才会落到它头上
  if (gui) drivers.push(new FakeMemberDriver({ latencyMs, capabilities: { 'file-write': 0.9, 'gui-control': 0.9 } }));
  const controller = new CollabController({
    drivers, sessionsRoot: ROOT,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  const panel = createPanelServer({ controller, sessionsRoot: ROOT, ssePingMs });
  return { panel, controller };
}

async function req(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 文本响应 */ }
  return { status: res.status, headers: res.headers, data, text };
}

const MOCK_TASK = { title: '写要点', brief: '把结论写成要点清单。', acceptance: { minBytes: 5 } };
const GUI_TASK = { title: '桌面活', brief: '操作界面完成归档。', requiredCapabilities: ['gui-control'], acceptance: { minBytes: 5 } };

// ---------------------------------------------------------------- [1] 入参校验
console.log('\n[1] dispatch 入参校验：400 定位到字段，且不留空会话');
{
  const { panel } = makeServer();
  const { url } = await panel.listen(0);
  const cases = [
    [{}, 'tasks'],
    [{ tasks: [] }, 'tasks'],
    [{ objective: 42, tasks: [MOCK_TASK] }, 'objective'],
    [{ tasks: [{ brief: 'x', outputPath: 'a.md' }] }, 'title'],
    [{ tasks: [{ title: 't', outputPath: 'a.md' }] }, 'brief'],
    [{ tasks: [{ ...MOCK_TASK, outputPath: '../escape.md' }] }, 'outputPath'],
    [{ tasks: [{ ...MOCK_TASK, outputPath: 'D:/outside/x.md' }] }, 'outputPath'],
    [{ tasks: [{ ...MOCK_TASK, outputPath: 'C:rel.md' }] }, 'outputPath'],
    [{ tasks: [{ ...MOCK_TASK, permissionNeeded: 'nuke' }] }, 'permissionNeeded'],
    [{ tasks: ['not-object'] }, 'root'],
  ];
  for (const [body, field] of cases) {
    const r = await req(url, 'POST', '/api/dispatch', body);
    ok(`400 + field=${field}`, r.status === 400 && r.data?.field === field, `实际 ${r.status} ${JSON.stringify(r.data)}`);
  }
  eq('校验失败不建会话目录', listSessions(ROOT).length, 0);
  const bad = await req(url, 'POST', '/api/dispatch', { tasks: [MOCK_TASK, { title: '二', brief: 'b', outputPath: '../x.md' }] });
  eq('多任务错误带 index', bad.data?.index, 1);
  await panel.close();
}

// ---------------------------------------------------------------- [2] 同步返回 + 后台跑完
console.log('\n[2] dispatch 同步返回 sessionId，run 在后台跑完');
{
  const { panel } = makeServer({ latencyMs: 400 });
  const { url } = await panel.listen(0);
  const t0 = Date.now();
  const r = await req(url, 'POST', '/api/dispatch', { objective: 'S1 夹具', tasks: [MOCK_TASK] });
  const elapsed = Date.now() - t0;
  ok('200 且同步返回（<300ms，run 需 400ms）', r.status === 200 && elapsed < 300, `elapsed=${elapsed}`);
  ok('返回 sessionId + taskCount', typeof r.data?.sessionId === 'string' && r.data?.taskCount === 1, JSON.stringify(r.data));
  const dir = join(ROOT, r.data.sessionId);
  ok('tasks.json 已落盘', existsSync(join(dir, 'tasks.json')));
  ok('返回时 results.json 尚未写出（证明没 await run）', !existsSync(join(dir, 'results.json')));
  ok('非桌面单不占 GUI 锁', (await req(url, 'GET', '/api/lock')).data?.busy === false);
  ok('后台跑完验收通过', await until(async () => {
    const s = await req(url, 'GET', `/api/session?id=${r.data.sessionId}`);
    return s.data?.results?.[0]?.accepted === true;
  }));
  const done = await req(url, 'GET', `/api/session?id=${r.data.sessionId}`);
  ok('派单默认不派给模拟成员（执行成员是 fake-writer）', done.data?.results?.[0]?.driverId === 'fake-writer', String(done.data?.results?.[0]?.driverId));
  const art = await req(url, 'GET', `/api/artifact?id=${r.data.sessionId}&taskId=task-1`);
  ok('产物可读且为 text/plain', art.status === 200 && /text\/plain/.test(art.headers.get('content-type')), art.headers.get('content-type'));
  ok('缺省 outputPath 落在 artifacts/task-1.md', existsSync(join(dir, 'artifacts', 'task-1.md')));
  await panel.close();
}

// ---------------------------------------------------------------- [3] 产物防线
console.log('\n[3] artifact：越界 403 / 二进制 415 / 截断 X-Truncated');
{
  const { panel } = makeServer();
  const { url } = await panel.listen(0);
  const seed = join(ROOT, 'seed-art');
  mkdirSync(join(seed, 'artifacts'), { recursive: true });
  writeFileSync(join(seed, 'artifacts', 'x.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  writeFileSync(join(seed, 'artifacts', 'big.md'), 'a'.repeat(300 * 1024));
  writeFileSync(join(seed, 'artifacts', 'nul.md'), Buffer.concat([Buffer.from('head'), Buffer.from([0]), Buffer.from('tail')]));
  writeFileSync(join(TMP, 'outside.md'), '会话外的文件');
  writeFileSync(join(seed, 'tasks.json'), JSON.stringify([
    { taskId: 't-bin', outputPath: join(seed, 'artifacts', 'x.png') },
    { taskId: 't-big', outputPath: join(seed, 'artifacts', 'big.md') },
    { taskId: 't-nul', outputPath: join(seed, 'artifacts', 'nul.md') },
    { taskId: 't-out', outputPath: join(TMP, 'outside.md') },
    { taskId: 't-gone', outputPath: join(seed, 'artifacts', 'missing.md') },
  ]));
  eq('png → 415', (await req(url, 'GET', '/api/artifact?id=seed-art&taskId=t-bin')).status, 415);
  eq('NUL 字节 → 415', (await req(url, 'GET', '/api/artifact?id=seed-art&taskId=t-nul')).status, 415);
  eq('会话外路径 → 403', (await req(url, 'GET', '/api/artifact?id=seed-art&taskId=t-out')).status, 403);
  eq('产物不存在 → 404', (await req(url, 'GET', '/api/artifact?id=seed-art&taskId=t-gone')).status, 404);
  eq('任务不存在 → 404', (await req(url, 'GET', '/api/artifact?id=seed-art&taskId=nope')).status, 404);
  eq('非法会话 id → 400', (await req(url, 'GET', '/api/artifact?id=../../&taskId=t-bin')).status, 400);
  const big = await req(url, 'GET', '/api/artifact?id=seed-art&taskId=t-big');
  ok('300KB 截断到 256KB', big.status === 200 && big.text.length === 256 * 1024, `len=${big.text.length}`);
  eq('截断带 X-Truncated: 1', big.headers.get('x-truncated'), '1');
  await panel.close();
}

// ---------------------------------------------------------------- [4] SSE
console.log('\n[4] SSE：三类事件 + 心跳 + 断开清理');
{
  const { panel } = makeServer({ latencyMs: 200, ssePingMs: 250 });
  const { url, port } = await panel.listen(0);
  const frames = [];
  const client = httpGet(`http://127.0.0.1:${port}/api/stream`, (res) => {
    ok('SSE content-type', /text\/event-stream/.test(res.headers['content-type']), res.headers['content-type']);
    res.setEncoding('utf8');
    res.on('data', (chunk) => frames.push(chunk));
  });
  await sleep(120);
  eq('连接已登记', panel.workbench.hub.size, 1);
  await req(url, 'POST', '/api/dispatch', { objective: 'SSE 夹具', tasks: [MOCK_TASK] });
  ok('收到 ledger.append', await until(() => frames.join('').includes('event: ledger.append')));
  ok('收到 job.phase', await until(() => frames.join('').includes('event: job.phase')));
  ok('收到 session.updated', await until(() => frames.join('').includes('event: session.updated')));
  ok('15s 口径心跳（测试 250ms）', await until(() => frames.join('').includes(': ping')));
  client.destroy();
  ok('断开后订阅清理', await until(() => panel.workbench.hub.size === 0));
  await panel.close();
}

// ---------------------------------------------------------------- [5] GUI 锁
console.log('\n[5] 全局 GUI 锁：409 / mock 不受限 / 跑完释放 / 陈旧锁清理');
{
  const { panel } = makeServer({ gui: true, latencyMs: 700 });
  const { url } = await panel.listen(0);
  const a = await req(url, 'POST', '/api/dispatch', { objective: 'GUI A', tasks: [GUI_TASK] });
  eq('GUI 单 A 接单', a.status, 200);
  const snap = (await req(url, 'GET', '/api/lock')).data;
  ok('锁busy 且记录占用者', snap?.busy === true && snap?.driverId === 'gui-fake', JSON.stringify(snap));
  ok('锁落盘含本进程 pid', JSON.parse(readFileSync(join(ROOT, '.gui-lock.json'), 'utf8'))?.pid === process.pid);
  const b = await req(url, 'POST', '/api/dispatch', { objective: 'GUI B', tasks: [GUI_TASK] });
  ok('第二单 GUI → 409', b.status === 409, `实际 ${b.status}`);
  ok('409 带 blockedBy + busySince', b.data?.blockedBy === 'gui-fake' && typeof b.data?.busySince === 'string', JSON.stringify(b.data));
  // 这一组验的是「mock 不占桌面、所以不受 GUI 锁限制」，要真派给 mock 必须显式放开
  const c = await req(url, 'POST', '/api/dispatch', { objective: 'mock C', tasks: [MOCK_TASK], excludeMocks: false });
  eq('GUI 占用期间 mock 单不受限', c.status, 200);
  ok('显式放开时才派给 mock', await until(async () =>
    (await req(url, 'GET', `/api/session?id=${c.data.sessionId}`)).data?.results?.[0]?.driverId === 'mock-writer'));
  const c2 = await req(url, 'POST', '/api/dispatch', { objective: 'non-GUI C2', tasks: [MOCK_TASK] });
  eq('GUI 占用期间非桌面单同样不受限', c2.status, 200);
  ok('A 跑完锁释放', await until(async () => (await req(url, 'GET', '/api/lock')).data?.busy === false));
  const d = await req(url, 'POST', '/api/dispatch', { objective: 'GUI D', tasks: [GUI_TASK] });
  eq('释放后 GUI 单可再派', d.status, 200);
  ok('D 跑完', await until(async () => {
    const s = await req(url, 'GET', `/api/session?id=${d.data.sessionId}`);
    return s.data?.results?.length === 1;
  }));
  await panel.close();

  // 陈旧锁：死进程 pid 留下的锁文件，新面板启动应清理
  writeFileSync(join(ROOT, '.gui-lock.json'), JSON.stringify({
    driverId: 'dead', sessionId: 'dead-session', busySince: new Date().toISOString(), pid: 2147483647,
  }));
  const second = makeServer({ gui: true });
  const u2 = await second.panel.listen(0);
  eq('死进程锁启动即清理', (await req(u2.url, 'GET', '/api/lock')).data?.busy, false);
  await second.panel.close();
}

// ---------------------------------------------------------------- [6] 冲突告警不静默
console.log('\n[6] 预览 mock 运行中翻 GUI 且锁被占 → 显式 warning');
{
  const { panel, controller } = makeServer({ gui: true });
  const { url, port } = await panel.listen(0);
  const frames = [];
  const client = httpGet(`http://127.0.0.1:${port}/api/stream`, (res) => {
    res.setEncoding('utf8');
    res.on('data', (c) => frames.push(c));
  });
  await sleep(100);
  panel.workbench.lock.acquire({ driverId: 'gui-fake', sessionId: 'other-session' });
  forwardEvent(
    { type: 'ledger.append', sessionId: 's2', entry: { step: 'task.assigned', driver: 'gui-fake' } },
    { controller, jobs: panel.workbench.jobs, hub: panel.workbench.hub, lock: panel.workbench.lock, log: () => {} },
  );
  ok('广播 gui-lock-conflict warning', await until(() => frames.join('').includes('gui-lock-conflict')));
  client.destroy();
  await panel.close();
}

rmSync(TMP, { recursive: true, force: true });
console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n  - ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);