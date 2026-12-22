#!/usr/bin/env node
/**
 * 设置 / 查看 / 清除 CodeBuddy 凭据。
 *
 * 为什么需要它，而不是让人 `export CODEBUDDY_AUTH_TOKEN=...`：
 *   - 写进 shell 命令会留在历史记录里，而这台机器上的历史文件是明文的；
 *   - 环境变量只对当前会话有效，重启就没了，容易被当成「配了但没用」；
 *   - token 一旦被贴进聊天窗口或日志，就等于泄露，得能一句话清掉。
 *
 * 用法：
 *   node scripts/set-token.mjs                 # 交互式输入（不回显），写入凭据文件
 *   node scripts/set-token.mjs --status        # 只看状态：来源 / 指纹 / 文件 / 权限
 *   node scripts/set-token.mjs --clear         # 清除凭据文件
 *   node scripts/set-token.mjs --check         # 状态 + 真实探活（会花一次极小的模型调用）
 *   node scripts/set-token.mjs --file <路径>    # 指定别的凭据文件
 *
 * 安全约定：
 *   - 输入不回显；token 只以指纹（sha256 前 8 位）形式出现在任何输出里；
 *   - 文件写入后尽力收紧到 600，并如实报告实际权限（Windows 上语义有限）；
 *   - 不接受把 token 作为命令行参数传入（会进 shell 历史），只从 stdin 读。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  DEFAULT_CREDENTIALS_PATH,
  inspectToken,
  loadToken,
  tightenPermissions,
} from '../src/drivers/credentials.mjs';
import { WorkBuddyCliDriver } from '../src/drivers/WorkBuddyCliDriver.mjs';

function parseArgs(argv) {
  const out = { flags: new Set(), file: DEFAULT_CREDENTIALS_PATH, extraEnv: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file') out.file = resolve(argv[++i] ?? '');
    else if (a.startsWith('--file=')) out.file = resolve(a.slice(7));
    else if (a === '--env') out.extraEnv.push(argv[++i] ?? '');
    else if (a.startsWith('--env=')) out.extraEnv.push(a.slice(6));
    else out.flags.add(a.replace(/^--/, ''));
  }
  return out;
}

const mask = (fp) => (fp ? `${fp}********` : '—');

function printStatus(cred, extra = {}) {
  const row = (k, v) => console.log(`  ${String(k).padEnd(16)} ${v}`);
  console.log('\nCodeBuddy 凭据状态');
  console.log('-'.repeat(52));
  row('是否已配置', cred.token ? '是' : '否');
  row('来源', cred.source === 'env' ? `环境变量 ${cred.key}` : cred.source === 'file' ? '凭据文件' : '无');
  row('指纹', mask(cred.fingerprint));
  row('文件', cred.filePath);
  row('文件存在', cred.fileExists ? '是' : '否');
  if (cred.fileExists) {
    if (process.platform === 'win32') {
      // Windows 上 POSIX 权限位是模拟的，读到的 666 并不代表真的谁都能读；
      // 真正决定可见性的是目录 ACL。如实说明，不给虚假的安全感。
      row('文件权限', '由用户目录 ACL 决定（Windows 无 POSIX 位）');
    } else if (cred.mode !== null && cred.mode !== undefined) {
      const loose = (cred.mode & 0o077) !== 0;
      row('文件权限', `0${cred.mode.toString(8)}${loose ? ' ← 同机其他用户可读，建议 chmod 600' : ' ok'}`);
    }
  }
  if (cred.problem) row('问题', cred.problem);
  // 附加环境变量（如 CODEBUDDY_INTERNET_ENVIRONMENT）会随凭据一起注入子进程，
  // 漏了它最常见的表现就是「token 明明是对的却认证失败」，所以必须展示出来。
  for (const [k, v] of Object.entries(cred.env ?? {})) row(k, v);
  for (const [k, v] of Object.entries(extra)) row(k, v);
}

/**
 * 从 TTY 读一行并**完全不回显**。
 *
 * 不能用 readline 的 question：它在 terminal 模式下会把输入打回屏幕，
 * 而这段输出的隔壁就是终端历史滚动区，等于把 token 打印了一遍。
 * 所以直接进 raw mode 逐字符吃，只处理回车/退格/Ctrl+C。
 */
