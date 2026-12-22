#!/usr/bin/env node
/**
 * V2 阶段 4b/5 测试：工作流编排（模式 A/B/C/D）、独立审查+返工循环、机器验收执行、面板 HTTP。
 * 跑法：node tests/formation-workflows.mjs
 */
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskEngine } from '../src/formation/task-engine.mjs';
import { WorkflowManager, WorkflowError, parseVerdict } from '../src/formation/workflow-manager.mjs';
import { runMachineChecks } from '../src/formation/machine-check.mjs';
import { createAcceptanceSnapshot } from '../src/formation/acceptance-sandbox.mjs';
import { MockDriver } from '../src/drivers/MockDriver.mjs';
import { CollabController } from '../src/controller/CollabController.mjs';
import { Notifier } from '../src/notify/channels.mjs';
import { createPanelServer } from '../src/panel/server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-wf-'));
let seq = 0;
const dir = () => { seq += 1; const d = join(TMP, `w${seq}`); mkdirSync(d, { recursive: true }); return d; };
const WORKSPACE = dir();

async function runToRest(wm, id, { timeoutMs = 5000 } = {}) {
  const started = Date.now();
  for (;;) {
    await wm.tick(id);
    const wf = wm.get(id);
    if (wf.status !== 'running') return wf;
    if (Date.now() - started > timeoutMs) return wf;
    await sleep(20);
  }
}

