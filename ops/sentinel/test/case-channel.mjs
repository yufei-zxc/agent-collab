/**
 * 验收 2 / 3 / 5：通道断链补齐、重复投递、通道不在时降级。
 *
 * 跑法：node ops/sentinel/test/case-channel.mjs
 *
 * 全程用临时 state/outbox 与临时 channel 文件，不碰真哨兵的状态。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SENTINEL = resolve(HERE, '..', 'watch-ledger.mjs');
const CRASH_ROOT = join(HERE, 'fixtures', 'crash');
const NORMAL_ROOT = join(HERE, 'fixtures', 'normal');

let passed = 0;
let failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed += 1; console.log(`  \u2713 ${name}`); }
  else { failed += 1; console.log(`  \u2717 ${name}${detail ? ` (${detail})` : ''}`); }
};

const dayKey = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
};
const readLines = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : []);

const tmpRoot = mkdtempSync(join(tmpdir(), 'sentinel-chan-'));
const chanPath = join(tmpRoot, 'channel.json');
const run = (args, stateDir, outboxDir) => spawnSync(process.execPath, [SENTINEL, ...args, '--channel', chanPath], {
  env: { ...process.env, SENTINEL_STATE_DIR: stateDir, SENTINEL_OUTBOX_DIR: outboxDir },
  encoding: 'utf8',
  timeout: 60000,
});

try {
  // ---------------------------------------------------------------- 验收 2
  console.log('\n[2] 通道断链后补齐');
  const st2 = mkdtempSync(join(tmpRoot, 'st2-'));
  const ob2 = mkdtempSync(join(tmpRoot, 'ob2-'));
  // 指向一个必然连不上的端口
  writeFileSync(chanPath, JSON.stringify({ type: 'onebot', httpUrl: 'http://127.0.0.1:1', target: 'private:100000001', timeoutMs: 800 }), 'utf8');
  const r2a = run(['--root', CRASH_ROOT, '--once'], st2, ob2);
  ok('断链时退出码 0（不崩）', r2a.status === 0, `status=${r2a.status}`);
  const pending2 = join(ob2, 'pending.jsonl');
  const p2rows = readLines(pending2).map((l) => JSON.parse(l));
  ok('pending 落 3 条', p2rows.length === 3, `n=${p2rows.length}`);
  ok('pending 都标 delivered:false', p2rows.every((r) => r.delivered === false), JSON.stringify(p2rows.map((r) => r.delivered)));
  ok('断链时不写 sent', readLines(join(st2, 'sent.jsonl')).length === 0, `keys=${readLines(join(st2, 'sent.jsonl')).length}`);

  // 改回 file 通道后 flush
  writeFileSync(chanPath, JSON.stringify({ type: 'file' }), 'utf8');
  const r2b = run(['--root', CRASH_ROOT, '--flush', '--once'], st2, ob2);
  ok('flush 退出码 0', r2b.status === 0, `status=${r2b.status}`);
  ok('flush 后 pending 清空', readLines(pending2).length === 0, `left=${readLines(pending2).length}`);
  const ob2file = join(ob2, `${dayKey()}.jsonl`);
  ok('flush 后 outbox 3 条', readLines(ob2file).length === 3, `n=${readLines(ob2file).length}`);
  ok('flush 后 sent 补 3 个 key', readLines(join(st2, 'sent.jsonl')).length === 3, `n=${readLines(join(st2, 'sent.jsonl')).length}`);

  // ---------------------------------------------------------------- 验收 3
  console.log('\n[3] 重复投递不产生第二条');
  const st3 = mkdtempSync(join(tmpRoot, 'st3-'));
  const ob3 = mkdtempSync(join(tmpRoot, 'ob3-'));
  writeFileSync(chanPath, JSON.stringify({ type: 'file' }), 'utf8');
  const r3a = run(['--root', CRASH_ROOT, '--once'], st3, ob3);
  ok('第一遍退出码 0', r3a.status === 0);
  const n3 = readLines(join(ob3, `${dayKey()}.jsonl`)).length;
  ok('第一遍发 3 条', n3 === 3, `n=${n3}`);
  const r3b = run(['--root', CRASH_ROOT, '--once'], st3, ob3);
  ok('第二遍退出码 0', r3b.status === 0);
  ok('第二遍不新增（没有新行）', readLines(join(ob3, `${dayKey()}.jsonl`)).length === n3, `n=${readLines(join(ob3, `${dayKey()}.jsonl`)).length}`);

  // 把游标回退，模拟重复扫描同一批行
  const cursor3Path = join(st3, 'cursor.json');
  const cursor3 = JSON.parse(readFileSync(cursor3Path, 'utf8'));
  for (const k of Object.keys(cursor3)) cursor3[k].offset = 0;
  writeFileSync(cursor3Path, JSON.stringify(cursor3, null, 2), 'utf8');
  const r3c = run(['--root', CRASH_ROOT, '--once'], st3, ob3);
  ok('游标回退后再跑退出码 0', r3c.status === 0);
  ok('游标回退后仍不重复喊人', readLines(join(ob3, `${dayKey()}.jsonl`)).length === n3, `n=${readLines(join(ob3, `${dayKey()}.jsonl`)).length}`);
  ok('sent 仍是 3 个 key', readLines(join(st3, 'sent.jsonl')).length === 3, `n=${readLines(join(st3, 'sent.jsonl')).length}`);

  // ---------------------------------------------------------------- 验收 5
  console.log('\n[5] 通道不在时降级，不抛未捕获异常');
  const st5 = mkdtempSync(join(tmpRoot, 'st5-'));
  const ob5 = mkdtempSync(join(tmpRoot, 'ob5-'));
  const ghost = join(tmpRoot, 'no-such-channel.json');
  if (existsSync(ghost)) rmSync(ghost);
  const r5 = spawnSync(process.execPath, [SENTINEL, '--root', NORMAL_ROOT, '--once', '--channel', ghost], {
    env: { ...process.env, SENTINEL_STATE_DIR: st5, SENTINEL_OUTBOX_DIR: ob5 },
    encoding: 'utf8',
    timeout: 30000,
  });
  ok('没通道时退出码 0', r5.status === 0, `status=${r5.status}`);
  const p5 = readLines(join(ob5, 'pending.jsonl')).map((l) => JSON.parse(l));
  ok('没通道时落 pending', p5.length >= 1, `n=${p5.length}`);
  ok('pending 标 delivered:false', p5.every((r) => r.delivered === false));
  const errCount = (r5.stderr ?? '').split('\n').filter((l) => l.startsWith('Error:')).length;
  ok('stderr 无未捕获异常', errCount === 0, `errors=${errCount}`);
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\n${failed ? 'FAIL' : 'PASS'} ${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
