/**
 * 单文件冒烟：bundle 产出后必须真跑这几条路径才算打包成功。
 * 只读探活 + mock 派单，不派真 GUI 任务、不耗额度。
 *   node scripts/_single-smoke.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, copyFileSync, readFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = join(ROOT, 'agent-collab.single.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'collab-single-'));
let pass = 0;
let fail = 0;
const ok = (cond, name) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`); }
};
const run = (args, env = process.env, cwd = ROOT) =>
  spawnSync(process.execPath, [BUNDLE, ...args], { env, encoding: 'utf8', timeout: 60000, cwd });

console.log('\n[1] 项目内跑 bundle（读项目 config）');
{
  const r = run(['drivers']);
  ok(r.status === 0, `drivers exit 0（实际 ${r.status}）`);
  ok(/workbuddy-ui/.test(r.stdout) && /已禁用\/跳过/.test(r.stdout), '真成员探活 + 禁用显式告警');
}

console.log('\n[2] 拷到空目录跑（内嵌配置回退）');
{
  const isolated = join(tmp, 'isolated');
  mkdirSync(isolated, { recursive: true });
  copyFileSync(BUNDLE, join(isolated, 'agent-collab.single.mjs'));
  const r = run(['drivers'], process.env, isolated);
  ok(r.status === 0, `空目录 drivers exit 0（实际 ${r.status}）`);
  ok(/\[模拟\]/.test(r.stdout), '内嵌默认配置生效（含 mock 标签）');
  ok(/已禁用\/跳过/.test(r.stdout), '内嵌配置含禁用成员告警');
}

console.log('\n[3] bundle run 派 mock 任务（env 指定配置）');
{
  mkdirSync(join(tmp, 'config'), { recursive: true });
  const configPath = join(tmp, 'config', 'collab.json');
  writeFileSync(configPath, JSON.stringify({
    version: 2, sessionsRoot: '../sessions',
    routePolicy: { maxConcurrent: 1, weights: { fit: 0.6, availability: 0.25, cost: 0.15 } },
    notify: { channels: [{ type: 'json' }] },
    drivers: [{ id: 'm1', kind: 'mock', cost: 1, latencyMs: 20, capabilities: { 'file-write': 1 } }],
  }));
  const tasksPath = join(tmp, 'tasks.json');
  writeFileSync(tasksPath, JSON.stringify([
    { taskId: 's1', title: '单文件冒烟任务', brief: '写一段不少于 20 字节的说明。', requiredCapabilities: ['file-write'], permissionNeeded: 'write', acceptance: { minBytes: 20 } },
  ]));
  const r = run(['run', tasksPath, '--no-discussion', '--label', 'single-smoke'], { ...process.env, AGENT_COLLAB_CONFIG: configPath });
  ok(r.status === 0, `run exit 0（实际 ${r.status}）`);
  ok(/验收通过/.test(r.stdout), 'bundle 内验收器工作');
  const dir = /会话目录：(.+)/.exec(r.stdout)?.[1]?.trim();
  ok(Boolean(dir) && readFileSync(join(dir, 'ledger.jsonl'), 'utf8').includes('task.verified'), 'bundle 账本落盘');
}

console.log('\n[4] core 缺失时 discuss 退化（分发到无 dsh-debate 机器）');
{
  const r = run(['discuss', '单文件冒烟'], { ...process.env, DSH_DEBATE_PLUGIN: join(tmp, 'no-such-plugin') });
  ok(r.status === 0, `discuss exit 0（实际 ${r.status}）`);
  ok(/内置 mock 退化/.test(r.stdout), '终稿标注退化来源');
}

console.log('\n[5] bundle 面板（内嵌 HTML 与工牌回退）');
{
  // 单文件打包后 ROOT=resolve(HERE,'..') 会指向产物父目录；多套一层空目录避免误命中 [3] 步的 tmp/config/collab.json
  const isolated = join(tmp, 'iso-wrap', 'isolated');
  mkdirSync(isolated, { recursive: true });
  copyFileSync(BUNDLE, join(isolated, 'agent-collab.single.mjs'));
  const child = spawn(process.execPath, [join(isolated, 'agent-collab.single.mjs'), 'panel', '--port', '7799'], { cwd: isolated, stdio: 'ignore' });
  let health = null;
  let html = null;
  let fleetStatus = 0;
  let fleetHtml = '';
  let cardsJson = null;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 300));
    try {
      health = await (await fetch('http://127.0.0.1:7799/api/health')).json();
      html = await (await fetch('http://127.0.0.1:7799/')).text();
      const fr = await fetch('http://127.0.0.1:7799/fleet.html');
      fleetStatus = fr.status;
      fleetHtml = await fr.text();
      cardsJson = await (await fetch('http://127.0.0.1:7799/api/agent-cards')).json();
      break;
    } catch { /* 还没起 */ }
  }
  child.kill();
  ok(Boolean(health?.ok ?? health?.sessionsRoot), '面板 /api/health 响应');
  ok(/<html|<!doctype/i.test(html ?? ''), '根路径返回内嵌面板页');
  ok(fleetStatus === 200 && /<html|<!doctype/i.test(fleetHtml), `/fleet.html 返回内嵌编队页（实际 ${fleetStatus}）`);
  const requiredCards = ['doubao', 'workbuddy-ui', 'qwenwork-ui'];
  const cardById = new Map((cardsJson?.cards ?? []).map((x) => [x.card?.agentId, x.card]));
  const cardsOk = requiredCards.every((id) => Boolean(cardById.get(id)?.description?.trim()));
  ok(cardsOk, `单文件 /api/agent-cards 含完整内置工牌描述（${requiredCards.map((id) => `${id}:${cardById.get(id)?.description ? 'ok' : 'empty'}`).join(', ')}）`);
}