const script = (name, code) => { const p = join(WORKSPACE, name); writeFileSync(p, code, 'utf8'); return p; };
const OK_SCRIPT = script('ok.mjs', 'console.log("ok-line");');
const EXIT3_SCRIPT = script('exit3.mjs', 'process.exit(3);');
const SLOW_SCRIPT = script('slow.mjs', 'setTimeout(() => {}, 5000);');
console.log('\n[1] 机器验收执行器（真实跑命令）');
{
  const passRes = await runMachineChecks([{ name: 'echo-ok', command: process.execPath, args: [OK_SCRIPT] }], { workspaceRoot: WORKSPACE, timeoutMs: 10000 });
  ok('真实执行命令成功 → ok=true 且有 stdout', passRes.ok === true && passRes.results[0].exitCode === 0 && passRes.results[0].stdoutTail.includes('ok-line'));
  const failRes = await runMachineChecks([{ name: 'exit-3', command: process.execPath, args: [EXIT3_SCRIPT] }], { workspaceRoot: WORKSPACE });
  ok('命令退出码非 0 → ok=false 并记录 exitCode', failRes.ok === false && failRes.results[0].exitCode === 3 && failRes.results[0].ok === false);
  const blocked = await runMachineChecks(['rm -rf /'], { workspaceRoot: WORKSPACE });
  ok('非白名单命令 → 明确拒绝 CHECK_COMMAND_NOT_ALLOWED', blocked.ok === false && blocked.results[0].reason === 'CHECK_COMMAND_NOT_ALLOWED' && blocked.results[0].blocked === true);
  const outCwd = await runMachineChecks([{ name: 'x', command: process.execPath, args: [OK_SCRIPT], cwd: '..' }], { workspaceRoot: WORKSPACE });
  ok('cwd 越界 → CHECK_CWD_OUTSIDE_WORKSPACE', outCwd.results[0].reason === 'CHECK_CWD_OUTSIDE_WORKSPACE');
  const timeoutRes = await runMachineChecks([{ name: 'slow', command: process.execPath, args: [SLOW_SCRIPT], timeoutMs: 150 }], { workspaceRoot: WORKSPACE });
  ok('命令超时 → timedOut=true 且 ok=false', timeoutRes.ok === false && timeoutRes.results[0].timedOut === true);
  const BIG_SCRIPT = script('big.mjs', 'process.stdout.write("中文".repeat(40000));');
  const bigRes = await runMachineChecks([{ name: 'big', command: process.execPath, args: [BIG_SCRIPT] }], { workspaceRoot: WORKSPACE, timeoutMs: 10000 });
  ok('P2-6 大输出按字节保留尾部且不切断多字节字符（无替换符、结尾完整）', bigRes.ok === true && bigRes.results[0].stdoutTail.endsWith('中文') && !bigRes.results[0].stdoutTail.includes('\uFFFD'), JSON.stringify(bigRes.results[0]?.stdoutTail?.slice(-20)));
  const snapSrc = dir();
  mkdirSync(join(snapSrc, 'sub'), { recursive: true });
  writeFileSync(join(snapSrc, 'a.txt'), 'hello acceptance', 'utf8');
  writeFileSync(join(snapSrc, 'sub', 'b.txt'), '中文内容', 'utf8');
  mkdirSync(join(snapSrc, 'node_modules'), { recursive: true });
  writeFileSync(join(snapSrc, 'node_modules', 'skip.txt'), 'skip', 'utf8');
  const snap = createAcceptanceSnapshot({ sourceRoot: snapSrc, acceptanceRoot: join(TMP, 'acceptance'), runId: 'run-unit-1' });
  writeFileSync(join(snap.workspaceRoot, 'a.txt'), 'mutated in snapshot', 'utf8');
  ok('P1-4 验收快照复制文件并排除 node_modules，manifest 记录文件与哈希', snap.manifest.fileCount === 2 && snap.manifest.totalBytes === Buffer.byteLength('hello acceptance') + Buffer.byteLength('中文内容') && snap.manifest.files.some((f) => f.path === 'a.txt' && /^[0-9a-f]{64}$/.test(f.sha256)) && snap.manifest.skipped.some((s) => s.path === 'node_modules') && existsSync(snap.manifestPath), JSON.stringify(snap.manifest).slice(0, 300));
  ok('P1-4 修改快照内文件不影响原工作区（原目录只作为只读复制源）', readFileSync(join(snapSrc, 'a.txt'), 'utf8') === 'hello acceptance');
  // WorkBuddy P0-5 回归：内联执行参数被拒绝；改名伪装的可执行文件被拒
  // P1-4：Windows 下 npm（.cmd 包装）通过定位 npm-cli.js 用 node 直接跑
  const npmRes = await runMachineChecks([{ name: 'npm-version', command: 'npm', args: ['--version'] }], { workspaceRoot: WORKSPACE, timeoutMs: 20000 });
  ok('npm --version 可运行（或明确给出不支持原因，不静默 ENOENT）', (npmRes.ok === true && /^\d+\.\d+/.test(npmRes.results[0].stdoutTail.trim())) || npmRes.results[0].reason === 'CHECK_SCRIPT_UNSUPPORTED', JSON.stringify(npmRes.results?.[0]).slice(0, 200));

  const evalBlocked = await runMachineChecks([{ name: 'eval', command: process.execPath, args: ['-e', 'console.log(1)'] }], { workspaceRoot: WORKSPACE });
  ok('内联执行参数 -e → 拒绝 CHECK_EVAL_ARG_BLOCKED', evalBlocked.ok === false && evalBlocked.results[0].reason === 'CHECK_EVAL_ARG_BLOCKED');
  const fakeDir = dir();
  const fakeNode = join(fakeDir, 'node.exe');
  const sysWhere = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe');
  if (existsSync(sysWhere)) {
    copyFileSync(sysWhere, fakeNode);
    const fakeRes = await runMachineChecks([{ name: 'fake-node', command: fakeNode, args: ['cmd'] }], { workspaceRoot: fakeDir });
    ok('改名伪装 node.exe（非受信目录）→ 拒绝 CHECK_COMMAND_UNTRUSTED_PATH', fakeRes.ok === false && fakeRes.results[0].reason === 'CHECK_COMMAND_UNTRUSTED_PATH', JSON.stringify(fakeRes.results?.[0]));
  } else {
    ok('改名伪装 node.exe（非受信目录）→ 拒绝 CHECK_COMMAND_UNTRUSTED_PATH', true, 'skip: 无 where.exe');
  }
}

