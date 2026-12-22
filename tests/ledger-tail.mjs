#!/usr/bin/env node
/** readLedgerTail：尾部读取语义与 UTF-8 回归测试。 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLedgerTail } from '../src/panel/server.mjs';

let pass = 0;
let fail = 0;
function ok(name, condition, detail = '') {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

const dir = mkdtempSync(join(tmpdir(), 'agent-collab-ledger-tail-'));
const path = join(dir, 'ledger.jsonl');
const ids = (rows) => rows.map((row) => row.id);

console.log('\n[1] 基本尾部语义');
ok('账本不存在返回空数组', readLedgerTail(dir).length === 0);
writeFileSync(path, '', 'utf8');
ok('空账本返回空数组', readLedgerTail(dir).length === 0);
writeFileSync(path, [
  JSON.stringify({ id: 1 }),
  JSON.stringify({ id: 2 }),
  JSON.stringify({ id: 3 }),
  '',
].join('\n'), 'utf8');
ok('只返回最后 N 条', ids(readLedgerTail(dir, 2)).join(',') === '2,3');
ok('默认返回全部（少于默认条数）', ids(readLedgerTail(dir)).join(',') === '1,2,3');
writeFileSync(path, Array.from({ length: 120 }, (_, i) => JSON.stringify({ id: i })).join('\n') + '\n', 'utf8');
const defaultTail = readLedgerTail(dir);
ok('默认 limit=80 时仅返回最后 80 条', defaultTail.length === 80 && defaultTail[0]?.id === 40 && defaultTail[79]?.id === 119);

console.log('\n[2] 空行、损坏行与 UTF-8');
writeFileSync(path, [
  JSON.stringify({ id: '旧记录' }),
  '',
  '{broken-json}',
  JSON.stringify({ id: '最后一条记录' }),
  '',
].join('\n'), 'utf8');
const tail = readLedgerTail(dir, 3);
ok('空行不计入记录数', tail.length === 3);
ok('损坏行保留 unparsable 标记', tail[1]?.step === 'unparsable' && tail[1]?.raw === '{broken-json}');
ok('UTF-8 内容完整', tail[2]?.id === '最后一条记录');

console.log('\n[3] 大账本只取末尾记录');
const prefix = 'x'.repeat(1024 * 1024);
const rows = Array.from({ length: 120 }, (_, i) => JSON.stringify({ id: i }));
writeFileSync(path, prefix + '\n' + rows.join('\n') + '\n', 'utf8');
const largeTail = readLedgerTail(dir, 5);
ok('大前缀后仍准确返回最后 5 条', ids(largeTail).join(',') === '115,116,117,118,119');
ok('大前缀不会混入截断记录', largeTail.every((row) => Number.isInteger(row.id)));
const longRecord = { id: 'long-utf8', text: '边界测试🙂'.repeat(20000) };
writeFileSync(path, JSON.stringify(longRecord) + '\n', 'utf8');
const longTail = readLedgerTail(dir, 1);
ok('跨多个读取块的长 UTF-8 行完整', longTail[0]?.id === 'long-utf8' && longTail[0]?.text === longRecord.text);

console.log('\n[4] 非正 limit 的历史兼容行为');
writeFileSync(path, ['{"id":1}', '{"id":2}', '{"id":3}'].join('\n'), 'utf8');
ok('limit=0 保留旧行为（返回全部）', ids(readLedgerTail(dir, 0)).join(',') === '1,2,3');
ok('负数 limit 保留旧 slice 行为', ids(readLedgerTail(dir, -1)).join(',') === '2,3');

console.log(`\n通过：${pass}，失败：${fail}`);
if (fail) process.exit(1);
