#!/usr/bin/env node
/**
 * WorkBuddyCliDriver 验收（不需要 CLI 登录，也不碰真实进程）。
 *
 * 手法：注入假 spawn 返回一个伪造子进程，用来精确控制
 *   「输出什么」「退出码几」「什么时候退出」「是否被杀」。
 * 这样整条链路（派单→轮询→判定→中止→超时）都能在毫秒级验证，
 * 且不会误发真实任务、不会误杀本机进程。
 *
 * 真实 CLI 只在一处被验证：auth 检测的文案匹配（用实测得到的原文）。
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import {
  WorkBuddyCliDriver, parseCliOutput, extractText, DEFAULT_CLI_PATH,
} from '../src/drivers/WorkBuddyCliDriver.mjs';
import { createDrivers } from '../src/drivers/factory.mjs';
import { assertDriver } from '../src/drivers/MemberDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const eq = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), `实际 ${JSON.stringify(a)}`);

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-wbcli-'));
// 统一给用例一份「已配置凭据」。凭据层的无凭据分支由 tests/credentials.mjs 专门覆盖，
// 这里不该每个用例都重复测「没配凭据会怎样」。
const TOKEN_FILE = join(TMP, 'token');
// P1-A：探活的存在性检查不依赖真机路径——用 tmp 内 stub 文件当 cliPath，
// 真实 CLI 在不在本机都不影响注入 spawn 的链路验证。
const STUB_CLI = join(TMP, 'stub-cli');
writeFileSync(STUB_CLI, '');
writeFileSync(TOKEN_FILE, 'sk-test-driver-1234567890abcdef\n', 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 伪造子进程：可控输出、退出码、退出时机。 */
function fakeChild({ stdout = '', stderr = '', exitCode = 0, delayMs = 10, pid = 4242 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  if (delayMs >= 0) {
    setTimeout(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', exitCode, null);
    }, delayMs);
  }
  return child;
}

/** 记录调用参数，返回预设子进程。 */
function recorder(childOpts) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return fakeChild(childOpts);
  };
  return { spawn, calls };
}

const noKill = () => { killCalls.count++; return true; };
const killCalls = { count: 0, reset() { this.count = 0; } };
const killFn = () => { killCalls.count++; return true; };

const AUTH_OUT = 'Authentication required. Please use /login command to sign in to your account';
const OK_JSON = JSON.stringify({
  type: 'result', subtype: 'success', result: '已完成，文件已写入。',
  session_id: 'sess-abc', total_cost_usd: 0.012,
});

const TASK = () => ({
  taskId: 'task-cli',
  title: '写说明',
  brief: '写一段说明。',
  outputPath: join(TMP, `out-${Math.random().toString(36).slice(2, 7)}.md`),
  acceptance: { minBytes: 20, mustContain: ['说明'] },
});

console.log('\n[1] 契约、工厂与默认参数');
{
  const d = new WorkBuddyCliDriver({ spawn: recorder({}).spawn, kill: killFn });
  const check = assertDriver(d);
  ok('满足 MemberDriver 四方法契约', check.ok, check.errors.join('; '));
  eq('默认 id', d.id, 'workbuddy');
  eq('默认 kind', d.kind, 'workbuddy-cli');
  ok('成本低于豆包（3）', d.cost < 3, `实际 ${d.cost}`);
  eq('默认权限模式', d.permissionMode, 'acceptEdits');
  ok('默认 CLI 路径指向桌面端内置（或 env 覆盖）', process.env.WORKBUDDY_CLI_PATH
    ? DEFAULT_CLI_PATH === process.env.WORKBUDDY_CLI_PATH
    : /WorkBuddy.*cli.*bin.*codebuddy$/.test(DEFAULT_CLI_PATH.replace(/\\/g, '/')));

  const { drivers, skipped } = createDrivers([{ id: 'wb', kind: 'workbuddy-cli', enabled: true }]);
  eq('工厂能实例化 workbuddy-cli', drivers.map((x) => x.kind), ['workbuddy-cli']);
  eq('无跳过项', skipped.length, 0);

  const off = createDrivers([{ id: 'wb', kind: 'workbuddy-cli', enabled: false }]);
  eq('enabled:false 被跳过', off.skipped.length, 1);
}