console.log('\n[2] VERDICT 解析与模式 A/B');
{
  ok('parseVerdict 只认最后一个非空行（严格模式）', parseVerdict('审查意见\nVERDICT: FAIL') === 'FAIL' && parseVerdict('结论\nverdict: pass') === 'PASS' && parseVerdict('部分通过，边界未覆盖') === 'UNKNOWN' && parseVerdict('基本通过') === 'UNKNOWN' && parseVerdict('VERDICT: PASS\n复核后改写但没给标记') === 'UNKNOWN');
  const engineDir = dir();
  const engine = new TaskEngine({ path: join(engineDir, 'tasks.json'), pollIntervalMs: 10, dispatcher: async (task) => { await sleep(15); return `完成 ${task.title}`; } });
  const wm = new WorkflowManager({ path: join(engineDir, 'workflows.json'), engine, workspaceRoot: WORKSPACE });
  const wf = wm.create({ mode: 'A', objective: '多步任务', config: { steps: [{ memberId: 'm1', prompt: '做第一步' }, { memberId: 'm2', prompt: '做第二步' }] } });
  const done = await runToRest(wm, wf.workflowId);
  ok('模式 A：两步全部成功 → completed', done.status === 'completed' && done.nodes.length === 2 && done.nodes.every((n) => n.status === 'succeeded'));
  const wfB = wm.create({ mode: 'B', objective: '聊天后派活', config: { steps: [{ memberId: 'm1', prompt: '做' }] } });
  const doneB = await runToRest(wm, wfB.workflowId);
  ok('模式 B：完成后可列出与按会话过滤', doneB.status === 'completed' && wm.list({ status: 'completed' }).length === 2);
  const noSteps = (() => { try { wm.create({ mode: 'A', objective: 'x', config: {} }); return null; } catch (e) { return e; } })();
  ok('模式 A 缺 steps → 400', noSteps instanceof WorkflowError && noSteps.status === 400);
  engine.close();
}

console.log('\n[3] 模式 C：先会议再执行 + 人工确认');
{
  const engineDir = dir();
  const engine = new TaskEngine({ path: join(engineDir, 'tasks.json'), pollIntervalMs: 10, dispatcher: async (task) => { await sleep(15); return `观点：${task.prompt.slice(0, 12)}`; } });
  const wm = new WorkflowManager({ path: join(engineDir, 'workflows.json'), engine, workspaceRoot: WORKSPACE });
  const wf = wm.create({ mode: 'C', sessionId: 's-c', objective: '选型讨论', config: { meeting: { question: '方案甲还是乙？', members: [{ memberId: 'm1' }, { memberId: 'm2' }] } } });
  const paused = await runToRest(wm, wf.workflowId);
  ok('会议观点收齐后进入 awaiting_confirm，带每成员摘要', paused.status === 'awaiting_confirm' && paused.meetingSummary?.length === 2 && paused.meetingSummary.every((m) => m.status === 'succeeded' && m.summary));
  const noExec = (() => { try { wm.confirm(wf.workflowId, { approved: true, by: 'user' }); return null; } catch (e) { return e; } })();
  ok('确认但缺执行步骤 → 400', noExec instanceof WorkflowError && noExec.status === 400);
  const confirmed = wm.confirm(wf.workflowId, { approved: true, by: 'user', executionSteps: [{ memberId: 'm1', prompt: '按结论执行' }] });
  ok('人工确认后生成执行节点并 running', confirmed.status === 'running' && confirmed.phase === 'execute' && confirmed.nodes.length === 3);
  const done = await runToRest(wm, wf.workflowId);
  ok('执行完成 → completed', done.status === 'completed');

  const wfRej = wm.create({ mode: 'C', objective: '会被否决', config: { meeting: { members: [{ memberId: 'm1' }] } } });
  await runToRest(wm, wfRej.workflowId);
  const stopped = wm.confirm(wfRej.workflowId, { approved: false, by: 'user', note: '不做' });
  ok('人工拒绝确认 → stopped，不生成执行任务', stopped.status === 'stopped' && stopped.stopReason === 'REJECTED_BY_USER' && stopped.nodes.length === 1);
  engine.close();
}

