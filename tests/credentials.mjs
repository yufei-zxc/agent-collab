/**
 * 凭据层测试（P4-A）。
 *
 * 这组测试的重点不是「能不能跑」，而是三条容易被忽略的性质：
 *   1. token 绝不出现在任何对外可见的字符串里（detail / meta / 日志）；
 *   2. 优先级确定：环境变量 > 凭据文件，且文件里写的是 key=value 还是裸 token 都能认；
 *   3. 没凭据时**不启动子进程**——否则每次路由都白起一个进程，还会在账本里留下无意义失败。
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_CREDENTIALS_PATH,
  fingerprint,
  inspectToken,
  loadToken,
  parseCredentialsFile,
} from '../src/drivers/credentials.mjs';
import { WorkBuddyCliDriver } from '../src/drivers/WorkBuddyCliDriver.mjs';

let pass = 0;
const failures = [];
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { failures.push(`${name}${extra ? ` — ${extra}` : ''}`); console.log(`  ✗ ${name}  ${extra}`); }
};
const eq = (name, actual, expected) => ok(name, actual === expected, `实际 ${JSON.stringify(actual)} 期望 ${JSON.stringify(expected)}`);

const TMP = mkdtempSync(join(tmpdir(), 'collab-cred-'));
const CRED = join(TMP, 'token');
// P1-A：存在性检查用 tmp stub，不依赖真机 CLI 路径。
const STUB_CLI = join(TMP, 'stub-cli');
writeFileSync(STUB_CLI, '');

function fakeChild({ stdout = '', stderr = '', exitCode = 0, delayMs = 5 } = {}) {
  const child = new EventEmitter();
  child.pid = 424242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setTimeout(() => {
    if (stdout) child.stdout.emit('data', Buffer.from(stdout));
    if (stderr) child.stderr.emit('data', Buffer.from(stderr));
    child.emit('close', exitCode, null);
  }, delayMs);
  return child;
}

/** 记录每次 spawn 的参数，用来断言「有没有起进程」和「注入了什么 env」。 */
function spySpawn(response = {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return fakeChild(response);
  };
  return { calls, spawn: fn };
}

const GOOD = 'sk-test-abcdefghijklmnop-1234567890';

console.log('\n[1] token 形态校验');
eq('空串被拒', inspectToken('').ok, false);
eq('纯空白被拒', inspectToken('   ').ok, false);
eq('太短被拒', inspectToken('short').ok, false);
eq('含空白被拒（复制带了换行）', inspectToken('abc def ghi jkl mno pqr').ok, false);
eq('占位符被拒', inspectToken('your-token-here-please-replace').ok, false);
eq('正常 token 通过', inspectToken(GOOD).ok, true);
eq('自动剥 Bearer 前缀', inspectToken(`Bearer ${GOOD}`).token, GOOD);
eq('剐蹭首尾空白', inspectToken(`  ${GOOD}  `).token, GOOD);

console.log('\n[2] 指纹');
eq('指纹稳定', fingerprint(GOOD), fingerprint(GOOD));
eq('指纹长度 8', fingerprint(GOOD).length, 8);
ok('指纹不含原 token', !GOOD.includes(fingerprint(GOOD)));
ok('不同 token 指纹不同', fingerprint(GOOD) !== fingerprint('sk-other-abcdefghijklmnop'), '');

console.log('\n[3] 凭据文件解析');
eq('裸 token', parseCredentialsFile(GOOD)?.token, GOOD);
eq('KEY=value 形式', parseCredentialsFile(`CODEBUDDY_AUTH_TOKEN=${GOOD}`)?.token, GOOD);
eq('API_KEY 形式', parseCredentialsFile(`CODEBUDDY_API_KEY=${GOOD}`)?.key, 'CODEBUDDY_API_KEY');
eq('跳过注释行', parseCredentialsFile(`# 注释\n${GOOD}`)?.token, GOOD);
eq('跳过空行', parseCredentialsFile(`\n\n${GOOD}\n`)?.token, GOOD);
eq('忽略无关键，取后面的裸行', parseCredentialsFile(`FOO=bar\n${GOOD}`)?.token, GOOD);
const multi = parseCredentialsFile(
  'CODEBUDDY_API_KEY=sk-abc1234567890xyz\nCODEBUDDY_INTERNET_ENVIRONMENT=internal\n',
);
eq('多键：token 取 API_KEY', multi?.token, 'sk-abc1234567890xyz');
eq('多键：来源键记对了', multi?.key, 'CODEBUDDY_API_KEY');
// 漏了 INTERNET_ENVIRONMENT 是中国版最常见的认证失败原因，必须能被解析出来
eq('多键：其它键进 env', multi?.env?.CODEBUDDY_INTERNET_ENVIRONMENT, 'internal');
ok('多键：token 不重复留在 env 里', !('CODEBUDDY_API_KEY' in (multi?.env ?? {})), JSON.stringify(multi?.env));
eq('空文件返回 null', parseCredentialsFile(''), null);
eq('只有注释返回 null', parseCredentialsFile('# nothing here'), null);

