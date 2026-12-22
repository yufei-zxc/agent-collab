#!/usr/bin/env node
/**
 * P1 数据保护缺陷专项测试：损坏 JSON 进入错误状态并阻止覆盖。
 * 隔离：全部在系统临时目录运行，不触碰项目 config / sessions。
 * 跑法：node tests/p1-data-protection.mjs
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JsonStoreError, getJsonCorruption, readJsonFile, writeJsonAtomic,
} from '../src/store/json-store.mjs';
import { TaskEngine, EngineError } from '../src/formation/task-engine.mjs';
import { AgentProfileStore, RegistryError } from '../src/formation/agent-registry.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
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
const isPlainStore = (d) => (d && typeof d === 'object' && !Array.isArray(d) && d.version === 1) || '需要 { version: 1 }';
const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-p1-protect-'));

try {
  console.log('\n[A] 正常场景：不存在文件、正常读写不受影响');
  {
    const p = join(TMP, 'normal', 'data.json');
    ok('不存在的文件返回默认值', readJsonFile(p) === null);
    ok('正常文件无损坏状态', getJsonCorruption(p) === null);
    writeJsonAtomic(p, { version: 1, ok: true }, { schema: isPlainStore });
    ok('正常数据写入并可读回', readJsonFile(p, { schema: isPlainStore })?.ok === true);
    ok('正常写入后无损坏状态', getJsonCorruption(p) === null);

    const tasksPath = join(TMP, 'normal', 'tasks.json');
    const engine = new TaskEngine({ path: tasksPath, dispatcher: null });
    const created = engine.ask({ idempotencyKey: 'p1-normal', targetMemberId: 'worker', prompt: '正常创建任务' });
    const saved = readJsonFile(tasksPath);
    ok('正常 TaskEngine 可创建任务并落盘', saved?.tasks?.some((t) => t.taskId === created.task.taskId) === true);
    ok('正常 TaskEngine 无 loadError', !engine.loadError && !engine.stats().health.loadErrorCorrupt);
    engine.close();

    const agentsPath = join(TMP, 'normal', 'agents.json');
    const profiles = new AgentProfileStore(agentsPath);
    profiles.set('mock-writer', { displayName: '正常档案', strengths: '写作' });
    const reloaded = new AgentProfileStore(agentsPath);
    ok('正常 AgentProfileStore 可保存并重读', reloaded.get('mock-writer')?.displayName === '正常档案');
    ok('正常 AgentProfileStore 无 loadError', !reloaded.loadError && !reloaded.loadErrorCorrupt);
  }

  console.log('\n[B] 损坏场景：JSON Store 识别、保留原件、拒绝覆盖');
  {
    const p = join(TMP, 'corrupt-store', 'bad.json');
    mkdirSync(dirname(p), { recursive: true });
    const badText = '{bad json 原始损坏字节';
    writeFileSync(p, badText, 'utf8');
    const before = snap(p);
    let readErr = null;
    try { readJsonFile(p); } catch (e) { readErr = e; }
    ok('损坏 JSON 明确报 JSON_PARSE_FAILED 且标记 corrupt', readErr instanceof JsonStoreError && readErr.code === 'JSON_PARSE_FAILED' && readErr.corrupt === true);
    const rec = getJsonCorruption(p);
    ok('损坏状态可查询且包含备份路径', Boolean(rec) && rec.code === 'JSON_PARSE_FAILED' && Boolean(rec.backupPath) && existsSync(rec.backupPath));
    ok('损坏备份内容与原件字节一致', rec?.backupPath && sameSnap(before, snap(rec.backupPath)));
    ok('识别损坏后原文件字节/SHA256 完全一致', sameSnap(before, snap(p)));
    let writeErr = null;
    try { writeJsonAtomic(p, { version: 1, overwritten: true }); } catch (e) { writeErr = e; }
    ok('损坏状态下 writeJsonAtomic 拒绝覆盖(JSON_CORRUPT_LOCKED)', writeErr instanceof JsonStoreError && writeErr.code === 'JSON_CORRUPT_LOCKED', JSON.stringify({ code: writeErr?.code }));
    ok('拒绝覆盖后原文件字节/SHA256 完全一致', sameSnap(before, snap(p)));
    ok('拒绝写入后无临时文件残留', tempLeftovers(p).length === 0, tempLeftovers(p).join(','));

    const schemaPath = join(TMP, 'corrupt-store', 'bad-schema.json');
    writeFileSync(schemaPath, '{"version":2}', 'utf8');
    const schemaBefore = snap(schemaPath);
    let schemaErr = null;
    try { readJsonFile(schemaPath, { schema: isPlainStore }); } catch (e) { schemaErr = e; }
    ok('结构不合法报 JSON_SCHEMA_FAILED 并标记损坏', schemaErr instanceof JsonStoreError && schemaErr.code === 'JSON_SCHEMA_FAILED' && schemaErr.corrupt === true);
    let schemaWriteErr = null;
    try { writeJsonAtomic(schemaPath, { version: 1 }, { schema: isPlainStore }); } catch (e) { schemaWriteErr = e; }
    ok('结构损坏同样拒绝覆盖', schemaWriteErr instanceof JsonStoreError && schemaWriteErr.code === 'JSON_CORRUPT_LOCKED');
    ok('结构损坏拒绝覆盖后字节/SHA256 不变', sameSnap(schemaBefore, snap(schemaPath)));

    // 未经 readJsonFile 预标记的损坏文件，直接 writeJsonAtomic 也不能绕过保护
    const freshBad = join(TMP, 'corrupt-store', 'never-read.json');
    writeFileSync(freshBad, '{never read but corrupt', 'utf8');
    const freshBefore = snap(freshBad);
    let freshWriteErr = null;
    try { writeJsonAtomic(freshBad, { version: 1, bypass: true }); } catch (e) { freshWriteErr = e; }
    ok('未预先读取的损坏文件也不能被 writeJsonAtomic 绕过', freshWriteErr instanceof JsonStoreError && freshWriteErr.code === 'JSON_CORRUPT_LOCKED');
    ok('绕过尝试后原文件字节/SHA256 不变', sameSnap(freshBefore, snap(freshBad)));
    ok('绕过尝试后损坏状态被登记并保留备份', Boolean(getJsonCorruption(freshBad)?.backupPath) && sameSnap(freshBefore, snap(getJsonCorruption(freshBad).backupPath)));
  }

  console.log('\n[C] TaskEngine：损坏 tasks.json 拒绝创建任务，原始文件零改动');
  {
    const p = join(TMP, 'task-corrupt', 'tasks.json');
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, '{"version":1,"tasks":[{"taskId":"keep-me","status":"queued"', 'utf8'); // 截断损坏
    const before = snap(p);
    const engine = new TaskEngine({ path: p, dispatcher: null });
    ok('TaskEngine 加载损坏文件记录 loadError/损坏标记', Boolean(engine.loadError) && engine.loadErrorCorrupt === true && engine.stats().health.loadErrorCorrupt === true);
    ok('TaskEngine 损坏加载后不把任务当正常数据', engine.list().length === 0 && engine.queue.length === 0);
    ok('TaskEngine 损坏备份存在且与原件一致', Boolean(engine.corruptBackupPath) && existsSync(engine.corruptBackupPath) && sameSnap(before, snap(engine.corruptBackupPath)));
    let askErr = null;
    try { engine.ask({ idempotencyKey: 'p1-corrupt', targetMemberId: 'worker', prompt: '不应覆盖损坏文件' }); } catch (e) { askErr = e; }
    ok('损坏加载后创建任务被明确拒绝(STORE_CORRUPT)', askErr instanceof EngineError && askErr.code === 'STORE_CORRUPT' && askErr.status === 500, JSON.stringify({ code: askErr?.code, status: askErr?.status }));
    ok('拒绝后内存无部分任务残留', engine.list().length === 0 && engine.queue.length === 0);
    ok('拒绝后原 tasks.json 字节/SHA256 完全一致', sameSnap(before, snap(p)));
    ok('拒绝后无临时文件残留', tempLeftovers(p).length === 0);
    ok('拒绝后损坏保护状态仍保留', getJsonCorruption(p)?.code === 'JSON_PARSE_FAILED');
    engine.close();

    // 重新初始化（程序重启语义）：仍识别同一损坏文件，状态不消失
    const engineAgain = new TaskEngine({ path: p, dispatcher: null });
    ok('重新初始化后仍识别损坏文件', Boolean(engineAgain.loadError) && engineAgain.loadErrorCorrupt === true);
    let askAgain = null;
    try { engineAgain.ask({ idempotencyKey: 'p1-corrupt-2', targetMemberId: 'worker', prompt: '再次拒绝' }); } catch (e) { askAgain = e; }
    ok('重新初始化后创建任务仍被拒绝', askAgain instanceof EngineError && askAgain.code === 'STORE_CORRUPT');
    ok('重新初始化前后原文件字节/SHA256 仍一致', sameSnap(before, snap(p)));
    engineAgain.close();
  }

  console.log('\n[D] AgentProfileStore：损坏 agents.json 拒绝保存，原始文件零改动');
  {
    const p = join(TMP, 'profile-corrupt', 'agents.json');
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, '{"version":1,"profiles":{"keep":{"displayName":"旧档案"}}', 'utf8'); // 截断损坏
    const before = snap(p);
    const store = new AgentProfileStore(p);
    ok('AgentProfileStore 加载损坏文件记录 loadError/损坏标记', Boolean(store.loadError) && store.loadErrorCorrupt === true);
    ok('损坏加载后不把旧数据当正常空库继续写', Object.keys(store.list()).length === 0);
    ok('AgentProfileStore 损坏备份存在且与原件一致', Boolean(store.corruptBackupPath) && existsSync(store.corruptBackupPath) && sameSnap(before, snap(store.corruptBackupPath)));
    let setErr = null;
    try { store.set('mock-writer', { displayName: '不应保存' }); } catch (e) { setErr = e; }
    ok('损坏加载后保存档案被明确拒绝(PROFILE_STORE_CORRUPT)', setErr instanceof RegistryError && setErr.code === 'PROFILE_STORE_CORRUPT' && setErr.status === 500, JSON.stringify({ code: setErr?.code, status: setErr?.status }));
    ok('拒绝后内存无部分档案残留', Object.keys(store.list()).length === 0);
    ok('拒绝后原 agents.json 字节/SHA256 完全一致', sameSnap(before, snap(p)));
    ok('拒绝后无临时文件残留', tempLeftovers(p).length === 0);

    const storeAgain = new AgentProfileStore(p);
    ok('重新初始化 AgentProfileStore 仍识别损坏', Boolean(storeAgain.loadError) && storeAgain.loadErrorCorrupt === true);
    let setAgain = null;
    try { storeAgain.set('mock-writer', { displayName: '再次拒绝' }); } catch (e) { setAgain = e; }
    ok('重新初始化后保存仍被拒绝', setAgain instanceof RegistryError && setAgain.code === 'PROFILE_STORE_CORRUPT');
    ok('重新初始化前后原文件字节/SHA256 仍一致', sameSnap(before, snap(p)));
  }

  console.log('\n[E] 独立进程重启识别与正常数据恢复');
  {
    const tasksPath = join(TMP, 'restart', 'tasks.json');
    const agentsPath = join(TMP, 'restart', 'agents.json');
    mkdirSync(dirname(tasksPath), { recursive: true });
    writeFileSync(tasksPath, '{bad tasks', 'utf8');
    writeFileSync(agentsPath, '{bad agents', 'utf8');
    const tasksBefore = snap(tasksPath);
    const agentsBefore = snap(agentsPath);
    const taskUrl = new URL('../src/formation/task-engine.mjs', import.meta.url).href;
    const agentUrl = new URL('../src/formation/agent-registry.mjs', import.meta.url).href;
    const childCode = `
      import { TaskEngine } from ${JSON.stringify(taskUrl)};
      import { AgentProfileStore } from ${JSON.stringify(agentUrl)};
      const e = new TaskEngine({ path: process.env.P1_TASKS, dispatcher: null });
      let taskCode = null;
      try { e.ask({ idempotencyKey: 'child', targetMemberId: 'w', prompt: 'x' }); } catch (err) { taskCode = err?.code ?? null; }
      const taskCorrupt = Boolean(e.loadErrorCorrupt);
      e.close();
      const s = new AgentProfileStore(process.env.P1_AGENTS);
      let profileCode = null;
      try { s.set('w', { displayName: 'x' }); } catch (err) { profileCode = err?.code ?? null; }
      console.log(JSON.stringify({ taskCorrupt, taskCode, profileCorrupt: Boolean(s.loadErrorCorrupt), profileCode }));
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      env: { ...process.env, P1_TASKS: tasksPath, P1_AGENTS: agentsPath },
      encoding: 'utf8',
    });
    let childOut = null;
    try { childOut = JSON.parse(child.stdout.trim().split('\n').pop()); } catch { /* 下方断言给出详情 */ }
    ok('独立 Node 进程可识别损坏文件并拒绝写入', child.status === 0 && childOut?.taskCorrupt === true && childOut?.taskCode === 'STORE_CORRUPT' && childOut?.profileCorrupt === true && childOut?.profileCode === 'PROFILE_STORE_CORRUPT', JSON.stringify({ status: child.status, out: childOut, stderr: child.stderr?.slice(0, 200) }));
    ok('独立进程拒绝后两个文件字节/SHA256 不变', sameSnap(tasksBefore, snap(tasksPath)) && sameSnap(agentsBefore, snap(agentsPath)));

    // 正常恢复：外部把文件修复为合法数据后，重新加载应清除保护并恢复正常功能
    writeFileSync(tasksPath, JSON.stringify({ version: 1, tasks: [{ taskId: 'restored-1', status: 'queued' }], queue: ['restored-1'] }), 'utf8');
    writeFileSync(agentsPath, JSON.stringify({ version: 1, profiles: { 'mock-writer': { displayName: '恢复档案' } } }), 'utf8');
    const restoredEngine = new TaskEngine({ path: tasksPath, dispatcher: null });
    ok('恢复合法 tasks.json 后可正常读取原任务', restoredEngine.get('restored-1')?.taskId === 'restored-1' && !restoredEngine.loadError);
    const newTask = restoredEngine.ask({ idempotencyKey: 'after-restore', targetMemberId: 'worker', prompt: '恢复后可写入' });
    ok('恢复后 TaskEngine 可正常创建并写入', Boolean(newTask.task.taskId) && readJsonFile(tasksPath).tasks.some((t) => t.taskId === newTask.task.taskId));
    restoredEngine.close();
    const restoredStore = new AgentProfileStore(agentsPath);
    ok('恢复合法 agents.json 后可正常读取原档案', restoredStore.get('mock-writer')?.displayName === '恢复档案' && !restoredStore.loadError);
    restoredStore.set('mock-writer', { strengths: '恢复后可保存' });
    ok('恢复后 AgentProfileStore 可正常保存', new AgentProfileStore(agentsPath).get('mock-writer')?.strengths === '恢复后可保存');
    ok('恢复后被修复文件的损坏保护状态已清除', getJsonCorruption(tasksPath) === null && getJsonCorruption(agentsPath) === null);
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n==================================================`);
if (fail === 0) {
  console.log(`p1-data-protection 全部通过：${pass} 项`);
  process.exit(0);
} else {
  console.log(`p1-data-protection 失败 ${fail} 项 / 通过 ${pass} 项：${failures.join('；')}`);
  process.exit(1);
}