console.log('\n[2] 输出解析（不假设单一 schema）');
{
  const a = parseCliOutput(OK_JSON);
  eq('标准 result 形状可解析', a.ok, true);
  eq('取出正文', a.text, '已完成，文件已写入。');

  const b = parseCliOutput(`[warning] 加载插件\n${OK_JSON}\n`);
  eq('JSON 前后夹日志也能解析', b.ok, true);
  eq('夹日志仍取到正文', b.text, '已完成，文件已写入。');

  const c = parseCliOutput(JSON.stringify({ content: [{ type: 'text', text: '块一' }, { type: 'text', text: '块二' }] }));
  eq('content 数组按块拼接', c.text, '块一\n块二');

  const d2 = parseCliOutput(JSON.stringify({ message: { content: [{ type: 'text', text: '嵌一层' }] } }));
  eq('message.content 嵌套可取', d2.text, '嵌一层');

  const e = parseCliOutput('这不是 JSON');
  eq('纯文本判为解析失败', e.ok, false);
  eq('失败时保留原文', e.text, '这不是 JSON');

  const f = parseCliOutput('   ');
  eq('空输出判失败', f.ok, false);
  eq('extractText 对 null 返回空串', extractText(null), '');
  eq('extractText 对字符串直返', extractText('裸串'), '裸串');
}

console.log('\n[3] 探活：三态 + 缓存');
{
  const missing = new WorkBuddyCliDriver({
    cliPath: join(TMP, 'no-such-cli'), spawn: recorder({}).spawn, kill: killFn,
  });
  const h0 = await missing.health();
  eq('CLI 不存在 → 探活失败', h0.ok, false);
  eq('失败码为 cli_missing', h0.meta.code, 'cli_missing');
  ok('提示改哪个配置项', /cliPath/.test(h0.detail), h0.detail);

  const { spawn, calls } = recorder({ stdout: AUTH_OUT, exitCode: 0, delayMs: 5 });
  const unauth = new WorkBuddyCliDriver({ cliPath: STUB_CLI, credentialsPath: TOKEN_FILE, spawn, kill: killFn });
  const h1 = await unauth.health();
  eq('未登录 → 探活失败', h1.ok, false);
  eq('失败码为 auth_required', h1.meta.code, 'auth_required');
  ok('失败说明指出凭据无效（不再误导去 /login）', /无效/.test(h1.detail) && !/先运行.*\/login/.test(h1.detail), h1.detail);
  eq('确实跑了一次 CLI', calls.length, 1);

  const h2 = await unauth.health();
  eq('缓存命中不打第二次', calls.length, 1);
  eq('缓存标记', h2.cached, true);

  const okRec = recorder({ stdout: OK_JSON, exitCode: 0, delayMs: 5 });
  const good = new WorkBuddyCliDriver({ cliPath: STUB_CLI, credentialsPath: TOKEN_FILE, spawn: okRec.spawn, kill: killFn });
  const h3 = await good.health();
  eq('已登录 → 探活通过', h3.ok, true);
  ok('探活说明含 CLI', /WorkBuddy CLI/.test(h3.detail), h3.detail);

  const nonZero = new WorkBuddyCliDriver({
    cliPath: STUB_CLI, credentialsPath: TOKEN_FILE, spawn: recorder({ stderr: 'boom', exitCode: 2 }).spawn, kill: killFn,
  });
  const h4 = await nonZero.health();
  eq('非 0 退出 → 探活失败', h4.ok, false);
  eq('失败码为 exit_nonzero', h4.meta.code, 'exit_nonzero');
  ok('带 stderr 线索', /boom/.test(h4.detail), h4.detail);
}

console.log('\n[4] 派单：参数拼装与指令内容');
{
  const rec = recorder({ stdout: OK_JSON, exitCode: 0, delayMs: 5 });
  const d = new WorkBuddyCliDriver({ cliPath: STUB_CLI, credentialsPath: TOKEN_FILE, spawn: rec.spawn, kill: killFn });
  const task = TASK();
  const handle = await d.assign(task);

  eq('只跑了一次', rec.calls.length, 1);
  const { cmd, args, opts } = rec.calls[0];
  eq('用 node 跑 CLI 脚本', cmd, process.execPath);
  eq('第一参是 CLI 路径', args[0], STUB_CLI);
  ok('带 -p 非交互标记', args.includes('-p'), args.join(' '));
  ok('输出格式为 json', args.includes('--output-format') && args.includes('json'));
  ok('权限模式 acceptEdits', args.includes('--permission-mode') && args.includes('acceptEdits'));
  eq('--add-dir 指向产物目录', args[args.indexOf('--add-dir') + 1], dirname(task.outputPath));
  eq('cwd 就是产物目录', opts.cwd, dirname(task.outputPath));
  ok('windowsHide 开启（不弹黑框）', opts.windowsHide === true);

  const promptArg = args[args.indexOf('-p') + 1];
  ok('指令含绝对产物路径', promptArg.includes(task.outputPath));
  ok('指令含体积要求', promptArg.includes('字节'));
  ok('指令声明无交互、不要提问', /不要提问/.test(promptArg));
  ok('指令限定只写目标文件', /只允许写入/.test(promptArg));

  ok('句柄带 handleId / taskId / pid', Boolean(handle.handleId && handle.taskId && handle.pid), JSON.stringify(handle));
  eq('句柄记的任务号正确', handle.taskId, task.taskId);
}