console.log('\n[6] bundle 面板 S1 路径：dispatch / SSE / artifact / lock');
{
  const configPath = join(tmp, 'config', 'collab.json');
  const child = spawn(process.execPath, [BUNDLE, 'panel', '--port', '7801'], {
    cwd: join(tmp, 'isolated'),
    env: { ...process.env, AGENT_COLLAB_CONFIG: configPath },
    stdio: 'ignore',
  });
  const base = 'http://127.0.0.1:7801';
  let up = false;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 300));
    try { up = (await (await fetch(`${base}/api/health`)).json()).ok === true; if (up) break; } catch { /* 还没起 */ }
  }
  ok(up, 'bundle 面板起得来');
  const frames = [];
  const stream = httpGet(`${base}/api/stream`, (res) => {
    res.setEncoding('utf8');
    res.on('data', (c) => frames.push(c));
  });
  await new Promise((r) => setTimeout(r, 200));
  // 这个配置里只有 mock 成员；派单默认排除 mock，冒烟走的是链路，显式放开
  const d = await (await fetch(`${base}/api/dispatch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ objective: '单文件 S1 冒烟', tasks: [{ title: '冒烟', brief: '写不少于 5 字节。', acceptance: { minBytes: 5 } }], excludeMocks: false }),
  })).json();
  ok(typeof d.sessionId === 'string' && d.taskCount === 1, 'bundle dispatch 同步返回 sessionId');
  let accepted = false;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const s = await (await fetch(`${base}/api/session?id=${d.sessionId}`)).json();
    if (s.results?.[0]?.accepted) { accepted = true; break; }
  }
  ok(accepted, 'bundle 后台 run 验收通过');
  const job = await (await fetch(`${base}/api/job?id=${d.sessionId}`)).json();
  ok(job.phase === 'done' && job.source === 'memory', `bundle /api/job 报告 done（实际 ${job.phase}/${job.source}）`);
  const index = await (await fetch(`${base}/api`)).json();
  ok(Array.isArray(index.routes) && index.routes.some((r) => r.path === '/api/job'), 'bundle GET /api 列出接口清单');
  const plain = await fetch(`${base}/api/dispatch`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  ok(plain.status === 415, `bundle 写请求只收 application/json（实际 ${plain.status}）`);
  const healthNow = await (await fetch(`${base}/api/health`)).json();
  let portFile = null;
  try { portFile = JSON.parse(readFileSync(join(healthNow.sessionsRoot, '.panel-port.json'), 'utf8')); } catch { /* 没写出来 */ }
  ok(portFile?.port === 7801 && portFile?.pid === healthNow.pid, `bundle 面板写了端口文件（实际 ${JSON.stringify(portFile)}）`);
  ok(frames.join('').includes('event: ledger.append'), 'bundle SSE 推 ledger.append');
  const art = await fetch(`${base}/api/artifact?id=${d.sessionId}&taskId=task-1`);
  ok(art.status === 200 && /text\/plain/.test(art.headers.get('content-type')), 'bundle artifact 可读');
  ok((await (await fetch(`${base}/api/lock`)).json()).busy === false, 'bundle mock 单不占 GUI 锁');
  stream.destroy();
  child.kill();
}

console.log(`\n${'='.repeat(50)}`);
if (fail) { console.log(`失败 ${fail} 项 / 通过 ${pass} 项`); process.exit(1); }
console.log(`全部通过：${pass} 项`);