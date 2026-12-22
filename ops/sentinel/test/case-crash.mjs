/**
 * 验收 4：崩溃恢复（模拟三个崩溃窗口，不真杀进程——真杀在 Windows 上不可靠且测不出「点了哪一步」）。
 *
 * 窗口 A：消息已发、sent 已写、cursor 没来得及写（进程在写 cursor 前被杀）
 *         → 重启重读同一批行，被 sent 集合拦掉，不重复喊人。
 * 窗口 B：消息已发、cursor 已推进、sent 没写（进程在追加 sent 前被杀）
 *         → 重启不重读（cursor 已过），这一条当初发出去过，不丢。
 * 窗口 C：消息已发、sent 与 cursor 都写好了
 *         → 重启什么都不做。
 *
 * 跑法：node ops/sentinel/test/case-crash.mjs
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SENTINEL = resolve(HERE, '..', 'watch-ledger.mjs');
const ROOT = join(HERE, 'fixtures', 'crash');

let passed = 0;
let failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed += 1; console.log(`  \u2713 ${name}`); }
  else { failed += 1; console.log(`  \u2717 ${name}${detail ? ` (${detail})` : ''}`); }
};

const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-crash-'));
const outboxDir = mkdtempSync(join(tmpdir(), 'sentinel-crash-out-'));
const sentPath = join(stateDir, 'sent.jsonl');
const cursorPath = join(stateDir, 'cursor.json');

const run = () => spawnSync(process.execPath, [SENTINEL, '--root', ROOT, '--once'], {
  env: { ...process.env, SENTINEL_STATE_DIR: stateDir, SENTINEL_OUTBOX_DIR: outboxDir },
  encoding: 'utf8',
  timeout: 30000,
});

const sentKeys = () => (existsSync(sentPath) ? readFileSync(sentPath, 'utf8').split('\n').filter(Boolean) : []);
const outboxRows = () => {
  const dayKey = (d = new Date()) => {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  };
  const f = join(outboxDir, `${dayKey()}.jsonl`);
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

console.log('\n[4] 崩溃恢复：三个窗口都不丢、不重复');
try {
  // 首次：3 条全部发出
  const r1 = run();
  ok('首次退出码 0', r1.status === 0, `status=${r1.status}`);
  ok('首次发出 3 条', outboxRows().length === 3, `rows=${outboxRows().length}`);
  ok('首次 sent 记 3 个 key', sentKeys().length === 3, `keys=${sentKeys().length}`);

  // 窗口 A：cursor 回到 0（发完没写 cursor）
  const cursor = JSON.parse(readFileSync(cursorPath, 'utf8'));
  for (const k of Object.keys(cursor)) cursor[k].offset = 0;
  writeFileSync(cursorPath, JSON.stringify(cursor, null, 2), 'utf8');
  const r2 = run();
  ok('窗口A 退出码 0', r2.status === 0);
  ok('窗口A 不重复喊人', outboxRows().length === 3, `rows=${outboxRows().length}`);
  ok('窗口A sent 仍是 3 个 key', sentKeys().length === 3, `keys=${sentKeys().length}`);

  // 窗口 B：sent 清空、cursor 已推进（发了但没记 sent）
  // 语义：那三条当初确实发出去了，所以不重发、不丢；sent 是「发过」的记录，不靠 outbox 反推。
  writeFileSync(sentPath, '', 'utf8');
  const beforeB = outboxRows().length;
  const r3 = run();
  ok('窗口B 退出码 0', r3.status === 0);
  ok('窗口B 不重复发（cursor 已过，不重读）', outboxRows().length === beforeB, `before=${beforeB} after=${outboxRows().length}`);
  ok('窗口B 不凭空造 sent', sentKeys().length === 0, `keys=${sentKeys().length}`);

  // 窗口 C：什么都没改，再跑一次
  const before = outboxRows().length;
  const r4 = run();
  ok('窗口C 退出码 0', r4.status === 0);
  ok('窗口C 平静重复不产生新消息', outboxRows().length === before, `before=${before} after=${outboxRows().length}`);
} finally {
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(outboxDir, { recursive: true, force: true });
}

console.log(`\n${failed ? 'FAIL' : 'PASS'} ${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
