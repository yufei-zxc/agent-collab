/**
 * 验收 1：正常路径。
 * 独立 state 目录跑 --once，断言 outbox 出现 1 条完整消息、sent.jsonl 有对应 dedupeKey。
 *
 * 跑法：node ops/sentinel/test/case-normal.mjs
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SENTINEL = resolve(HERE, '..', 'watch-ledger.mjs');
const FIXTURES = join(HERE, 'fixtures');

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

const stateDir = mkdtempSync(join(tmpdir(), 'sentinel-normal-'));
const outboxDir = mkdtempSync(join(tmpdir(), 'sentinel-outbox-'));

console.log('\n[1] 正常路径：--once 应发出 1 条并记账');
try {
  const r = spawnSync(process.execPath, [SENTINEL, '--root', join(FIXTURES, 'normal'), '--once'], {
    env: { ...process.env, SENTINEL_STATE_DIR: stateDir, SENTINEL_OUTBOX_DIR: outboxDir },
    encoding: 'utf8',
    timeout: 30000,
  });
  ok('退出码 0', r.status === 0, `status=${r.status} stderr=${(r.stderr ?? '').slice(0, 200)}`);
  ok('stdout 说发出 1 条', /发出 1/.test(r.stdout ?? ''), (r.stdout ?? '').trim().slice(0, 120));

  const outboxFile = join(outboxDir, `${dayKey()}.jsonl`);
  ok('outbox 文件存在', existsSync(outboxFile));
  const rows = existsSync(outboxFile)
    ? readFileSync(outboxFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  ok('outbox 恰好 1 条', rows.length === 1, `rows=${rows.length}`);
  const m = rows[0] ?? {};
  const need = ['sessionId', 'sessionLabel', 'step', 'taskId', 'at', 'headline', 'ask', 'options', 'howToAct'];
  const missing = need.filter((k) => !(k in m));
  ok('消息含第 4 节全部字段', missing.length === 0, `缺 ${missing.join(',')}`);
  ok('ask 落在允许值内', ['approve', 'rerun', 'reject', 'notify'].includes(m.ask), String(m.ask));
  ok('正文不超过 300 字', String(m.text ?? '').length <= 300, `len=${String(m.text ?? '').length}`);

  const sent = join(stateDir, 'sent.jsonl');
  ok('sent.jsonl 存在', existsSync(sent));
  const keys = existsSync(sent) ? readFileSync(sent, 'utf8').split('\n').filter(Boolean) : [];
  ok('sent 恰好 1 个 key', keys.length === 1, `keys=${keys.length}`);
  ok('key 是 sessionId:step:taskId:at', keys[0] === 's1:task.failed:T-1:2026-12-07T12:00:04.000Z', String(keys[0]));
} finally {
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(outboxDir, { recursive: true, force: true });
}

console.log(`\n${failed ? 'FAIL' : 'PASS'} ${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);