console.log('\n[5] 结果判定：running → done → 幂等');
{
  const task = TASK();
  writeFileSync(task.outputPath, '这是一段说明，内容足够长以满足体积要求。', 'utf8');
  const rec = recorder({ stdout: OK_JSON, exitCode: 0, delayMs: 60 });
  const d = new WorkBuddyCliDriver({ cliPath: STUB_CLI, credentialsPath: TOKEN_FILE, spawn: rec.spawn, kill: killFn });
  const handle = await d.assign(task);

  const r1 = await d.readResult(handle);
  eq('未退出时为 running', r1.status, 'running');
  eq('running 时也报产物存在', r1.artifactExists, true);

  await sleep(120);
  const r2 = await d.readResult(handle);
  eq('退出码 0 → done', r2.status, 'done');
  eq('报产物存在', r2.artifactExists, true);
  eq('解析标记为成功', r2.parseOk, true);
  ok('回带 CLI 正文摘要', /已完成/.test(r2.text ?? ''), r2.text);
  ok('原始输出已落盘', Boolean(r2.rawPath) && existsSync(r2.rawPath), r2.rawPath);

  const r3 = await d.readResult(handle);
  eq('重复读结果一致（幂等）', r3.status, 'done');
  eq('重复读产物判定一致', r3.artifactExists, true);
}

console.log('\n[6] 失败路径：非 0 退出 / 未登录 / 产物缺失');
{
  const bad = new WorkBuddyCliDriver({
    cliPath: STUB_CLI, credentialsPath: TOKEN_FILE,
    spawn: recorder({ stderr: 'Error: EACCES 权限不足', exitCode: 7, delayMs: 5 }).spawn,
    kill: killFn,
  });
  const t1 = TASK();
  const h1 = await bad.assign(t1);
  await sleep(40);
  const r1 = await bad.readResult(h1);
  eq('非 0 退出 → failed', r1.status, 'failed');
  eq('带退出码', r1.exitCode, 7);
  ok('失败原因含 stderr', /EACCES/.test(r1.message), r1.message);
  ok('失败也留原始输出', Boolean(r1.rawPath) && existsSync(r1.rawPath), r1.rawPath);

  const unauthRun = new WorkBuddyCliDriver({
    cliPath: STUB_CLI, credentialsPath: TOKEN_FILE,
    spawn: recorder({ stdout: AUTH_OUT, exitCode: 1, delayMs: 5 }).spawn,
    kill: killFn,
  });
  const h2 = await unauthRun.assign(TASK());
  await sleep(40);
  const r2 = await unauthRun.readResult(h2);
  eq('未登录 → failed', r2.status, 'failed');
  ok('失败原因指向登录', /未登录|\/login/.test(r2.message), r2.message);

  // 退出 0 但没写文件：不谎报成功，把「产物不存在」如实交给验收层
  const noArtifact = new WorkBuddyCliDriver({
    cliPath: STUB_CLI, credentialsPath: TOKEN_FILE,
    spawn: recorder({ stdout: OK_JSON, exitCode: 0, delayMs: 5 }).spawn,
    kill: killFn,
  });
  const t3 = TASK();
  const h3 = await noArtifact.assign(t3);
  await sleep(40);
  const r3 = await noArtifact.readResult(h3);
  eq('退出 0 但产物缺失仍报 done（由验收层判死）', r3.status, 'done');
  eq('如实标注产物不存在', r3.artifactExists, false);
  ok('提示语说明产物不存在', /产物不存在/.test(r3.message), r3.message);
}