console.log('\n[4] loadToken 优先级');
mkdirSync(TMP, { recursive: true });
writeFileSync(CRED, `CODEBUDDY_AUTH_TOKEN=${GOOD}\n`, 'utf8');
const fromFile = loadToken({ env: {}, file: CRED });
eq('从文件读到', fromFile.token, GOOD);
eq('来源标为 file', fromFile.source, 'file');

const ENV_TOK = 'sk-env-zyxwvutsrqponm-0987654321';
const both = loadToken({ env: { CODEBUDDY_AUTH_TOKEN: ENV_TOK }, file: CRED });
eq('环境变量优先于文件', both.token, ENV_TOK);
eq('来源标为 env', both.source, 'env');

const apiKeyOnly = loadToken({ env: { CODEBUDDY_API_KEY: ENV_TOK }, file: join(TMP, 'nope') });
eq('只设 API_KEY 也认', apiKeyOnly.token, ENV_TOK);
eq('记录用的是哪个键', apiKeyOnly.key, 'CODEBUDDY_API_KEY');

const none = loadToken({ env: {}, file: join(TMP, 'nope') });
eq('都没有时 token 为 null', none.token, null);
ok('给出可读的问题描述', /未配置凭据/.test(none.problem ?? ''), none.problem);

const badFile = join(TMP, 'bad');
writeFileSync(badFile, 'short\n', 'utf8');
const bad = loadToken({ env: {}, file: badFile });
eq('文件里 token 太短时不采用', bad.token, null);
ok('问题描述指出原因', /太短/.test(bad.problem ?? ''), bad.problem);

console.log('\n[5] 没有凭据时不启动子进程');
{
  const spy = spySpawn({ stdout: 'x', exitCode: 0 });
  const d = new WorkBuddyCliDriver({
    cliPath: STUB_CLI,
    credentialsPath: join(TMP, 'absent'),
    spawn: spy.spawn,
    kill: () => {},
  });
  // 确保环境变量不干扰
  const saved = process.env.CODEBUDDY_AUTH_TOKEN;
  const savedKey = process.env.CODEBUDDY_API_KEY;
  delete process.env.CODEBUDDY_AUTH_TOKEN;
  delete process.env.CODEBUDDY_API_KEY;
  try {
    const h = await d.health();
    eq('探活判不可用', h.ok, false);
    eq('原因是缺凭据', h.meta?.code, 'no_credentials');
    eq('没有起子进程', spy.calls.length, 0);
    ok('提示指向配凭据', /wb:set-token/.test(h.detail ?? ''), h.detail);

    let threw = null;
    try {
      await d.assign({
        taskId: 'task-nocred',
        title: 't',
        brief: 'b',
        outputPath: join(TMP, 'artifacts', 'a.md'),
      });
    } catch (error) {
      threw = error;
    }
    ok('派单直接拒绝', Boolean(threw));
    eq('拒绝原因带 code', threw?.code, 'no_credentials');
    eq('派单也没起子进程', spy.calls.length, 0);
  } finally {
    if (saved !== undefined) process.env.CODEBUDDY_AUTH_TOKEN = saved;
    if (savedKey !== undefined) process.env.CODEBUDDY_API_KEY = savedKey;
  }
}

