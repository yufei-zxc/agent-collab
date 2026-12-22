#!/usr/bin/env node
/**
 * 工作台接口自查：接口清单、一单的阶段查询、请求来源校验。
 *
 * 只测会真出错的地方：
 *  - `GET /api` 列出的接口必须和 server.mjs 里的真实路由一一对应（清单过期等于没有清单）；
 *  - `/api/job`：运行中到结束的变化；面板重启后内存登记丢失，要按会话文件推断并标明是推断的；
 *  - 来源校验：挡住浏览器里别的网页发来的写请求，不挡本机脚本，也不挡面板自己的页面。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { MemberBase } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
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

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-index-'));
const ROOT = join(TMP, 'sessions');
const SERVER_SRC = readFileSync(new URL('../src/panel/server.mjs', import.meta.url), 'utf8');

/** 非模拟、非桌面的假成员：派单默认排除 mock 之后，靠它接单。 */
class FakeWriter extends MemberBase {
  constructor({ id = 'fake-writer', latencyMs = 400 } = {}) {
    super({ id, kind: 'cli', cost: 3, capabilities: { 'file-write': 0.9 } });
    this.latencyMs = latencyMs;
  }
  async health() { return { ok: true, detail: '就绪' }; }
  async assign(task) { return { taskId: task.taskId, startedAt: Date.now(), outputPath: task.outputPath }; }
  async readResult(h) {
    if (Date.now() - h.startedAt < this.latencyMs) return { status: 'running' };
    writeFileSync(h.outputPath, '# 产物\n内容\n', 'utf8');
    return { status: 'done' };
  }
  async abort() { return { ok: true }; }
}

function makeServer({ latencyMs = 400 } = {}) {
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'mock-writer', latencyMs, capabilities: { 'file-write': 0.9 } }), new FakeWriter({ latencyMs })],
    sessionsRoot: ROOT,
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  return createPanelServer({ controller, sessionsRoot: ROOT });
}

async function call(base, method, path, { body, headers = {}, raw } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: body !== undefined || raw !== undefined
      ? { 'content-type': 'application/json', ...headers }
      : headers,
    body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
  return { status: res.status, headers: res.headers, data, text };
}

