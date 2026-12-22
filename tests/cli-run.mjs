/**
 * cli run 入口 + 分发前提（env 覆盖 / core 缺失退化 / schema 报错）测试。
 * 跑法：node tests/cli-run.mjs
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'src', 'cli.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'collab-run-'));
let pass = 0;
let fail = 0;
const ok = (cond, name) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`); }
};

mkdirSync(join(tmp, 'config'), { recursive: true });
const mockConfig = {
  version: 2,
  sessionsRoot: '../sessions',
  routePolicy: { maxConcurrent: 1, weights: { fit: 0.6, availability: 0.25, cost: 0.15 } },
  notify: { channels: [{ type: 'json' }] },
  drivers: [
    { id: 'm1', kind: 'mock', cost: 1, latencyMs: 20, capabilities: { 'file-write': 1 } },
    { id: 'm2', kind: 'mock', cost: 1.2, latencyMs: 20, capabilities: { 'file-write': 1, writing: 1 } },
  ],
};
const configPath = join(tmp, 'config', 'collab.json');
writeFileSync(configPath, JSON.stringify(mockConfig, null, 2));
const env = { ...process.env, AGENT_COLLAB_CONFIG: configPath };
const run = (args, e = env) => spawnSync(process.execPath, [CLI, ...args], { env: e, encoding: 'utf8', timeout: 60000 });

const tasksPath = join(tmp, 'tasks.json');
writeFileSync(tasksPath, JSON.stringify([
  { taskId: 'r1', title: 'run 入口任务', brief: '写一段不少于 20 字节的说明。', requiredCapabilities: ['file-write'], permissionNeeded: 'write', acceptance: { minBytes: 20 } },
]));

console.log('\n[1] run 子命令派单与验收');
{
  const r = run(['run', tasksPath, '--no-discussion', '--label', 'test-run']);
  ok(r.status === 0, `exit 0（实际 ${r.status}）`);
  ok(/验收通过/.test(r.stdout), '打印验收通过');
  const dir = /会话目录：(.+)/.exec(r.stdout)?.[1]?.trim();
  ok(Boolean(dir) && existsSync(join(dir, 'ledger.jsonl')), '会话目录与账本落盘');
  ok(/test-run/.test(dir ?? ''), '--label 生效');
}

console.log('\n[2] 不可逆任务挂起 → 批准续跑');
{
  const irrPath = join(tmp, 'tasks-irr.json');
  writeFileSync(irrPath, JSON.stringify([
    { taskId: 't-irr', title: '不可逆演示', brief: '写一段不少于 20 字节的说明。', requiredCapabilities: ['file-write'], permissionNeeded: 'irreversible', acceptance: { minBytes: 20 } },
  ]));
  const r1 = run(['run', irrPath, '--no-discussion']);
  ok(r1.status === 1, '有待批准时 exit 1');
  ok(/待批准 1 条/.test(r1.stdout), '打印待批准清单');
  const dir = /会话目录：(.+)/.exec(r1.stdout)?.[1]?.trim();
  const r2 = run(['approve', dir, 't-irr', '--by', 'regression']);
  ok(r2.status === 0, `批准后 exit 0（实际 ${r2.status}）`);
  ok(/验收通过/.test(r2.stdout), '批准后续跑验收通过');
}

console.log('\n[3] 坏输入报错');
{
  const badPath = join(tmp, 'tasks-bad.json');
  writeFileSync(badPath, '[]');
  const r = run(['run', badPath]);
  ok(r.status === 1 && /tasks 数组/.test(r.stderr), '空任务数组 exit 1 带说明');
  const r2 = run(['run']);
  ok(r2.status === 1 && /用法/.test(r2.stderr), '缺参数打印用法');
}

console.log('\n[4] schema 未知键报错带行号（真实 cli 路径）');
{
  const badConfig = join(tmp, 'config', 'bad.json');
  writeFileSync(badConfig, '{\n  "version": 2,\n  "bogusKey": 1\n}\n');
  const r = run(['drivers'], { ...process.env, AGENT_COLLAB_CONFIG: badConfig });
  ok(r.status !== 0, '未知键配置 exit 非 0');
  ok(/行 3: 未知键 bogusKey/.test(r.stderr), `stderr 带行号（${r.stderr.split('\n')[0]}）`);
}

console.log('\n[5] 硬编码路径 env 覆盖（P1-A）');
{
  process.env.WORKBUDDY_CLI_PATH = join(tmp, 'fake-cli');
  process.env.DSH_DEBATE_PLUGIN = join(tmp, 'fake-debate');
  const { DEFAULT_CLI_PATH } = await import('../src/drivers/WorkBuddyCliDriver.mjs');
  const { DEFAULT_DEBATE_PLUGIN } = await import('../src/debateBridge.mjs');
  ok(DEFAULT_CLI_PATH === join(tmp, 'fake-cli'), 'WORKBUDDY_CLI_PATH 覆盖 CLI 默认路径');
  ok(DEFAULT_DEBATE_PLUGIN === join(tmp, 'fake-debate'), 'DSH_DEBATE_PLUGIN 覆盖讨论插件路径');
}

console.log('\n[6] core 缺失时内置 mock 退化（单文件分发前提）');
{
  const { runDiscussion } = await import('../src/debateBridge.mjs');
  const r = await runDiscussion({ objective: '退化验证', workspace: tmp, pluginRoot: join(tmp, 'no-such-plugin') });
  ok(r.ok === true && r.fallback === 'builtin-mock', 'core 缺失 → ok 且标注 builtin-mock');
  ok(/内置 mock 退化/.test(r.plan ?? ''), '终稿明确标注退化来源');
  const r2 = await runDiscussion({ objective: 'x', workspace: tmp, pluginRoot: join(tmp, 'no-such-plugin'), allowBuiltinMock: false });
  ok(r2.ok === false, 'allowBuiltinMock:false 时如实报失败');
}

console.log(`\n${'='.repeat(50)}`);
if (fail) { console.log(`失败 ${fail} 项 / 通过 ${pass} 项`); process.exit(1); }
console.log(`全部通过：${pass} 项`);