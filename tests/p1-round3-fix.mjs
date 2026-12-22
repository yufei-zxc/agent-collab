#!/usr/bin/env node
/**
 * P1 第三轮 F-1 / F-2 专项测试。
 * 隔离：全部在系统临时目录运行，不触碰项目 config / sessions。
 * 跑法：node tests/p1-round3-fix.mjs
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  JsonStoreError, backupJsonFile, getJsonCorruption, readJsonFile, writeJsonAtomic,
} from '../src/store/json-store.mjs';
import { TaskEngine, EngineError } from '../src/formation/task-engine.mjs';
import { AgentProfileStore } from '../src/formation/agent-registry.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(`${name}${detail ? ` :: ${detail}` : ''}`); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const snap = (file) => {
  const buf = readFileSync(file);
  return { bytes: buf, sha256: sha256(buf), len: buf.length };
};
const sameSnap = (a, b) => a.sha256 === b.sha256 && a.len === b.len && Buffer.compare(a.bytes, b.bytes) === 0;
const tempLeftovers = (file) => {
  const base = `${file.split(/[\\/]/).pop()}.tmp-`;
  return existsSync(dirname(file)) ? readdirSync(dirname(file)).filter((n) => n.startsWith(base)) : [];
};
const taskSchema = (d) => (
  d && typeof d === 'object' && !Array.isArray(d)
  && (d.tasks == null || Array.isArray(d.tasks))
  && (d.queue == null || Array.isArray(d.queue))
) || 'tasks.json 必须是对象且 tasks/queue 为数组';
const profileSchema = (d) => (
  d && typeof d === 'object' && !Array.isArray(d)
  && d.profiles && typeof d.profiles === 'object' && !Array.isArray(d.profiles)
) || 'agents.json 必须是对象且 profiles 为对象';
const v1Schema = (d) => (d && typeof d === 'object' && !Array.isArray(d) && d.version === 1) || '需要 { version: 1 }';
const jsonEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-p1-r3-'));
const IS_WIN = process.platform === 'win32';
const USER = IS_WIN ? spawnSync('whoami', { encoding: 'utf8' }).stdout.trim() : '';
const icacls = (...args) => spawnSync('icacls', args, { encoding: 'utf8' });

function denyWrite(dir) {
  if (IS_WIN) {
    const r = icacls(dir, '/deny', `${USER}:(W,D)`);
    return { ok: r.status === 0, status: r.status, out: `${r.stdout} ${r.stderr}` };
  }
  try {
    chmodSync(dir, 0o555);
    return { ok: true, status: 0, out: '' };
  } catch (e) {
    return { ok: false, status: 1, out: String(e?.message ?? e) };
  }
}
function allowWrite(dir) {
  if (IS_WIN) {
    const r = icacls(dir, '/remove:d', USER);
    return { ok: r.status === 0, status: r.status, out: `${r.stdout} ${r.stderr}` };
  }
  try {
    chmodSync(dir, 0o755);
    return { ok: true, status: 0, out: '' };
  } catch (e) {
    return { ok: false, status: 1, out: String(e?.message ?? e) };
  }
}
function errorCode(fn) {
  try { fn(); return null; } catch (e) { return e?.code ?? 'UNKNOWN'; }
}

try {
  console.log('\n[F1-A] 正常 JSON 读写兼容性（不把业务 schema 强加给公共 JSON）');
  {
    const dir = join(TMP, 'f1-normal'); mkdirSync(dir, { recursive: true });
    const p = join(dir, 'plain.json');
    writeJsonAtomic(p, { version: 1, list: [1, 2], name: '旧' });
    writeJsonAtomic(p, { version: 1, name: '新' });
    ok('无 schema 创建/覆盖普通 JSON 仍正常', readJsonFile(p)?.name === '新' && getJsonCorruption(p) === null);
    writeJsonAtomic(p, { version: 2, other: 'shape-change' });
    ok('无 schema 时允许合法 JSON 结构自由变化（未套用业务 schema）', readJsonFile(p)?.version === 2);
    writeJsonAtomic(p, { version: 1, current: true });
    let bad = null;
    try { writeJsonAtomic(p, { version: 2 }, { schema: v1Schema }); } catch (e) { bad = e; }
    ok('新数据不符合 schema 时拒绝写入且原文件不变、不登记损坏', bad instanceof JsonStoreError && bad.code === 'JSON_SCHEMA_FAILED' && JSON.parse(readFileSync(p, 'utf8')).current === true && getJsonCorruption(p) === null, JSON.stringify({ code: bad?.code }));
    writeJsonAtomic(p, { version: 1, fixed: true }, { schema: v1Schema });
    ok('随后正常 schema 写入仍成功', readJsonFile(p, { schema: v1Schema })?.fixed === true);
  }

  console.log('\n[F1-B] 语法损坏：未预读/已登记、无 schema 读取、无 schema 写入、备份异常');
  {
    const dir = join(TMP, 'f1-syntax'); mkdirSync(dir, { recursive: true });
    const p = join(dir, 'bad.json');
    writeFileSync(p, '{bad syntax 原始字节', 'utf8');
    const before = snap(p);
    let readErr = null;
    try { readJsonFile(p) } catch (e) { readErr = e; }
    ok('语法损坏无 schema 读取抛 JSON_PARSE_FAILED 并标 corrupt', readErr instanceof JsonStoreError && readErr.code === 'JSON_PARSE_FAILED' && readErr.corrupt === true);
    ok('登记后原文件 SHA256/字节不变且备份一致', sameSnap(before, snap(p)) && Boolean(getJsonCorruption(p)?.backupPath) && sameSnap(before, snap(getJsonCorruption(p).backupPath)));
    ok('登记后侧车损坏标记已落盘', existsSync(`${p}.corrupt-state.json`));
    let readAgain = null;
    try { readJsonFile(p) } catch (e) { readAgain = e; }
    ok('再次无 schema 读取不会清除锁（仍被拒绝）', readAgain instanceof JsonStoreError && ['JSON_PARSE_FAILED', 'JSON_CORRUPT_LOCKED'].includes(readAgain.code) && getJsonCorruption(p)?.code === 'JSON_PARSE_FAILED', JSON.stringify({ code: readAgain?.code }));
    let wNoSchema = null;
    try { writeJsonAtomic(p, { version: 1, ok: true }); } catch (e) { wNoSchema = e; }
    ok('语法损坏已登记后无 schema 写入仍 JSON_CORRUPT_LOCKED', wNoSchema instanceof JsonStoreError && wNoSchema.code === 'JSON_CORRUPT_LOCKED' && sameSnap(before, snap(p)));
    let wSchema = null;
    try { writeJsonAtomic(p, { version: 1, ok: true }, { schema: v1Schema }); } catch (e) { wSchema = e; }
    ok('语法损坏已登记后显式 schema 写入仍被拒绝', wSchema instanceof JsonStoreError && wSchema.code === 'JSON_CORRUPT_LOCKED' && sameSnap(before, snap(p)));

    const fresh = join(dir, 'never-read.json');
    writeFileSync(fresh, '{never read syntax', 'utf8');
    const fb = snap(fresh);
    let fw = null;
    try { writeJsonAtomic(fresh, { version: 1 }, { schema: v1Schema }); } catch (e) { fw = e; }
    ok('未提前读取的语法损坏文件直接显式 schema 写入被拒绝', fw instanceof JsonStoreError && fw.code === 'JSON_CORRUPT_LOCKED' && sameSnap(fb, snap(fresh)) && Boolean(getJsonCorruption(fresh)?.backupPath));
    ok('未提前读取拒绝后无临时文件残留', tempLeftovers(fresh).length === 0, tempLeftovers(fresh).join(','));

    // 备份目录不可写场景（ACL 仅作用于隔离临时目录）：备份侧车都失败也不能覆盖原文件
    const denyDir = join(dir, 'deny-write'); mkdirSync(denyDir, { recursive: true });
    const bp = join(denyDir, 'bad-backup.json');
    writeFileSync(bp, '{bad backup acl', 'utf8');
    const bb = snap(bp);
    const denied = denyWrite(denyDir);
    ok('测试前置：ACL 拒绝写入设置成功', denied.ok, `${denied.status} ${denied.out}`);
    if (denied.ok) {
      try {
        let be = null;
        try { readJsonFile(bp, { schema: v1Schema }); } catch (e) { be = e; }
        ok('备份失败仍识别语法损坏且原文件字节不变', be instanceof JsonStoreError && be.code === 'JSON_PARSE_FAILED' && be.corrupt === true && sameSnap(bb, snap(bp)), JSON.stringify({ code: be?.code, corrupt: be?.corrupt }));
        ok('备份失败错误可区分（backupError 存在、backupPath 为空）', Boolean(be?.backupError) && be?.backupPath == null && be?.corrupt === true);
        const rec = getJsonCorruption(bp);
        ok('备份失败时内存损坏锁仍建立', Boolean(rec) && rec.code === 'JSON_PARSE_FAILED' && Boolean(rec.backupError));
        let bw = null;
        try { writeJsonAtomic(bp, { version: 1 }); } catch (e) { bw = e; }
        ok('备份失败时无 schema 写入仍被拒绝且原文件不变', bw instanceof JsonStoreError && bw.code === 'JSON_CORRUPT_LOCKED' && sameSnap(bb, snap(bp)));
      } finally {
        allowWrite(denyDir);
      }
      let afterAllow = null;
      try { writeJsonAtomic(bp, { version: 1 }); } catch (e) { afterAllow = e; }
      ok('权限恢复后已登记损坏锁仍保持，写入继续拒绝', afterAllow instanceof JsonStoreError && afterAllow.code === 'JSON_CORRUPT_LOCKED' && sameSnap(bb, snap(bp)));
    }
  }

  console.log('\n[F1-C] 结构损坏：未读取即显式 schema、已登记后无 schema 读写、显式 schema、跨进程传递');
  {
    const dir = join(TMP, 'f1-struct'); mkdirSync(dir, { recursive: true });
    const fresh = join(dir, 'struct-never-read.json');
    writeFileSync(fresh, JSON.stringify({ version: 1, tasks: 'not-array', queue: [] }), 'utf8');
    const freshBefore = snap(fresh);
    let fw = null;
    try { writeJsonAtomic(fresh, { version: 1, tasks: [], queue: [] }, { schema: taskSchema }); } catch (e) { fw = e; }
    ok('未提前读取的结构损坏文件，显式 schema 写入预检拒绝并登记', fw instanceof JsonStoreError && fw.code === 'JSON_CORRUPT_LOCKED' && sameSnap(freshBefore, snap(fresh)) && getJsonCorruption(fresh)?.code === 'JSON_SCHEMA_FAILED', JSON.stringify({ code: fw?.code }));
    ok('显式 schema 预检拒绝后保留损坏备份', Boolean(getJsonCorruption(fresh)?.backupPath) && sameSnap(freshBefore, snap(getJsonCorruption(fresh).backupPath)));

    const p = join(dir, 'struct-registered.json');
    writeFileSync(p, JSON.stringify({ version: 1, tasks: { wrong: 'type' }, queue: [] }), 'utf8');
    const before = snap(p);
    let readSchemaErr = null;
    try { readJsonFile(p, { schema: taskSchema }); } catch (e) { readSchemaErr = e; }
    ok('按 schema 读取识别结构损坏并登记', readSchemaErr instanceof JsonStoreError && readSchemaErr.code === 'JSON_SCHEMA_FAILED' && readSchemaErr.corrupt === true && getJsonCorruption(p)?.code === 'JSON_SCHEMA_FAILED');
    ok('登记后原文件 SHA256/字节不变且侧车存在', sameSnap(before, snap(p)) && existsSync(`${p}.corrupt-state.json`));

    let readNoSchema = null;
    try { readJsonFile(p) } catch (e) { readNoSchema = e; }
    ok('已登记结构损坏后无 schema 读取不能清除锁（拒绝并保持登记）', readNoSchema instanceof JsonStoreError && readNoSchema.code === 'JSON_CORRUPT_LOCKED' && getJsonCorruption(p)?.code === 'JSON_SCHEMA_FAILED' && sameSnap(before, snap(p)), JSON.stringify({ code: readNoSchema?.code }));
    let writeNoSchema = null;
    try { writeJsonAtomic(p, { version: 1, tasks: [], queue: [] }); } catch (e) { writeNoSchema = e; }
    ok('已登记结构损坏后无 schema 写入被拒绝且原文件不变', writeNoSchema instanceof JsonStoreError && writeNoSchema.code === 'JSON_CORRUPT_LOCKED' && sameSnap(before, snap(p)), JSON.stringify({ code: writeNoSchema?.code }));
    let writeSchemaBad = null;
    try { writeJsonAtomic(p, { version: 1, tasks: [], queue: [] }, { schema: taskSchema }); } catch (e) { writeSchemaBad = e; }
    ok('结构仍损坏时显式 schema 写入继续拒绝', writeSchemaBad instanceof JsonStoreError && writeSchemaBad.code === 'JSON_CORRUPT_LOCKED' && sameSnap(before, snap(p)));

    // 外部替换为合法 JSON 后：无 schema 读取仍不得清锁；显式 schema 才能恢复
    writeFileSync(p, JSON.stringify({ version: 1, tasks: [], queue: [] }), 'utf8');
    const repaired = snap(p);
    let stillLocked = null;
    try { readJsonFile(p) } catch (e) { stillLocked = e; }
    ok('外部替换合法 JSON 后，无 schema 读取仍不解除已登记损坏状态', stillLocked instanceof JsonStoreError && stillLocked.code === 'JSON_CORRUPT_LOCKED' && Boolean(getJsonCorruption(p)) && sameSnap(repaired, snap(p)), JSON.stringify({ code: stillLocked?.code }));
    let writeNoSchemaAfterRepair = null;
    try { writeJsonAtomic(p, { version: 1, tasks: [], queue: [] }); } catch (e) { writeNoSchemaAfterRepair = e; }
    ok('外部替换合法后无 schema 写入仍不能绕过锁', writeNoSchemaAfterRepair instanceof JsonStoreError && writeNoSchemaAfterRepair.code === 'JSON_CORRUPT_LOCKED' && Boolean(getJsonCorruption(p)));
    const recovered = readJsonFile(p, { schema: taskSchema });
    ok('显式 schema 校验通过后锁解除且侧车清理', recovered?.tasks?.length === 0 && getJsonCorruption(p) === null && !existsSync(`${p}.corrupt-state.json`));
    writeJsonAtomic(p, { version: 1, tasks: [], queue: ['ok'] });
    ok('锁解除后无 schema 正常写入恢复', readJsonFile(p)?.queue?.[0] === 'ok');

    // 语法损坏文件外部修复后，显式 schema 写入可直接完成恢复
    const sp = join(dir, 'syntax-repaired.json');
    writeFileSync(sp, '{bad', 'utf8');
    try { readJsonFile(sp, { schema: taskSchema }); } catch { /* 已登记 */ }
    writeFileSync(sp, JSON.stringify({ version: 1, tasks: [], queue: [] }), 'utf8');
    writeJsonAtomic(sp, { version: 1, tasks: [{ taskId: 'x' }], queue: [] }, { schema: taskSchema });
    ok('外部修复后显式 schema 写入可解除锁并写入', JSON.parse(readFileSync(sp, 'utf8')).tasks?.[0]?.taskId === 'x' && getJsonCorruption(sp) === null);

    // 跨进程：A 按 schema 识别结构损坏 -> B 无 schema 写入必须失败且文件不变
    const cp = join(dir, 'cross-process-struct.json');
    writeFileSync(cp, JSON.stringify({ version: 1, tasks: 'bad-type', queue: [] }), 'utf8');
    const cb = snap(cp);
    const storeUrl = new URL('../src/store/json-store.mjs', import.meta.url).href;
    const child = (code, env) => spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, P: cp, ...env }, encoding: 'utf8',
    });
    const detector = child(`
      import { readJsonFile } from ${JSON.stringify(storeUrl)};
      const schema = (d) => (d && typeof d === 'object' && Array.isArray(d.tasks) && Array.isArray(d.queue)) || 'bad';
      try { readJsonFile(process.env.P, { schema }); console.log(JSON.stringify({ ok: true })); }
      catch (e) { console.log(JSON.stringify({ ok: false, code: e.code, corrupt: e.corrupt === true })); }
    `);
    ok('进程 A 按 schema 识别结构损坏成功', detector.status === 0 && detector.stdout.includes('JSON_SCHEMA_FAILED') && detector.stdout.includes('true'), detector.stdout.trim());
    const writer = child(`
      import { writeJsonAtomic } from ${JSON.stringify(storeUrl)};
      try { writeJsonAtomic(process.env.P, { version: 1, tasks: [], queue: [] }); console.log(JSON.stringify({ ok: true })); }
      catch (e) { console.log(JSON.stringify({ ok: false, code: e.code })); }
    `);
    const writerOut = (() => { try { return JSON.parse(writer.stdout.trim().split('\n').pop()); } catch { return null; } })();
    ok('独立进程 B 无 schema 写入被侧车损坏锁拒绝且原文件 SHA256 不变', writer.status === 0 && writerOut?.ok === false && writerOut?.code === 'JSON_CORRUPT_LOCKED' && sameSnap(cb, snap(cp)), JSON.stringify({ status: writer.status, out: writerOut, stderr: writer.stderr?.slice(0, 200) }));
    const readerB = child(`
      import { readJsonFile, getJsonCorruption } from ${JSON.stringify(storeUrl)};
      let code = null; try { readJsonFile(process.env.P); } catch (e) { code = e.code; }
      console.log(JSON.stringify({ code, lock: getJsonCorruption(process.env.P)?.code ?? null }));
    `);
    const readerOut = (() => { try { return JSON.parse(readerB.stdout.trim().split('\n').pop()); } catch { return null; } })();
    ok('独立进程 B 无 schema 读取也看到锁且不清除', readerB.status === 0 && readerOut?.code === 'JSON_CORRUPT_LOCKED' && readerOut?.lock === 'JSON_SCHEMA_FAILED', JSON.stringify(readerOut));
    writeFileSync(cp, JSON.stringify({ version: 1, tasks: [], queue: [] }), 'utf8');
    const repairer = child(`
      import { readJsonFile } from ${JSON.stringify(storeUrl)};
      const schema = (d) => (d && typeof d === 'object' && Array.isArray(d.tasks) && Array.isArray(d.queue)) || 'bad';
      const data = readJsonFile(process.env.P, { schema });
      console.log(JSON.stringify({ ok: true, queue: data.queue.length }));
    `);
    ok('独立进程显式 schema 确认外部修复后可解除跨进程锁', repairer.status === 0 && repairer.stdout.includes('"ok":true'), repairer.stdout.trim());
    let postRecover = null;
    try { writeJsonAtomic(cp, { version: 1, tasks: [], queue: ['after'] }); postRecover = readJsonFile(cp); } catch (e) { postRecover = e; }
    ok('跨进程锁解除后本进程无 schema 写入恢复正常', postRecover?.queue?.[0] === 'after', postRecover instanceof Error ? postRecover.code : '');
  }

  console.log('\n[F1-D] 跨进程语法损坏与损坏侧车自身不可解析的保守保护');
  {
    const dir = join(TMP, 'f1-cross-syntax'); mkdirSync(dir, { recursive: true });
    const storeUrl = new URL('../src/store/json-store.mjs', import.meta.url).href;
    const p = join(dir, 'syntax.json');
    writeFileSync(p, '{cross syntax', 'utf8');
    const before = snap(p);
    const det = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { readJsonFile } from ${JSON.stringify(storeUrl)};
      try { readJsonFile(process.env.P); } catch (e) { console.log(JSON.stringify({ code: e.code, corrupt: e.corrupt === true })); }
    `], { env: { ...process.env, P: p }, encoding: 'utf8' });
    const wr = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { writeJsonAtomic } from ${JSON.stringify(storeUrl)};
      try { writeJsonAtomic(process.env.P, { ok: true }); console.log('OK'); } catch (e) { console.log(e.code); }
    `], { env: { ...process.env, P: p }, encoding: 'utf8' });
    ok('独立进程检测语法损坏后，另一进程无 schema 写入仍被拒绝', det.status === 0 && det.stdout.includes('JSON_PARSE_FAILED') && wr.status === 0 && wr.stdout.trim() === 'JSON_CORRUPT_LOCKED' && sameSnap(before, snap(p)), `${det.stdout.trim()} | ${wr.stdout.trim()}`);

    const sp = join(dir, 'sidecar-garbage.json');
    writeFileSync(sp, JSON.stringify({ version: 1, ok: true }), 'utf8');
    writeFileSync(`${sp}.corrupt-state.json`, '{broken sidecar', 'utf8');
    let re = null;
    try { readJsonFile(sp) } catch (e) { re = e; }
    ok('损坏侧车自身不可解析时按保守损坏锁拒绝无 schema 读取', re instanceof JsonStoreError && re.code === 'JSON_CORRUPT_LOCKED' && Boolean(getJsonCorruption(sp)), JSON.stringify({ code: re?.code }));
    const recovered = readJsonFile(sp, { schema: v1Schema });
    ok('显式 schema 校验通过可清除损坏侧车并恢复读取', recovered?.ok === true && !existsSync(`${sp}.corrupt-state.json`));
  }

  console.log('\n[F1-E] AgentProfileStore 正常读写与损坏恢复（公共层改动兼容）');
  {
    const dir = join(TMP, 'f1-profile'); mkdirSync(dir, { recursive: true });
    const p = join(dir, 'agents.json');
    const s = new AgentProfileStore(p);
    s.set('mock-writer', { displayName: '正常档案', strengths: '写作' });
    ok('AgentProfileStore 正常写入可重读', new AgentProfileStore(p).get('mock-writer')?.displayName === '正常档案');
    const corrupted = join(dir, 'agents-bad.json');
    writeFileSync(corrupted, JSON.stringify({ version: 1, profiles: [] }), 'utf8');
    const cb = snap(corrupted);
    const bad = new AgentProfileStore(corrupted);
    let setErr = null;
    try { bad.set('x', { displayName: '不应写' }); } catch (e) { setErr = e; }
    ok('AgentProfileStore 识别结构损坏并拒绝覆盖', bad.loadErrorCorrupt === true && setErr?.code === 'PROFILE_STORE_CORRUPT' && sameSnap(cb, snap(corrupted)));
    writeFileSync(corrupted, JSON.stringify({ version: 1, profiles: { x: { displayName: '恢复' } } }), 'utf8');
    const restored = new AgentProfileStore(corrupted);
    ok('AgentProfileStore 外部修复后可重新加载并清除锁', restored.get('x')?.displayName === '恢复' && getJsonCorruption(corrupted) === null);
    restored.set('x', { strengths: '恢复后可写' });
    ok('AgentProfileStore 恢复后可保存', new AgentProfileStore(corrupted).get('x')?.strengths === '恢复后可写');
  }

  console.log('\n[F2-A] TaskEngine 写盘失败：cancel(queued) 队列/任务/磁盘一致');
  {
    const dir = join(TMP, 'f2-cancel-queued'); mkdirSync(dir, { recursive: true });
    const p = join(dir, 'tasks.json');
    const e = new TaskEngine({ path: p, dispatcher: null });
    const t = e.ask({ idempotencyKey: 'cq1', targetMemberId: 'worker', prompt: 'queued' }).task;
    const beforeTask = e.get(t.taskId);
    const beforeQueue = [...e.queue];
    const beforeFile = snap(p);
    const deny = denyWrite(dir);
    ok('测试前置：ACL 拒绝写入设置成功', deny.ok, deny.out);
    let err = null;
    try { e.cancel(t.taskId, { by: 'user' }); } catch (x) { err = x; }
    allowWrite(dir);
    ok('cancel(queued) 写盘失败抛 PERSIST_FAILED', err instanceof EngineError && err.code === 'PERSIST_FAILED', JSON.stringify({ code: err?.code }));
    ok('cancel(queued) 失败后任务快照完整回滚（状态/版本/历史）', jsonEqual(e.get(t.taskId), beforeTask));
    ok('cancel(queued) 失败后 queue 保持原样且任务未丢失', jsonEqual(e.queue, beforeQueue) && e.queue.includes(t.taskId) && e.get(t.taskId).status === 'queued');
    ok('cancel(queued) 失败后磁盘原文件字节/SHA256 不变', sameSnap(beforeFile, snap(p)));
    const okCancel = e.cancel(t.taskId, { by: 'user' });
    ok('权限恢复后 cancel(queued) 正常成功并落盘一致', okCancel.task.status === 'cancelled' && e.queue.length === 0 && readJsonFile(p).tasks[0].status === 'cancelled');
    e.close();
  }

  console.log('\n[F2-B] TaskEngine 写盘失败：cancel(waiting_approval) 审批/定时器/磁盘一致');
  {
    const dir = join(TMP, 'f2-cancel-waiting'); mkdirSync(dir, { recursive: true });
    const p = join(dir, 'tasks.json');
    const e = new TaskEngine({ path: p, dispatcher: null, approvalTimeoutMs: 120 });
    const t = e.ask({ idempotencyKey: 'cw1', targetMemberId: 'worker', prompt: 'waiting', requiresApproval: true }).task;
    const beforeTask = e.get(t.taskId);
    const beforeFile = snap(p);
    const deny = denyWrite(dir);
    ok('测试前置：ACL 拒绝写入设置成功', deny.ok, deny.out);
    let err = null;
    try { e.cancel(t.taskId, { by: 'user' }); } catch (x) { err = x; }
    allowWrite(dir);
    ok('cancel(waiting) 写盘失败抛 PERSIST_FAILED', err instanceof EngineError && err.code === 'PERSIST_FAILED', JSON.stringify({ code: err?.code }));
    ok('cancel(waiting) 失败后审批状态不残留 cancelled，任务快照完整回滚', jsonEqual(e.get(t.taskId), beforeTask) && e.get(t.taskId).approval?.status === 'pending' && e.get(t.taskId).status === 'waiting_approval');
    ok('cancel(waiting) 失败后磁盘原文件字节/SHA256 不变', sameSnap(beforeFile, snap(p)));
    await new Promise((r) => setTimeout(r, 1250));
    const afterTimer = e.get(t.taskId);
    ok('cancel 失败后审批定时器被恢复（超时仍能自动取消并落盘）', afterTimer.status === 'cancelled' && afterTimer.approval?.status === 'expired' && readJsonFile(p).tasks[0].status === 'cancelled', JSON.stringify({ status: afterTimer.status, approval: afterTimer.approval?.status }));
    e.close();
  }

  console.log('\n[F2-C] TaskEngine 写盘失败：approve(approve/reject) 审批状态、队列、timer 一致');
  {
    const dir = join(TMP, 'f2-approve'); mkdirSync(dir, { recursive: true });
    const p = join(dir, 'tasks.json');
    const e = new TaskEngine({ path: p, dispatcher: null, approvalTimeoutMs: 60000 });
    const t = e.ask({ idempotencyKey: 'ap1', targetMemberId: 'worker', prompt: 'approve', requiresApproval: true }).task;
    const beforeTask = e.get(t.taskId);
    const beforeFile = snap(p);
    const deny = denyWrite(dir);
    ok('测试前置：ACL 拒绝写入设置成功', deny.ok, deny.out);
    let err = null;
    try { e.approve(t.taskId, { decision: 'approve', by: 'reviewer' }); } catch (x) { err = x; }
    allowWrite(dir);
    ok('approve 写盘失败抛 PERSIST_FAILED', err instanceof EngineError && err.code === 'PERSIST_FAILED', JSON.stringify({ code: err?.code }));
    ok('approve 失败后审批状态不残留 approved，任务快照完整回滚', jsonEqual(e.get(t.taskId), beforeTask) && e.get(t.taskId).approval?.status === 'pending' && e.get(t.taskId).status === 'waiting_approval');
    ok('approve 失败后 queue 无残留且磁盘不变', e.queue.length === 0 && sameSnap(beforeFile, snap(p)));
    const approved = e.approve(t.taskId, { decision: 'approve', by: 'reviewer' });
    ok('权限恢复后 approve 正常成功且队列/磁盘一致', approved.approved === true && approved.task.status === 'queued' && approved.task.approval?.status === 'approved' && e.queue.filter((id) => id === t.taskId).length === 1 && readJsonFile(p).queue.includes(t.taskId));

    const t2 = e.ask({ idempotencyKey: 'rj1', targetMemberId: 'worker', prompt: 'reject', requiresApproval: true }).task;
    const before2 = e.get(t2.taskId);
    const file2 = snap(p);
    denyWrite(dir);
    let err2 = null;
    try { e.approve(t2.taskId, { decision: 'reject', by: 'reviewer' }); } catch (x) { err2 = x; }
    allowWrite(dir);
    ok('reject 写盘失败抛 PERSIST_FAILED', err2 instanceof EngineError && err2.code === 'PERSIST_FAILED');
    ok('reject 失败后审批状态不残留 rejected，任务与磁盘完整一致', jsonEqual(e.get(t2.taskId), before2) && e.get(t2.taskId).approval?.status === 'pending' && sameSnap(file2, snap(p)));
    const rejected = e.approve(t2.taskId, { decision: 'reject', by: 'reviewer' });
    ok('权限恢复后 reject 正常成功并落盘', rejected.approved === false && rejected.task.status === 'cancelled' && rejected.task.approval?.status === 'rejected' && readJsonFile(p).tasks.find((x) => x.taskId === t2.taskId).approval.status === 'rejected');
    e.close();
  }

  console.log('\n[F2-D] TaskEngine 写盘失败：recordApprovalChannel / recordQualityEvidence');
  {
    const dir = join(TMP, 'f2-record'); mkdirSync(dir, { recursive: true });
    const p = join(dir, 'tasks.json');
    const e = new TaskEngine({ path: p, dispatcher: null, approvalTimeoutMs: 60000 });
    const t = e.ask({ idempotencyKey: 'ch1', targetMemberId: 'worker', prompt: 'channel', requiresApproval: true }).task;
    const before = e.get(t.taskId);
    const beforeFile = snap(p);
    denyWrite(dir);
    let err = null;
    try { e.recordApprovalChannel(t.taskId, { channel: 'feishu', status: 'sent', messageId: 'om_1' }); } catch (x) { err = x; }
    allowWrite(dir);
    ok('recordApprovalChannel 写盘失败抛 PERSIST_FAILED', err instanceof EngineError && err.code === 'PERSIST_FAILED');
    ok('recordApprovalChannel 失败后 feishu/updatedAt 修改不残留', jsonEqual(e.get(t.taskId), before) && e.get(t.taskId).approval.feishu === undefined && sameSnap(beforeFile, snap(p)));
    const ch = e.recordApprovalChannel(t.taskId, { channel: 'feishu', status: 'sent', messageId: 'om_1' });
    ok('权限恢复后 recordApprovalChannel 正常成功并落盘', ch.approval.feishu.messageId === 'om_1' && readJsonFile(p).tasks[0].approval.feishu.messageId === 'om_1');
    e.close();

    const dir2 = join(TMP, 'f2-quality'); mkdirSync(dir2, { recursive: true });
    const p2 = join(dir2, 'tasks.json');
    const e2 = new TaskEngine({ path: p2, dispatcher: async () => ({ output: '质量证据结果', summary: '结果' }) });
    const t2 = e2.ask({ idempotencyKey: 'q1', targetMemberId: 'worker', prompt: 'quality' }).task;
    await e2.waitFor(t2.taskId, { timeoutMs: 2000 });
    const beforeQ = e2.get(t2.taskId);
    const fileQ = snap(p2);
    ok('测试前置：任务成功并生成了 result.meta', beforeQ.status === 'succeeded' && Boolean(beforeQ.result?.resultPath));
    denyWrite(dir2);
    let errQ = null;
    try { e2.recordQualityEvidence(t2.taskId, { contentMatchesGoal: true, reviewTrusted: true }, { by: 'reviewer', source: 'unit:r3' }); } catch (x) { errQ = x; }
    allowWrite(dir2);
    ok('recordQualityEvidence 写盘失败抛 PERSIST_FAILED', errQ instanceof EngineError && errQ.code === 'PERSIST_FAILED');
    ok('recordQualityEvidence 失败后 qualityEvidence/updatedAt 修改不残留', jsonEqual(e2.get(t2.taskId), beforeQ) && sameSnap(fileQ, snap(p2)));
    const q = e2.recordQualityEvidence(t2.taskId, { contentMatchesGoal: true, reviewTrusted: true }, { by: 'reviewer', source: 'unit:r3' });
    ok('权限恢复后 recordQualityEvidence 正常成功并落盘', q.updated.contentMatchesGoal === true && q.task.result.meta.qualityEvidence?.contentMatchesGoal?.value === true && readJsonFile(p2).tasks[0].result.meta.qualityEvidence.reviewTrusted.value === true);
    e2.close();
  }

  console.log('\n[F2-E] TaskEngine 写盘失败：expireApprovals 不吞异常并完整回滚');
  {
    const dir = join(TMP, 'f2-expire'); mkdirSync(dir, { recursive: true });
    const p = join(dir, 'tasks.json');
    const e = new TaskEngine({ path: p, dispatcher: null, approvalTimeoutMs: 60000 });
    const t = e.ask({ idempotencyKey: 'ex1', targetMemberId: 'worker', prompt: 'expire', requiresApproval: true }).task;
    const before = e.get(t.taskId);
    const beforeFile = snap(p);
    denyWrite(dir);
    let err = null;
    try { e.expireApprovals(Date.now() + 120000); } catch (x) { err = x; }
    allowWrite(dir);
    ok('expireApprovals 写盘失败抛 PERSIST_FAILED（不吞异常、不返回正常空结果）', err instanceof EngineError && err.code === 'PERSIST_FAILED', JSON.stringify({ code: err?.code }));
    ok('expireApprovals 失败后审批状态不残留 expired，任务/磁盘不变', jsonEqual(e.get(t.taskId), before) && e.get(t.taskId).approval?.status === 'pending' && e.get(t.taskId).status === 'waiting_approval' && sameSnap(beforeFile, snap(p)));
    const expired = e.expireApprovals(Date.now() + 120000);
    ok('权限恢复后 expireApprovals 正常成功并落盘', expired.includes(t.taskId) && e.get(t.taskId).status === 'cancelled' && e.get(t.taskId).approval?.status === 'expired' && e.get(t.taskId).error?.code === 'APPROVAL_TIMEOUT' && readJsonFile(p).tasks[0].approval.status === 'expired');
    e.close();
  }

  console.log('\n[F2-F] TaskEngine 写盘失败：retry 保持状态/队列/磁盘一致');
  {
    const dir = join(TMP, 'f2-retry'); mkdirSync(dir, { recursive: true });
    const p = join(dir, 'tasks.json');
    const e = new TaskEngine({ path: p, dispatcher: null });
    const t = e.ask({ idempotencyKey: 'rt1', targetMemberId: 'worker', prompt: 'retry', maxAttempts: 3 }).task;
    // 使用不落盘的方式准备一个 failed 任务：先取消 queued，再手工构造失败态并落盘，模拟一次失败尝试后的合法记录。
    const failed = {
      ...e.get(t.taskId), status: 'failed', attempts: 1, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      error: { code: 'FAILED', message: '模拟失败' }, version: 2,
      attemptRecords: [{
        attemptId: 'att-manual-1', attempt: 1, status: 'failed', delivery: 'delivered', startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(), dispatchedAt: new Date().toISOString(), deliveredAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(), errorCode: 'FAILED', resultPath: null,
      }],
      currentAttemptId: 'att-manual-1',
    };
    writeJsonAtomic(p, { version: 1, queue: [], tasks: [failed] }, { schema: taskSchema });
    e.close();
    const e2 = new TaskEngine({ path: p, dispatcher: null });
    const beforeRetry = e2.get(t.taskId);
    const beforeFile = snap(p);
    denyWrite(dir);
    let err = null;
    try { e2.retry(t.taskId, { by: 'user', allowSideEffects: true }); } catch (x) { err = x; }
    allowWrite(dir);
    ok('retry 写盘失败抛 PERSIST_FAILED', err instanceof EngineError && err.code === 'PERSIST_FAILED', JSON.stringify({ code: err?.code }));
    ok('retry 失败后任务快照完整回滚（failed 状态/版本/startedAt/attempt）且 queue 无残留', jsonEqual(e2.get(t.taskId), beforeRetry) && e2.queue.length === 0 && e2.get(t.taskId).startedAt === beforeRetry.startedAt && sameSnap(beforeFile, snap(p)));
    const r = e2.retry(t.taskId, { by: 'user', allowSideEffects: true });
    ok('权限恢复后 retry 正常成功并落盘', r.task.status === 'queued' && r.task.startedAt === null && e2.queue.includes(t.taskId) && readJsonFile(p).queue.includes(t.taskId));
    e2.close();
  }

  console.log('\n[F2-G] TaskEngine 写盘失败：启动 (#start) attempt/队列回滚且不陷入死循环');
  {
    const dir = join(TMP, 'f2-start'); mkdirSync(dir, { recursive: true });
    const p = join(dir, 'tasks.json');
    const seed = new TaskEngine({ path: p, dispatcher: null });
    const t = seed.ask({ idempotencyKey: 'st1', targetMemberId: 'worker', prompt: 'start' }).task;
    const beforeTask = seed.get(t.taskId);
    seed.close();
    const beforeFile = snap(p);
    let dispatcherCalls = 0;
    const deny = denyWrite(dir);
    ok('测试前置：ACL 拒绝写入设置成功', deny.ok, deny.out);
    let e2 = null;
    try {
      // 构造时 #scheduleRecovered 通过 setTimeout(0) 触发 #schedule → #start；
      // 写盘失败时必须同步回滚 attempt、把任务放回队列，且 #schedule 停止循环。
      e2 = new TaskEngine({ path: p, dispatcher: async () => { dispatcherCalls++; return 'ok'; } });
      await new Promise((r) => setTimeout(r, 120));
      allowWrite(dir);
      ok('启动写盘失败后 dispatcher 未被调用（无半启动执行）', dispatcherCalls === 0, `calls=${dispatcherCalls}`);
      ok('启动写盘失败后任务回到 queued，attempts/attemptRecords/currentAttemptId/cancelRequested 无残留', jsonEqual(e2.get(t.taskId), beforeTask) && e2.get(t.taskId).attempts === 0 && e2.get(t.taskId).attemptRecords.length === 0 && e2.get(t.taskId).currentAttemptId === null);
      ok('启动写盘失败后任务按原位置放回 queue 且未丢失', jsonEqual(e2.queue, [t.taskId]) && sameSnap(beforeFile, snap(p)));
      // 权限恢复后通过新任务触发队列调度，原任务应可正常执行完成
      const t2 = e2.ask({ idempotencyKey: 'st2', targetMemberId: 'worker2', prompt: 'after-recover' }).task;
      const done = await e2.waitFor(t.taskId, { timeoutMs: 2500 });
      ok('权限恢复后原 queued 任务可正常调度并成功', done.status === 'succeeded' && readJsonFile(p).tasks.some((x) => x.taskId === t.taskId && x.status === 'succeeded'), JSON.stringify({ status: done.status, t2: t2.taskId }));
    } finally {
      allowWrite(dir);
      e2?.close();
    }
  }

  console.log('\n[F2-H] TaskEngine 写盘失败：#markAttemptDelivered / #markAttemptDeliveryUnknown 不吞异常且不留部分修改');
  {
    for (const mode of ['delivered', 'unknown']) {
      const dir = join(TMP, `f2-mark-${mode}`); mkdirSync(dir, { recursive: true });
      const p = join(dir, 'tasks.json');
      let markErr = null;
      let recAfterFail = null;
      let snapshotErr = null;
      const e = new TaskEngine({
        path: p,
        dispatcher: async (_snap, ctx) => {
          const deny = denyWrite(dir);
          if (!deny.ok) { snapshotErr = new Error(`deny failed ${deny.out}`); throw snapshotErr; }
          try {
            if (mode === 'delivered') ctx.markDelivered('handle-1');
            else ctx.markDeliveryUnknown('MOCK_DISCONNECT');
          } catch (err) {
            markErr = err;
          } finally {
            allowWrite(dir);
          }
          const live = e.get(_snap.taskId);
          recAfterFail = live ? JSON.parse(JSON.stringify(live.attemptRecords.find((a) => a.attemptId === _snap.currentAttemptId))) : null;
          throw new Error('结束测试任务');
        },
      });
      const t = e.ask({ idempotencyKey: `mark-${mode}`, targetMemberId: 'worker', prompt: 'mark' }).task;
      await e.waitFor(t.taskId, { timeoutMs: 2500 });
      ok(`${mode} 写盘失败时回调抛 PERSIST_FAILED（不吞异常）`, markErr instanceof EngineError && markErr.code === 'PERSIST_FAILED', JSON.stringify({ markErr: markErr?.code, snapshotErr: snapshotErr?.message }));
      if (mode === 'delivered') {
        ok('markDelivered 失败后 attempt 保持 pending/running，不残留 delivered/deliveredAt', recAfterFail?.delivery === 'pending' && recAfterFail?.deliveredAt === null && recAfterFail?.status === 'running', JSON.stringify(recAfterFail));
      } else {
        ok('markDeliveryUnknown 失败后 attempt 保持 pending/running，不残留 unknown/errorCode', recAfterFail?.delivery === 'pending' && recAfterFail?.deliveryUnknownAt === undefined && recAfterFail?.status === 'running' && recAfterFail?.errorCode === null, JSON.stringify(recAfterFail));
      }
      e.close();
    }
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log('\n==================================================');
console.log(`p1-round3-fix: PASS ${pass} / FAIL ${fail}`);
if (failures.length) console.log('失败项：\n  - ' + failures.join('\n  - '));
process.exit(fail === 0 ? 0 : 1);