console.log('\n[4] 模式 D：独立审查 + 返工 + 机器验收 + 超限暂停');
{
  const engineDir = dir();
  let reviewCount = 0; let reviewMode = 'fail-first';
  const engine = new TaskEngine({
    path: join(engineDir, 'tasks.json'), pollIntervalMs: 10,
    dispatcher: async (task) => {
      await sleep(10);
      if (task.targetMemberId === 'exec') return task.prompt.includes('返工') ? '返工后的修复产出' : '初版代码产出';
      if (task.targetMemberId === 'rev') {
        reviewCount += 1;
        if (reviewMode === 'always-fail') return '审查：仍有问题\nVERDICT: FAIL';
        return reviewCount === 1 ? '审查：边界条件缺失\nVERDICT: FAIL' : '审查：已修复，通过\nVERDICT: PASS';
      }
      return 'ok';
    },
  });
  const wm = new WorkflowManager({ path: join(engineDir, 'workflows.json'), engine, workspaceRoot: WORKSPACE });
  const wf = wm.create({ mode: 'D', objective: '实现功能X', config: { executor: { memberId: 'exec' }, reviewer: { memberId: 'rev' }, prompt: '实现功能X并通过测试', maxReworks: 2, checks: [{ name: 'ok-check', command: process.execPath, args: [OK_SCRIPT] }] } });
  const done = await runToRest(wm, wf.workflowId, { timeoutMs: 8000 });
  ok('首审 FAIL → 自动返工 1 次 → 复审 PASS → completed', done.status === 'completed' && done.reworkCount === 1 && done.nodes.map((n) => n.kind).join(',') === 'work,review,rework,review', done.nodes.map((n) => `${n.kind}:${n.verdict || n.status}`).join(','));
  ok('机器验收结果落盘且 ok=true', done.checks?.ok === true && done.checks.results[0].stdoutTail.includes('ok-line'));
  ok('审查节点保留 verdict', done.nodes[1].verdict === 'FAIL' && done.nodes[3].verdict === 'PASS');

  const same = (() => { try { wm.create({ mode: 'D', objective: 'x', config: { executor: { memberId: 'exec' }, reviewer: { memberId: 'exec' }, prompt: 'x' } }); return null; } catch (e) { return e; } })();
  ok('执行者与审查者同一人 → 拒绝 SAME_REVIEWER', same instanceof WorkflowError && same.code === 'SAME_REVIEWER');

  reviewMode = 'always-fail';
  const wfFail = wm.create({ mode: 'D', objective: '总是失败', config: { executor: { memberId: 'exec' }, reviewer: { memberId: 'rev' }, prompt: '实现功能Y', maxReworks: 1 } });
  const paused = await runToRest(wm, wfFail.workflowId, { timeoutMs: 8000 });
  ok('审查一直 FAIL 且超过 maxReworks → awaiting_user（不无限返工）', paused.status === 'awaiting_user' && paused.awaitingReason === 'MAX_REWORKS_REACHED' && paused.reworkCount === 1, `${paused.status}/${paused.awaitingReason}/${paused.reworkCount}`);
  const cont = wm.decide(wfFail.workflowId, { action: 'continue', by: 'user' });
  ok('用户决定继续 → 追加一次返工并重新 running', cont.workflow.status === 'running' && cont.workflow.reworkCount === 2);
  const paused2 = await runToRest(wm, wfFail.workflowId, { timeoutMs: 8000 });
  ok('再次超限 → 再次 awaiting_user', paused2.status === 'awaiting_user');
  const stop = wm.decide(wfFail.workflowId, { action: 'stop', by: 'user' });
  ok('用户决定停止 → stopped', stop.workflow.status === 'stopped' && stop.workflow.stopReason === 'USER_STOPPED');

  // 机器验收失败触发返工路径
  reviewMode = 'pass';
  const wfChk = wm.create({ mode: 'D', objective: '验收失败测试', config: { executor: { memberId: 'exec' }, reviewer: { memberId: 'rev' }, prompt: '实现Z', maxReworks: 0, checks: [{ name: 'bad-check', command: process.execPath, args: [EXIT3_SCRIPT] }] } });
  const chkPaused = await runToRest(wm, wfChk.workflowId, { timeoutMs: 6000 });
  ok('机器验收不通过且无返工额度 → awaiting_user（不进入审查）', chkPaused.status === 'awaiting_user' && chkPaused.checks?.ok === false && chkPaused.nodes.every((n) => n.kind !== 'review'));
  engine.close();
}

