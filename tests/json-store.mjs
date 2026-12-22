#!/usr/bin/env node
/**
 * V3.0 P2-13 测试：公共 JSON 原子写 / schema 校验 / 备份抽象。
 * 隔离：全部在临时目录运行，不碰项目 config / sessions。
 * 跑法：node tests/json-store.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backupJsonFile, JsonStoreError, readJsonFile, validateJsonSchema, writeJsonAtomic,
} from '../src/store/json-store.mjs';
import { TaskEngine } from '../src/formation/task-engine.mjs';
import { AgentProfileStore } from '../src/formation/agent-registry.mjs';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const TMP = mkdtempSync(join(tmpdir(), 'agent-collab-json-store-'));
const isPlainStore = (d) => (d && typeof d === 'object' && !Array.isArray(d) && d.version === 1) || '需要 { version: 1 }';

try {
  console.log('\n[1] readJsonFile / writeJsonAtomic 基本行为');
  {
    const p = join(TMP, 'nested', 'store.json');
    ok('不存在的文件返回默认值 null', readJsonFile(p) === null);
    ok('缺失文件可指定默认值', readJsonFile(p, { defaultValue: { ok: 1 } })?.ok === 1);
    writeJsonAtomic(p, { version: 1, name: '工作台', list: [1, 2] });
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    ok('原子写后文件可解析且内容一致', raw.name === '工作台' && raw.list.length === 2);
    ok('读取结果与写入一致', readJsonFile(p)?.version === 1);
    ok('自动创建父目录', existsSync(join(TMP, 'nested')));
    const leftovers = readdirSync(join(TMP, 'nested')).filter((n) => n.includes('.tmp-'));
    ok('成功后无临时文件残留', leftovers.length === 0, leftovers.join(','));
    writeJsonAtomic(p, { version: 1, name: '覆盖后' });
    ok('再次原子写覆盖旧内容', readJsonFile(p)?.name === '覆盖后');
  }

  console.log('\n[2] schema 校验不合法时不破坏原文件');
  {
    const p = join(TMP, 'schema.json');
    writeJsonAtomic(p, { version: 1, ok: true }, { schema: isPlainStore });
    let err = null;
    try { writeJsonAtomic(p, { version: 2 }, { schema: isPlainStore }); } catch (e) { err = e; }
    ok('schema 校验拒绝写入', err instanceof JsonStoreError && err.code === 'JSON_SCHEMA_FAILED', JSON.stringify({ code: err?.code }));
    ok('拒绝写入后原文件不变', readJsonFile(p)?.version === 1);
    writeFileSync(p, '{"version":2}', 'utf8');
    err = null;
    try { readJsonFile(p, { schema: isPlainStore }); } catch (e) { err = e; }
    ok('读取时 schema 校验报错', err instanceof JsonStoreError && err.code === 'JSON_SCHEMA_FAILED');
    let parseErr = null;
    writeFileSync(p, '{bad json', 'utf8');
    try { readJsonFile(p); } catch (e) { parseErr = e; }
    ok('损坏 JSON 抛出 JSON_PARSE_FAILED', parseErr instanceof JsonStoreError && parseErr.code === 'JSON_PARSE_FAILED');
    ok('validateJsonSchema 对合法对象返回 true', validateJsonSchema({ a: 1 }, () => true) === true);
  }

  console.log('\n[3] 原子写失败清理临时文件并抛错');
  {
    const dirPath = join(TMP, 'as-dir');
    mkdirSync(dirPath, { recursive: true });
    let err = null;
    try { writeJsonAtomic(dirPath, { version: 1 }); } catch (e) { err = e; }
    ok('目标为目录时写失败抛 JSON_WRITE_FAILED', err instanceof JsonStoreError && err.code === 'JSON_WRITE_FAILED');
    const leftovers = readdirSync(TMP).filter((n) => n.startsWith('as-dir.tmp-'));
    ok('写失败后无临时文件残留', leftovers.length === 0, leftovers.join(','));
  }

  console.log('\n[4] backupJsonFile 备份');
  {
    const p = join(TMP, 'backup.json');
    writeJsonAtomic(p, { version: 1, n: 1 });
    const b1 = backupJsonFile(p);
    ok('备份文件存在且内容一致', Boolean(b1) && existsSync(b1) && JSON.parse(readFileSync(b1, 'utf8')).n === 1);
    const b2 = backupJsonFile(p);
    ok('重复备份不覆盖旧备份', Boolean(b2) && b2 !== b1 && existsSync(b1));
    ok('不存在的文件返回 null', backupJsonFile(join(TMP, 'missing.json')) === null);
  }

  console.log('\n[5] TaskEngine 接入公共原子写');
  {
    const p = join(TMP, 'engine', 'tasks.json');
    const engine = new TaskEngine({ path: p });
    const asked = engine.ask({ idempotencyKey: 'p213-store', targetMemberId: 'worker', prompt: '测试公共持久化' });
    const saved = readJsonFile(p);
    ok('ask 后 tasks.json 包含新任务', Array.isArray(saved?.tasks) && saved.tasks.some((t) => t.taskId === asked.task.taskId));
    ok('写入文件符合任务存储 schema', validateJsonSchema(saved, (d) => (
      d && typeof d === 'object' && Array.isArray(d.tasks) && Array.isArray(d.queue)
    ) || 'bad') === true);
    engine.close();

    const legacyPath = join(TMP, 'engine', 'legacy.json');
    writeFileSync(legacyPath, JSON.stringify({ version: 1, tasks: [{ taskId: 'legacy-1', status: 'queued' }] }), 'utf8');
    const legacy = new TaskEngine({ path: legacyPath });
    ok('旧格式缺少 queue 仍可读取并修复队列', legacy.get('legacy-1')?.taskId === 'legacy-1' && legacy.queue.includes('legacy-1'));
    ok('旧格式无 loadError', !legacy.loadError);
    legacy.close();

    const badPath = join(TMP, 'engine', 'bad-shape.json');
    writeFileSync(badPath, JSON.stringify({ version: 1, tasks: 'not-array' }), 'utf8');
    const bad = new TaskEngine({ path: badPath });
    ok('结构非法文件加载被观测为 loadError', Boolean(bad.loadError) && bad.stats().health.persistFailures >= 1);
    bad.close();
  }

  console.log('\n[6] AgentProfileStore 接入公共原子写');
  {
    const p = join(TMP, 'config', 'agents.json');
    const s1 = new AgentProfileStore(p);
    s1.set('mock-writer', { displayName: '写作小助手', strengths: '写报告' });
    const raw = readJsonFile(p);
    ok('profile 落盘 version=1', raw?.version === 1 && raw.profiles['mock-writer']?.displayName === '写作小助手');
    const s2 = new AgentProfileStore(p);
    ok('新实例可读回 profile', s2.get('mock-writer')?.strengths === '写报告');

    const legacyPath = join(TMP, 'config', 'agents-legacy.json');
    writeFileSync(legacyPath, JSON.stringify({ profiles: { a: { displayName: '旧格式' } } }), 'utf8');
    const s3 = new AgentProfileStore(legacyPath);
    ok('旧格式无 version 仍可读取', s3.get('a')?.displayName === '旧格式');

    const corruptPath = join(TMP, 'config', 'agents-corrupt.json');
    writeFileSync(corruptPath, '{bad', 'utf8');
    const s4 = new AgentProfileStore(corruptPath);
    ok('损坏文件不崩溃且按空库启动', s4.list() && Object.keys(s4.list()).length === 0);
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n==================================================`);
if (fail === 0) {
  console.log(`全部通过：${pass} 项`);
  process.exit(0);
} else {
  console.log(`失败 ${fail} 项 / 通过 ${pass} 项：${failures.join('；')}`);
  process.exit(1);
}