function readSecret(promptText) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(promptText);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let buf = '';
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stdout.write('\n');
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          resolve(buf);
          return;
        }
        if (ch === '\u0003') { // Ctrl+C
          cleanup();
          const e = new Error('已取消');
          e.cancelled = true;
          reject(e);
          return;
        }
        if (ch === '\u007f' || ch === '\b') { // 退格
          buf = buf.slice(0, -1);
          continue;
        }
        // 粘贴时终端可能带进控制序列，只保留可见 ASCII
        if (ch < ' ' || ch > '~') continue;
        buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/** 非 TTY 环境（管道）直接读取全部输入，避免 readline 挂住。 */
function readFromPipe() {
  return new Promise((res) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { buf += d; });
    process.stdin.on('end', () => res(buf.trim()));
    process.stdin.resume();
  });
}

async function main() {
  const { flags, file, extraEnv: extraEnvs } = parseArgs(process.argv.slice(2));

  if (flags.has('status')) {
    printStatus(loadToken({ file }));
    console.log('');
    return;
  }

  if (flags.has('clear')) {
    try {
      rmSync(file, { force: true });
      console.log(`已删除 ${file}`);
    } catch (error) {
      console.error(`删除失败：${error.message}`);
      process.exitCode = 1;
    }
    const after = loadToken({ file });
    if (after.token) {
      console.log(`注意：仍从 ${after.source === 'env' ? `环境变量 ${after.key}` : '其它来源'} 读到凭据，环境变量优先于文件。`);
    }
    return;
  }

  if (flags.has('check')) {
    const driver = new WorkBuddyCliDriver({ credentialsPath: file });
    const info = driver.credentialsInfo();
    printStatus(loadToken({ file }));
    console.log('\n真实探活（会发一次极小的模型调用）…');
    const h = await driver.health();
    console.log(`  ${h.ok ? '✓' : '✗'} ${h.detail}`);
    if (h.meta?.credential) console.log(`  使用凭据指纹 ${h.meta.credential}`);
    if (!h.ok) process.exitCode = 1;
    return;
  }

  if (flags.has('fingerprint') || flags.has('verify-only')) {
    printStatus(loadToken({ file }));
    return;
  }

  // 默认：写入新 token
  const isTTY = Boolean(process.stdin.isTTY);
  process.stdout.write(
    isTTY
      ? '粘贴 CodeBuddy 凭据（输入不会回显），回车确认：'
      : '从标准输入读取凭据…\n',
  );
  const raw = isTTY ? await readSecret('') : await readFromPipe();
  process.stdout.write('\n');

  const inspected = inspectToken(raw);
  if (!inspected.ok) {
    console.error(`拒绝写入：${inspected.reason}`);
    process.exitCode = 1;
    return;
  }

  mkdirSync(dirname(file), { recursive: true });

  // 文件内容说明：
  //  - 用 CODEBUDDY_API_KEY 而不是 AUTH_TOKEN：官方把 API Key 定义为「个人开发者」
  //    场景，AUTH_TOKEN 是「CI/CD 已有 OAuth token」；这台机器属于前者。
  //  - 必须一并写 CODEBUDDY_INTERNET_ENVIRONMENT：官方文档称之为
  //    「用户最常遗漏的配置项」，漏了会连错端点、表现为认证失败。
  //    本机凭据域是 www.workbuddy.cn，属中国版，取值 internal。
  const extraEnv = [...extraEnvs];
  const lines = [
    '# CodeBuddy credentials for agent-collab. Do not commit.',
    `CODEBUDDY_API_KEY=${inspected.token}`,
  ];
  if (!flags.has('no-net-env') && !extraEnv.some((e) => e.startsWith('CODEBUDDY_INTERNET_ENVIRONMENT='))) {
    lines.push('CODEBUDDY_INTERNET_ENVIRONMENT=internal');
  }
  for (const e of extraEnv) lines.push(e);

  writeFileSync(file, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  tightenPermissions(file);

  const cred = loadToken({ file });
  printStatus(cred, { 写入: '成功' });
  for (const [k, v] of Object.entries(cred.env ?? {})) console.log(`  ${String(k).padEnd(30)} ${v}`);
  console.log('\n下一步：npm run wb:check   # 真实探活，确认这把凭据能用\n');
}

main().catch((error) => {
  console.error(`失败：${error.message}`);
  process.exitCode = 1;
});