console.log('\n[7] 中止与超时');
{
  killCalls.reset();
  const d = new WorkBuddyCliDriver({
    cliPath: STUB_CLI, credentialsPath: TOKEN_FILE, spawn: recorder({ exitCode: 0, delayMs: -1 }).spawn, kill: killFn,
  });
  const h = await d.assign(TASK());
  const ab = await d.abort(h);
  eq('中止返回 ok', ab.ok, true);
  ok('说明已终止进程树', /终止/.test(ab.detail), ab.detail);
  eq('确实调用了 kill', killCalls.count, 1);
  const r = await d.readResult(h);
  eq('中止后读结果为 failed', r.status, 'failed');
  eq('带 aborted 标记', r.aborted, true);
  eq('重复中止不报错', (await d.abort(h)).ok, true);

  killCalls.reset();
  const slow = new WorkBuddyCliDriver({
    cliPath: STUB_CLI, credentialsPath: TOKEN_FILE,
    timeoutMs: 20,
    spawn: recorder({ exitCode: 0, delayMs: 5000 }).spawn,
    kill: killFn,
  });
  const hs = await slow.assign(TASK());
  await sleep(60);
  const rs = await slow.readResult(hs);
  eq('超时 → failed', rs.status, 'failed');
  eq('带 timeout 标记', rs.timeout, true);
  ok('超时会杀进程', killCalls.count >= 1, `kill 次数 ${killCalls.count}`);

  const unknown = await d.readResult({ handleId: 'nope' });
  eq('未知句柄 → failed', unknown.status, 'failed');
  eq('未知句柄中止返回 ok:false', (await d.abort({ handleId: 'nope' })).ok, false);
}

console.log('\n[8] 与路由联动：未登录成员被淘汰（安全边界）');
{
  const cli = new WorkBuddyCliDriver({
    id: 'workbuddy',
    cliPath: STUB_CLI, credentialsPath: TOKEN_FILE,
    spawn: recorder({ stdout: AUTH_OUT, exitCode: 0, delayMs: 5 }).spawn,
    kill: killFn,
  });
  const controller = new CollabController({
    drivers: [cli, new MockDriver({ id: 'mock-writer', latencyMs: 10, capabilities: { 'file-write': 0.9 } })],
    sessionsRoot: join(TMP, 'sessions'),
    notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  const probes = await controller.probeDrivers();
  const wb = probes.find((p) => p.id === 'workbuddy');
  eq('探活里 workbuddy 不可用', wb.ok, false);
  // 文案必须说实话：不能让人再去「进交互界面输 /login」，那个界面不存在。
  ok('探活原因指出凭据问题', /无效|未配置/.test(wb.detail ?? ''), wb.detail);
  ok('不再误导去 /login', !/先运行.*\/login/.test(wb.detail ?? ''), wb.detail);
  ok('原因里带凭据来源与指纹，但不含 token', /指纹/.test(wb.detail ?? '') && !wb.detail.includes('sk-test-driver'), wb.detail);

  const run = await controller.run({
    objective: '验证未登录成员不会被派单',
    skipDiscussion: true,
    sessionLabel: 'wbcli-gate',
    tasks: [{
      taskId: 'task-gate', title: '写要点', brief: '写要点。',
      requiredCapabilities: ['file-write'], permissionNeeded: 'write',
      acceptance: { minBytes: 20, mustContain: ['要点'] },
    }],
  });
  eq('任务派给 mock 而非未登录的 workbuddy', run.results[0].driverId, 'mock-writer');
  eq('任务仍能验收通过', run.results[0].accepted, true);
}

// 已注入凭据但服务端仍拒绝 —— 必须区分「凭据无效」和「根本没配凭据」，
// 否则用户会以为环境变量没生效，反复重设同一个坏 token。
process.env.CODEBUDDY_AUTH_TOKEN = 'placeholder-invalid-token';
try {
  const withToken = new WorkBuddyCliDriver({
    cliPath: STUB_CLI, credentialsPath: TOKEN_FILE,
    spawn: recorder({ stdout: AUTH_OUT, exitCode: 0, delayMs: 5 }).spawn,
    kill: killFn,
  });
  const h = await withToken.health();
  eq('注入凭据被拒时仍判不可用', h.ok, false);
  ok('文案指出注入的凭据无效', /无效/.test(h.detail ?? ''), h.detail);
  eq('meta 记录了注入的变量名', h.meta?.envKeys?.[0], 'CODEBUDDY_AUTH_TOKEN');
} finally {
  delete process.env.CODEBUDDY_AUTH_TOKEN;
}

rmSync(TMP, { recursive: true, force: true });

console.log('\n' + '='.repeat(50));
if (fail) {
  console.log(`失败 ${fail} 项：\n  - ${failures.join('\n  - ')}`);
  process.exitCode = 1;
} else {
  console.log(`全部通过：${pass} 项`);
}