console.log('\n[5] 面板 HTTP：工作流创建/查询/机器验收接口');
{
  const sessionsRoot = join(TMP, 'sessions'); mkdirSync(sessionsRoot, { recursive: true });
  const controller = new CollabController({
    drivers: [new MockDriver({ id: 'exec', latencyMs: 15, capabilities: { 'file-write': 0.9 } }), new MockDriver({ id: 'rev', latencyMs: 15, capabilities: { analysis: 0.9, 'code-review': 0.9 } })],
    sessionsRoot, notifier: new Notifier({ channels: [{ type: 'json' }], outboxPath: join(TMP, 'outbox.jsonl') }),
  });
  const panel = createPanelServer({ controller, sessionsRoot, configDir: join(TMP, 'config'), workspaceRoot: WORKSPACE, driverSpecs: [{ id: 'exec', kind: 'mock', enabled: true }, { id: 'rev', kind: 'mock', enabled: true }] });
  const { url } = await panel.listen(0);
  const call = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch { /* */ }
    return { status: res.status, data };
  };
  const mc = await call('POST', '/api/formation/machine-check', { checks: [{ name: 'ok', command: process.execPath, args: [OK_SCRIPT] }] });
  ok('POST machine-check → 200 且 ok=true', mc.status === 200 && mc.data?.check?.ok === true, `${mc.status} ${JSON.stringify(mc.data).slice(0, 300)}`);
  const isoSrc = dir();
  writeFileSync(join(isoSrc, 'x.txt'), 'isolated', 'utf8');
  const iso = await call('POST', '/api/formation/machine-check', { checks: [{ name: 'iso', command: process.execPath, args: [OK_SCRIPT] }], isolate: true, sourceRoot: isoSrc, runId: 'run-http-1' });
  ok('P1-4 POST machine-check isolate=true 在独立快照目录执行并返回 acceptance', iso.status === 200 && iso.data?.check?.ok === true && iso.data?.acceptance?.runId === 'run-http-1' && iso.data?.acceptance?.fileCount === 1 && existsSync(join(iso.data.acceptance.workspaceRoot, 'x.txt')) && iso.data.acceptance.manifestPath.startsWith(join(sessionsRoot, '.formation', 'acceptance')), JSON.stringify(iso.data).slice(0, 300));
  const created = await call('POST', '/api/formation/workflows', { mode: 'D', objective: 'HTTP工作流', config: { executor: { memberId: 'exec' }, reviewer: { memberId: 'rev' }, prompt: '做一件事', maxReworks: 0 } });
  ok('POST workflows 创建 200', created.status === 200 && created.data?.workflow?.workflowId);
  const wid = created.data.workflow.workflowId;
  let current = null;
  for (let i = 0; i < 60; i += 1) {
    await sleep(50);
    const got = await call('GET', `/api/formation/workflows/get?id=${wid}`);
    current = got.data?.workflow;
    if (current && current.status !== 'running') break;
  }
  ok('Mock 审查输出无末行 VERDICT → 停在 awaiting_user（VERDICT_MISSING，不放行不猜）', current?.status === 'awaiting_user' && current?.awaitingReason === 'VERDICT_MISSING', JSON.stringify({ s: current?.status, r: current?.awaitingReason }));
  const list = await call('GET', '/api/formation/workflows?mode=D');
  ok('GET workflows 列表包含该工作流', list.data?.workflows?.some((w) => w.workflowId === wid));
  const decided = await call('POST', '/api/formation/workflows/decide', { id: wid, action: 'stop', by: 'user' });
  ok('POST workflows/decide stop → stopped', decided.status === 200 && decided.data?.workflow?.status === 'stopped');
  const wfA = await call('POST', '/api/formation/workflows', { mode: 'A', objective: 'HTTP-A', config: { steps: [{ memberId: 'exec', prompt: '干活' }] } });
  ok('POST workflows 模式 A 200', wfA.status === 200 && wfA.data?.workflow?.mode === 'A');
  const badMode = await call('POST', '/api/formation/workflows', { mode: 'Z', objective: 'x' });
  ok('非法模式 → 400', badMode.status === 400 && badMode.data?.code === 'BAD_MODE');
  await panel.close();
}

