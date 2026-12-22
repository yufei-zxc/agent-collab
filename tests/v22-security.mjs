#!/usr/bin/env node
/**
 * V2.2 第二阶段：权限边界与执行安全回归（只针对本轮新增行为）
 *  - machine-check: cwd realpath/联接点越界、lockedFiles 前后哈希校验、执行期间篡改检测
 *  - task-engine: version 乐观锁、自审禁止、审批绑定摘要、父取消级联子取消
 *  - workflow-manager: version 乐观锁、lockedFiles 透传给 checksRunner
 *  - GuiLock: 跨进程视角互斥、非持有者不能释放、释放后可再获取
 */
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, existsSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runMachineChecks } from '../src/formation/machine-check.mjs';
import { TaskEngine } from '../src/formation/task-engine.mjs';
import { WorkflowManager } from '../src/formation/workflow-manager.mjs';
import { GuiLock } from '../src/panel/workbench.mjs';

let pass = 0; let fail = 0; const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-v22-'));

try {
  // ================================================================ [1] machine-check
  console.log('\n[1] machine-check：realpath 边界 + lockedFiles 哈希锁定');
  {
    const ws = join(TMP, 'ws'); mkdirSync(ws);
    const outside = join(TMP, 'outside'); mkdirSync(outside);
    const okScript = join(ws, 'ok.mjs');
    writeFileSync(okScript, 'console.log("ok");\n');
    const lock = [{ path: 'ok.mjs', sha256: sha(okScript) }];
    const r1 = await runMachineChecks([{ name: 'ok', command: 'node', args: ['ok.mjs'] }], { workspaceRoot: ws, lockedFiles: lock });
    ok('锁定文件未被改动 → 可执行且通过', r1.ok === true && r1.results?.[0]?.ok === true, JSON.stringify(r1.error ?? r1.results?.[0]));

    writeFileSync(okScript, 'console.log("tampered");\n');
    const r2 = await runMachineChecks([{ name: 'ok', command: 'node', args: ['ok.mjs'] }], { workspaceRoot: ws, lockedFiles: lock });
    ok('锁定文件被改写 → CHECK_LOCKED_FILE_TAMPERED 且不执行', r2.ok === false && r2.error?.code === 'CHECK_LOCKED_FILE_TAMPERED' && (r2.results?.length ?? 0) === 0, JSON.stringify(r2.error));

    const r3 = await runMachineChecks([{ name: 'ok', command: 'node', args: ['ok.mjs'] }], { workspaceRoot: ws, lockedFiles: [{ path: 'missing.mjs', sha256: 'a'.repeat(64) }] });
    ok('锁定文件不存在 → CHECK_LOCKED_FILE_MISSING', r3.ok === false && r3.error?.code === 'CHECK_LOCKED_FILE_MISSING', JSON.stringify(r3.error));

    // 执行期间改写锁定文件 → 收尾复验发现
    const target = join(ws, 'guarded.txt'); writeFileSync(target, 'v1');
    const mut = join(ws, 'mut.mjs'); writeFileSync(mut, 'import {appendFileSync} from "node:fs"; appendFileSync("guarded.txt","x");\n');
    const r4 = await runMachineChecks([{ name: 'mut', command: 'node', args: ['mut.mjs'] }], { workspaceRoot: ws, lockedFiles: [{ path: 'guarded.txt', sha256: sha(target) }] });
    ok('验收执行期间锁定文件被改 → CHECK_LOCKED_FILE_CHANGED', r4.ok === false && r4.error?.code === 'CHECK_LOCKED_FILE_CHANGED', JSON.stringify(r4.error));

    // 联接点/符号链接逃出工作区
    let hasLink = false;
    const link = join(ws, 'link-out');
    try { symlinkSync(outside, link, 'junction'); hasLink = true; } catch { try { symlinkSync(outside, link); hasLink = true; } catch { /* 无权限跳过 */ } }
    if (hasLink) {
      writeFileSync(join(outside, 'secret.txt'), 'outside');
      const r5 = await runMachineChecks([{ name: 'esc', command: 'node', args: ['ok.mjs'], cwd: 'link-out' }], { workspaceRoot: ws });
      ok('cwd 经联接点逃出工作区 → CHECK_CWD_OUTSIDE_WORKSPACE', r5.results?.[0]?.reason === 'CHECK_CWD_OUTSIDE_WORKSPACE', JSON.stringify(r5.results?.[0]));
      const r6 = await runMachineChecks([{ name: 'ok', command: 'node', args: ['ok.mjs'] }], { workspaceRoot: ws, cwd: link });
      ok('默认 cwd 经联接点逃出工作区 → 整体拒绝', r6.ok === false && r6.error?.code === 'CHECK_CWD_OUTSIDE_WORKSPACE', JSON.stringify(r6.error));
      const r7 = await runMachineChecks([{ name: 'ok', command: 'node', args: ['ok.mjs'] }], { workspaceRoot: ws, lockedFiles: [{ path: 'link-out/secret.txt', sha256: sha(join(outside, 'secret.txt')) }] });
      ok('锁定文件经联接点逃出工作区 → CHECK_LOCKED_FILE_OUTSIDE_WORKSPACE', r7.ok === false && r7.error?.code === 'CHECK_LOCKED_FILE_OUTSIDE_WORKSPACE', JSON.stringify(r7.error));
    } else {
      console.log('  - 跳过联接点测试（当前系统无创建权限）');
    }
  }

  // ================================================================ [2] TaskEngine
  console.log('\n[2] TaskEngine：版本乐观锁 / 审批绑定 / 自审禁止 / 父取消级联');
  {
    const dir = join(TMP, 'engine'); mkdirSync(dir);
    const engine = new TaskEngine({
      path: join(dir, 'tasks.json'), pollIntervalMs: 10, concurrency: 1, maxHelpCount: 5,
      dispatcher: async (task, { signal }) => {
        if (task.prompt === 'parent' && task.attempts === 1) throw new Error('第一次失败');
        if (task.prompt === 'child' || task.prompt === 'parent') {
          return new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(Object.assign(new Error('paused aborted'), { code: 'TASK_CANCELLED' })));
          });
        }
        await sleep(5); return `完成 ${task.title}`;
      },
    });
    const a = engine.ask({ idempotencyKey: 'v-ok', targetMemberId: 'm1', prompt: 'ok', title: 'v-ok' });
    ok('新任务初始 version 从 1 起且首条 history.version=1', a.task.version >= 1 && a.task.history[0].version === 1, JSON.stringify({ v: a.task.version, h0: a.task.history[0] }));
    const done = await engine.waitFor(a.task.taskId, { timeoutMs: 3000 });
    ok('状态迁移递增 version 且 history 带 version', done.status === 'succeeded' && done.version >= 3 && done.history.every((h, i) => i === 0 || typeof h.version === 'number'), JSON.stringify({ status: done.status, version: done.version, n: done.history.length }));

    const ap = engine.ask({ idempotencyKey: 'v-ap', targetMemberId: 'm1', prompt: 'approval', requiresApproval: true, requesterId: 'agent-a' });
    let verErr = null;
    try { engine.approve(ap.task.taskId, { decision: 'approve', by: 'local-operator', expectedVersion: 999 }); } catch (e) { verErr = e; }
    ok('approve 过期 expectedVersion → 409 VERSION_CONFLICT', verErr?.status === 409 && verErr?.code === 'VERSION_CONFLICT');
    let selfErr = null;
    try { engine.approve(ap.task.taskId, { decision: 'approve', by: 'agent-a' }); } catch (e) { selfErr = e; }
    ok('发起者自审被拒 → SELF_APPROVAL_FORBIDDEN', selfErr?.status === 409 && selfErr?.code === 'SELF_APPROVAL_FORBIDDEN');
    const apOk = engine.approve(ap.task.taskId, { decision: 'approve', by: 'local-operator', expectedVersion: 1, note: '同意' });
    ok('正确版本审批通过且写入 bindingDigest', apOk.approved === true && /^[0-9a-f]{64}$/.test(apOk.task.approval.bindingDigest || ''), JSON.stringify(apOk.task.approval));
    await engine.waitFor(ap.task.taskId, { timeoutMs: 3000 });

    const p = engine.ask({ idempotencyKey: 'p', targetMemberId: 'm1', prompt: 'parent', title: 'parent', maxAttempts: 3 });
    const pFail = await engine.waitFor(p.task.taskId, { timeoutMs: 3000 });
    ok('父任务第一次执行失败', pFail.status === 'failed');
    const c = engine.ask({ idempotencyKey: 'c', targetMemberId: 'm2', prompt: 'child', title: 'child', parentTaskId: p.task.taskId });
    for (let i = 0; i < 100 && engine.get(c.task.taskId).status !== 'running'; i++) await sleep(10);
    ok('子任务进入 running', engine.get(c.task.taskId).status === 'running', engine.get(c.task.taskId).status);
    engine.retry(p.task.taskId, { by: 'local-operator', allowSideEffects: true });
    const pNow = engine.get(p.task.taskId);
    const cancelRes = engine.cancel(p.task.taskId, { by: 'local-operator', expectedVersion: pNow.version });
    ok('取消父任务级联返回子任务 ID', cancelRes.changed === true && (cancelRes.cascaded || []).includes(c.task.taskId), JSON.stringify(cancelRes.cascaded));
    const cEnd = await engine.waitFor(c.task.taskId, { timeoutMs: 3000 });
    ok('子任务最终 cancelled', cEnd.status === 'cancelled', cEnd.status);
    const audit = readFileSync(join(dir, 'formation-tasks.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const tr = audit.filter((e) => e.action === 'transition');
    ok('审计 transition 带 version/requesterId/targetMemberId/approvalStatus', tr.length > 0 && tr.every((e) => typeof e.version === 'number' && 'requesterId' in e && 'targetMemberId' in e && 'approvalStatus' in e && 'rootTaskId' in e));
    engine.close();
  }

  // ================================================================ [3] WorkflowManager
  console.log('\n[3] WorkflowManager：版本乐观锁 + lockedFiles 透传');
  {
    const dir = join(TMP, 'wf'); mkdirSync(dir);
    const engine = new TaskEngine({
      path: join(dir, 'tasks.json'), pollIntervalMs: 10,
      dispatcher: async (task) => { await sleep(5); return task.title?.includes('审查') || task.prompt?.includes('审查') ? 'VERDICT: PASS' : '观点：同意'; },
    });
    const wm = new WorkflowManager({ path: join(dir, 'workflows.json'), engine, workspaceRoot: dir });
    const runToRest = async (id) => {
      for (let i = 0; i < 300; i++) {
        try { await wm.tick(); } catch { /* ignore */ }
        const w = wm.get(id);
        if (!w || w.status !== 'running') return w;
        await sleep(15);
      }
      return wm.get(id);
    };
    const wf = wm.create({ mode: 'C', objective: '版本锁测试', config: { meeting: { members: [{ memberId: 'm1' }] } } });
    ok('新工作流 version=1', wm.get(wf.workflowId).version === 1);
    const paused = await runToRest(wf.workflowId);
    ok('会议后进入 awaiting_confirm', paused.status === 'awaiting_confirm', paused.status);
    let wErr = null;
    try { wm.confirm(wf.workflowId, { approved: false, expectedVersion: 77 }); } catch (e) { wErr = e; }
    ok('confirm 过期版本 → 409 VERSION_CONFLICT', wErr?.status === 409 && wErr?.code === 'VERSION_CONFLICT');
    const stopped = wm.confirm(wf.workflowId, { approved: false, by: 'local-operator', expectedVersion: 1, note: '拒绝' });
    ok('正确版本确认拒绝 → stopped 且 version 递增', stopped.status === 'stopped' && stopped.version === 2, `${stopped.status}/${stopped.version}`);

    let captured = null;
    const wm2 = new WorkflowManager({
      path: join(dir, 'workflows2.json'), engine, workspaceRoot: dir,
      checksRunner: async (checks, opts) => { captured = opts; return { ok: true, results: [] }; },
    });
    const wfD = wm2.create({
      mode: 'D', objective: 'lockedFiles 透传',
      config: { executor: { memberId: 'exec' }, reviewer: { memberId: 'rev' }, prompt: '做', maxReworks: 1, checks: [{ name: 'c', command: 'node', args: ['x.mjs'] }], lockedFiles: [{ path: 'x.mjs', sha256: 'a'.repeat(64) }] },
    });
    for (let i = 0; i < 300; i++) {
      try { await wm2.tick(); } catch { /* ignore */ }
      const w = wm2.get(wfD.workflowId);
      if (!w || w.status !== 'running') break;
      await sleep(15);
    }
    ok('config.lockedFiles 透传给 checksRunner', Array.isArray(captured?.lockedFiles) && captured.lockedFiles.length === 1 && captured.lockedFiles[0].path === 'x.mjs', JSON.stringify(captured?.lockedFiles));
    engine.close();
  }

  // ================================================================ [4] GuiLock
  console.log('\n[4] GuiLock：跨进程互斥 / 释放权限 / 释放后可再获取');
  {
    const dir = join(TMP, 'lock'); mkdirSync(dir);
    const lp = join(dir, '.gui-lock.json');
    const la = new GuiLock(lp, { pid: process.pid });
    la.init();
    ok('进程 A 获取锁成功', la.acquire({ driverId: 'workbuddy-ui', sessionId: 's-a' }).ok === true);
    const lb = new GuiLock(lp, { pid: process.ppid });
    lb.init();
    ok('进程 B 读到锁被占用', lb.snapshot().busy === true && lb.snapshot().driverId === 'workbuddy-ui');
    const rb = lb.acquire({ driverId: 'qwenwork-ui', sessionId: 's-b' });
    ok('进程 B 再获取被拒并指向占用者', rb.ok === false && rb.blockedBy === 'workbuddy-ui', JSON.stringify(rb));
    lb.release('s-a');
    ok('非持有进程/非持有会话不能释放锁', JSON.parse(readFileSync(lp, 'utf8'))?.pid === process.pid);
    la.release('s-a');
    ok('持有者释放后盘上为 null', JSON.parse(readFileSync(lp, 'utf8')) === null);
    const rb2 = lb.acquire({ driverId: 'qwenwork-ui', sessionId: 's-b' });
    ok('释放后另一进程可重新获取（不会卡在旧快照）', rb2.ok === true, JSON.stringify(rb2));
    lb.release('s-b');
    ok('互斥目录已清理、最终锁释放', !existsSync(`${lp}.mutex`) && JSON.parse(readFileSync(lp, 'utf8')) === null);
  }

  console.log('\n' + '='.repeat(50));
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exitCode = 1; }
} finally {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
}