console.log('\n[6] 有凭据时注入子进程环境');
{
  const spy = spySpawn({ stdout: JSON.stringify({ result: '就绪' }), exitCode: 0 });
  const d = new WorkBuddyCliDriver({
    cliPath: STUB_CLI,
    credentialsPath: CRED,
    spawn: spy.spawn,
    kill: () => {},
  });
  delete process.env.CODEBUDDY_AUTH_TOKEN;
  delete process.env.CODEBUDDY_API_KEY;
  const h = await d.health();
  eq('探活调用了一次子进程', spy.calls.length, 1);
  eq('子进程环境注入了 token', spy.calls[0].opts.env.CODEBUDDY_AUTH_TOKEN, GOOD);
  ok('探活成功', h.ok, true);
  eq('meta 带凭据指纹（不含 token）', h.meta?.credential, fingerprint(GOOD));
  ok('meta 里没有 token 原文', !JSON.stringify(h.meta ?? {}).includes(GOOD));
  ok('detail 里没有 token 原文', !String(h.detail ?? '').includes(GOOD), h.detail);
}

console.log('\n[7] 凭据文件里的附加环境变量会传给子进程');
{
  const withEnv = join(TMP, 'token-with-env');
  writeFileSync(
    withEnv,
    `CODEBUDDY_API_KEY=${GOOD}\nCODEBUDDY_INTERNET_ENVIRONMENT=internal\n`,
    'utf8',
  );
  const spy = spySpawn({ stdout: JSON.stringify({ result: '就绪' }), exitCode: 0 });
  const d = new WorkBuddyCliDriver({
    cliPath: STUB_CLI,
    credentialsPath: withEnv,
    spawn: spy.spawn,
    kill: () => {},
  });
  delete process.env.CODEBUDDY_AUTH_TOKEN;
  delete process.env.CODEBUDDY_API_KEY;
  const h = await d.health();
  eq('探活成功', h.ok, true);
  // 裸 token 按个人开发者场景走 API_KEY；这里是显式写的 API_KEY，键名应原样保留
  eq('按来源键注入 API_KEY', spy.calls[0].opts.env.CODEBUDDY_API_KEY, GOOD);
  eq('同时注入网络环境', spy.calls[0].opts.env.CODEBUDDY_INTERNET_ENVIRONMENT, 'internal');
  ok('没有把 API_KEY 改写成 AUTH_TOKEN', spy.calls[0].opts.env.CODEBUDDY_AUTH_TOKEN === undefined);
}

console.log('\n[8] 凭据被拒时不泄露 token');
{
  const spy = spySpawn({
    stdout: 'Authentication required. Please use /login command to sign in to your account',
    exitCode: 0,
  });
  const d = new WorkBuddyCliDriver({
    cliPath: STUB_CLI,
    credentialsPath: CRED,
    spawn: spy.spawn,
    kill: () => {},
  });
  const h = await d.health();
  eq('判不可用', h.ok, false);
  eq('原因为认证失败', h.meta?.code, 'auth_required');
  ok('文案说明凭据无效', /无效|未被接受/.test(h.detail ?? ''), h.detail);
  ok('文案里没有 token', !String(h.detail ?? '').includes(GOOD));
  ok('meta 里没有 token', !JSON.stringify(h.meta ?? {}).includes(GOOD));
}

console.log('\n[9] credentialsInfo 只暴露来源与指纹');
{
  const d = new WorkBuddyCliDriver({ cliPath: STUB_CLI, credentialsPath: CRED });
  delete process.env.CODEBUDDY_AUTH_TOKEN;
  delete process.env.CODEBUDDY_API_KEY;
  const info = d.credentialsInfo();
  eq('已配置', info.configured, true);
  eq('指纹正确', info.fingerprint, fingerprint(GOOD));
  ok('不含 token', !JSON.stringify(info).includes(GOOD), JSON.stringify(info));
}

ok('默认凭据路径在项目内', DEFAULT_CREDENTIALS_PATH.includes('agent-collab'), DEFAULT_CREDENTIALS_PATH);

rmSync(TMP, { recursive: true, force: true });

console.log('\n' + '='.repeat(50));
if (failures.length) {
  console.log(`失败 ${failures.length} 项：\n  - ${failures.join('\n  - ')}`);
  process.exitCode = 1;
} else {
  console.log(`全部通过：${pass} 项`);
}