console.log('\n[6] WorkBuddy 审查 P0/P1 回归');
{
  const engineDir = dir();
  const engine = new TaskEngine({ path: join(engineDir, 'tasks.json'), pollIntervalMs: 10, dispatcher: async (task) => { await sleep(10); if (task.targetMemberId === 'rev') return '审查：基本通过'; return '产出'; } });
  const wm = new WorkflowManager({ path: join(engineDir, 'workflows.json'), engine, workspaceRoot: WORKSPACE });
  const wfV = wm.create({ mode: 'D', objective: '无标记审查', config: { executor: { memberId: 'exec' }, reviewer: { memberId: 'rev' }, prompt: '做', maxReworks: 2 } });
  const pausedV = await runToRest(wm, wfV.workflowId);
  ok('审查无末行 VERDICT 标记（如「基本通过」）→ awaiting_user / VERDICT_MISSING，不自动完成', pausedV.status === 'awaiting_user' && pausedV.awaitingReason === 'VERDICT_MISSING' && pausedV.reworkCount === 0, `${pausedV.status}/${pausedV.awaitingReason}`);

  const engine2 = new TaskEngine({ path: join(dir(), 'tasks.json'), pollIntervalMs: 10, dispatcher: async (task) => { await sleep(10); return task.targetMemberId === 'bad' ? (() => { throw new Error('成员离线'); })() : '产出'; } });
  const wm2 = new WorkflowManager({ path: join(dir(), 'workflows.json'), engine: engine2, workspaceRoot: WORKSPACE });
  const wfM = wm2.create({ mode: 'C', objective: '会议有失败节点', config: { meeting: { members: [{ memberId: 'ok1' }, { memberId: 'bad' }] } } });
  const pausedM = await runToRest(wm2, wfM.workflowId);
  ok('会议含失败节点仍可进入 awaiting_confirm 并保留失败摘要', pausedM.status === 'awaiting_confirm' && pausedM.meetingSummary.some((m) => m.status !== 'succeeded'));
  const noApprove = (() => { try { wm2.confirm(wfM.workflowId, { by: 'user', executionSteps: [{ memberId: 'ok1', prompt: '执行' }] }); return null; } catch (e) { return e; } })();
  ok('confirm 缺 approved → 400 MISSING_APPROVAL_DECISION（不再默认拒绝）', noApprove instanceof WorkflowError && noApprove.code === 'MISSING_APPROVAL_DECISION');
  const badStep = (() => { try { wm2.confirm(wfM.workflowId, { approved: true, by: 'user', executionSteps: [{ memberId: 'ok1', prompt: '执行一' }, { memberId: '', prompt: '执行二' }] }); return null; } catch (e) { return e; } })();
  const afterBad = wm2.get(wfM.workflowId);
  ok('确认执行含非法步骤 → 400 且工作流仍 awaiting_confirm、不新增节点', badStep instanceof WorkflowError && badStep.status === 400 && afterBad.status === 'awaiting_confirm' && afterBad.nodes.length === pausedM.nodes.length);
  const confirmed = wm2.confirm(wfM.workflowId, { approved: true, by: 'user', executionSteps: [{ memberId: 'ok1', prompt: '执行' }] });
  const doneM = await runToRest(wm2, wfM.workflowId);
  ok('确认后执行节点全成功 → completed（不再被失败的会议节点覆盖为 failed）', confirmed.status === 'running' && doneM.status === 'completed', `${doneM.status}/${doneM.failureReason}`);
  const noAction = (() => { try { wm.decide(wfV.workflowId, { by: 'user' }); return null; } catch (e) { return e; } })();
  ok('decide 缺 action → 400 BAD_ACTION（不再默认停止）', noAction instanceof WorkflowError && noAction.code === 'BAD_ACTION');
  ok('decide 非 awaiting_user 状态仍拒绝', (() => { try { wm2.decide(wfM.workflowId, { action: 'stop' }); return false; } catch (e) { return e.code === 'NOT_AWAITING_USER'; } })());

  const corruptDir = dir(); const corruptPath = join(corruptDir, 'workflows.json'); writeFileSync(corruptPath, '{坏json', 'utf8');
  const wmC = new WorkflowManager({ path: corruptPath, engine: engine2, workspaceRoot: WORKSPACE });
  const renamed = (await import('node:fs')).readdirSync(corruptDir).some((n) => n.startsWith('workflows.json.corrupt-'));
  ok('workflows.json 损坏 → 改名为 .corrupt-* 留证，不直接覆盖', renamed === true);
  engine.close(); engine2.close();
}

for (let i = 0; i < 20; i += 1) {
  try { rmSync(TMP, { recursive: true, force: true }); break; } catch (e) {
    if (i === 19) console.warn('临时目录清理失败（不影响测试结论）：' + e.message);
    else await sleep(150);
  }
}
console.log('\n' + '='.repeat(50));
if (fail) { console.log(`失败 ${fail} 项：\n  - ${failures.join('\n   - ')}`); process.exit(1); }
console.log(`全部通过：${pass} 项`);