/** 自定义请求头齐全的请求（fetch 不允许改 Host，只能走 http.request）。 */
function rawRequest(port, method, path, headers, body = '') {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, data, text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const TASK = { title: '写要点', brief: '把结论写成要点清单。', acceptance: { minBytes: 5 } };

// ---------------------------------------------------------------- [1] 接口清单
console.log('\n[1] GET /api：清单与真实路由一一对应，列出的接口都真实存在');
{
  const panel = makeServer();
  const { url, port } = await panel.listen(0);
  const r = await call(url, 'GET', '/api');
  ok('200 且带 routes 数组', r.status === 200 && Array.isArray(r.data?.routes));
  ok('每条都有 method / path / desc', (r.data?.routes ?? []).every((x) => x.method && x.path && x.desc));
  ok('清单里列出自己', r.data.routes.some((x) => x.method === 'GET' && x.path === '/api'));

  const listed = new Set(r.data.routes.map((x) => `${x.method} ${x.path}`));
  const actual = new Set(['GET /api']);
  for (const m of SERVER_SRC.matchAll(/req\.method === '([A-Z]+)' && pathname === '([^']+)'/g)) actual.add(`${m[1]} ${m[2]}`);
  const missingInIndex = [...actual].filter((x) => !listed.has(x));
  const missingInCode = [...listed].filter((x) => !actual.has(x));
  ok('代码里有、清单里没有的路由：0 条', missingInIndex.length === 0, missingInIndex.join('、'));
  ok('清单里有、代码里没有的路由：0 条', missingInCode.length === 0, missingInCode.join('、'));

  // 清单里的接口逐个打一遍：不带参数应当是 400 / 404 等业务响应，而不是「未知接口」
  for (const route of r.data.routes) {
    if (route.path === '/api/stream') {
      const type = await new Promise((resolve, reject) => {
        const req = httpGet(`${url}${route.path}`, (res) => { res.destroy(); resolve(res.headers['content-type']); });
        req.on('error', reject);
      });
      ok(`${route.method} ${route.path} 可达（事件流）`, /text\/event-stream/.test(type ?? ''), String(type));
      continue;
    }
    if (route.method === 'GET' && route.path === '/api') continue;
    const res = await call(url, route.method, route.path, route.method === 'GET' ? {} : { body: {} });
    const unknown = res.status === 404 && /未知接口/.test(res.data?.error ?? '');
    ok(`${route.method} ${route.path} 可达`, !unknown, `实际 ${res.status} ${res.text.slice(0, 80)}`);
  }
  await panel.close();
}

// ---------------------------------------------------------------- [2] 阶段查询
console.log('\n[2] /api/job：运行中 → 结束；重启后按文件推断');
{
  const panel = makeServer({ latencyMs: 600 });
  const { url } = await panel.listen(0);
  const d = await call(url, 'POST', '/api/dispatch', { body: { objective: '阶段查询夹具', tasks: [TASK] } });
  const id = d.data.sessionId;
  const running = await call(url, 'GET', `/api/job?id=${id}`);
  ok('派单后立刻查是 running', running.data?.phase === 'running' && running.data?.source === 'memory', JSON.stringify(running.data));
  ok('带任务数、桌面占用、开始时间', running.data?.taskCount === 1 && running.data?.gui === false && typeof running.data?.startedAt === 'string');
  ok('不外发服务器目录路径', !('dir' in (running.data ?? {})));

  const listed = await call(url, 'GET', '/api/sessions');
  const row = listed.data.sessions.find((s) => s.id === id);
  ok('/api/sessions 的会话摘要带 job 阶段', row?.job?.phase === 'running', JSON.stringify(row?.job));

  await until(async () => (await call(url, 'GET', `/api/job?id=${id}`)).data?.phase !== 'running');
  const done = await call(url, 'GET', `/api/job?id=${id}`);
  ok('跑完后是 done 且有结束时间', done.data?.phase === 'done' && typeof done.data?.endedAt === 'string', JSON.stringify(done.data));
  await panel.close();

  // 模拟面板重启：同一个会话根目录，新的面板进程（内存里没有登记）
  const restarted = makeServer();
  const u2 = await restarted.listen(0);
  const inferred = await call(u2.url, 'GET', `/api/job?id=${id}`);
  ok('重启后按结果文件推断为 done', inferred.data?.phase === 'done' && inferred.data?.source === 'inferred', JSON.stringify(inferred.data));
  ok('推断结果带说明', typeof inferred.data?.note === 'string' && inferred.data.note.length > 0);

  // 有任务、没有结果、也没有桌面占用：中断的会话
  const broken = 'broken-session';
  mkdirSync(join(ROOT, broken), { recursive: true });
  writeFileSync(join(ROOT, broken, 'tasks.json'), JSON.stringify([{ taskId: 'task-1', title: 't', brief: 'b' }]));
  const stuck = await call(u2.url, 'GET', `/api/job?id=${broken}`);
  ok('有任务没结果的旧会话判为 interrupted', stuck.data?.phase === 'interrupted' && stuck.data?.taskCount === 1, JSON.stringify(stuck.data));

  const bad = await call(u2.url, 'GET', '/api/job?id=../../etc');
  ok('非法会话 id → 400', bad.status === 400, `实际 ${bad.status}`);
  const none = await call(u2.url, 'GET', '/api/job?id=no-such-session');
  ok('不存在的会话 → 404', none.status === 404, `实际 ${none.status}`);
  await restarted.close();
}

// ---------------------------------------------------------------- [3] 来源校验
console.log('\n[3] 来源校验：挡跨站写请求，不挡本机脚本和面板自己的页面');
{
  const panel = makeServer({ latencyMs: 50 });
  const { url, port } = await panel.listen(0);
  const local = `http://127.0.0.1:${port}`;

  const plain = await call(url, 'POST', '/api/dispatch', { raw: '{}', headers: { 'content-type': 'text/plain' } });
  ok('text/plain 写请求 → 415', plain.status === 415 && plain.data?.code === 'content-type', `实际 ${plain.status} ${plain.text.slice(0, 80)}`);
  const noType = await rawRequest(port, 'POST', '/api/dispatch', { 'content-length': 2 }, '{}');
  ok('不带 content-type 的写请求 → 415', noType.status === 415, `实际 ${noType.status}`);

  const evil = await call(url, 'POST', '/api/dispatch', { body: {}, headers: { origin: 'https://evil.example' } });
  ok('别的网站的 Origin → 403', evil.status === 403 && evil.data?.code === 'origin-mismatch', `实际 ${evil.status} ${evil.text.slice(0, 80)}`);
  const evilGet = await call(url, 'GET', '/api/sessions', { headers: { origin: 'https://evil.example' } });
  ok('读请求带别的网站的 Origin → 403', evilGet.status === 403, `实际 ${evilGet.status}`);
  const evilSite = await call(url, 'POST', '/api/agent-tasks', { body: { id: 'x', title: 'x' }, headers: { 'sec-fetch-site': 'cross-site' } });
  ok('浏览器标记为跨站的请求 → 403', evilSite.status === 403 && evilSite.data?.code === 'cross-site', `实际 ${evilSite.status}`);
  const nullOrigin = await call(url, 'POST', '/api/dispatch', { body: {}, headers: { origin: 'null' } });
  ok('Origin 为 null → 403', nullOrigin.status === 403, `实际 ${nullOrigin.status}`);

  const badHost = await rawRequest(port, 'GET', '/api/health', { host: 'evil.example:7788' });
  ok('Host 不是本机地址 → 403', badHost.status === 403 && badHost.data?.code === 'host-not-local', `实际 ${badHost.status} ${badHost.text.slice(0, 80)}`);

  // 面板自己的页面：同源，带 Origin，能正常派单
  const same = await call(url, 'POST', '/api/dispatch', {
    body: { objective: '同源请求', tasks: [TASK], sessionLabel: 'same-origin' },
    headers: { origin: local, 'sec-fetch-site': 'same-origin' },
  });
  ok('面板自己页面的写请求照常可用', same.status === 200 && typeof same.data?.sessionId === 'string', `实际 ${same.status} ${same.text.slice(0, 80)}`);

  // 本机脚本：不带 Origin
  const script = await call(url, 'POST', '/api/dispatch', { body: { objective: '脚本请求', tasks: [TASK], sessionLabel: 'script' } });
  ok('不带 Origin 的本机脚本照常可用', script.status === 200, `实际 ${script.status}`);

  const del = await call(url, 'DELETE', '/api/teams?id=no-such-team');
  ok('不带正文的 DELETE 不要求 content-type', del.status === 404 && /团队不存在/.test(del.data?.error ?? ''), `实际 ${del.status} ${del.text.slice(0, 60)}`);

  const okJob = await call(url, 'GET', `/api/job?id=${same.data.sessionId}`);
  ok('同源派的那一单能查到阶段', ['running', 'done'].includes(okJob.data?.phase), JSON.stringify(okJob.data));

  await panel.close();
}

// Windows 上刚关掉的面板可能还留着目录句柄，多给几次机会；清不掉也只告警，不影响结论。
for (let i = 0; i < 20; i += 1) {
  try { rmSync(TMP, { recursive: true, force: true }); break; } catch (e) {
    if (i === 19) console.warn('临时目录清理失败（不影响测试结论）：' + e.message);
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
}
console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n   - ')}`);
  process.exit(1);
}
console.log(`全部通过：${pass} 项`);
