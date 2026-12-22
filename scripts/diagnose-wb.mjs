#!/usr/bin/env node
/**
 * WorkBuddy 成员可用性诊断。
 *
 * 为什么需要它：2026-12-04 实测发现，WorkBuddy 安装包里的 `cli/dist/` 只有
 * `codebuddy-lite-wb.mjs` 一个构建 —— 没有 `codebuddy.js`（TUI）、没有
 * `codebuddy-headless.js`、没有 `lazy/` 与 `lazy-headless/`，命令表里也没有
 * login 子命令。裸跑 `codebuddy` 会直接 `Cannot find module '../dist/codebuddy'`
 * 崩掉，所以「进交互界面输 /login」这条路在本机根本不成立。
 *
 * 这个脚本把「到底卡在哪一环」一次性列清楚，避免再靠试。
 *
 *   node scripts/diagnose-wb.mjs
 *   node scripts/diagnose-wb.mjs --json
 */
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { loadToken } from '../src/drivers/credentials.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CLI =
  process.env.WORKBUDDY_CLI_PATH
  ?? 'C:/Users/<user>/AppData/Local/Programs/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy';
const CDP_PORT = 9223;

/** 从配置里取 cliPath，取不到就用默认值。配置坏了不应该让诊断本身挂掉。 */
function resolveCliPath() {
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, 'config', 'collab.json'), 'utf8'));
    const spec = (raw.drivers ?? []).find((d) => d.kind === 'workbuddy-cli');
    if (spec?.cliPath) return spec.cliPath;
  } catch {
    /* 用默认值 */
  }
  return DEFAULT_CLI;
}

const CLI = resolveCliPath();
const CLI_ROOT = resolve(CLI, '..', '..');
const DIST = join(CLI_ROOT, 'dist');

function run(cmd, args, timeout = 45_000) {
  return new Promise((res) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      res({
        code: err ? (err.code ?? -1) : 0,
        timedOut: Boolean(err?.killed),
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

async function httpGet(url, timeout = 3000) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    return { ok: r.ok, status: r.status, body: (await r.text()).slice(0, 200) };
  } catch (error) {
    return { ok: false, error: error.name === 'AbortError' ? '超时' : error.message };
  }
}

/** 构建产物清单：决定「能不能开交互界面」的唯一依据。 */
function inspectBundles() {
  const required = ['codebuddy.js', 'codebuddy-headless.js'];
  const present = [];
  const missing = [];
  let files = [];
  try {
    files = readdirSync(DIST);
  } catch {
    return { distExists: false, present, missing: required, lite: false, files };
  }
  for (const f of required) (files.includes(f) ? present : missing).push(f);
  return {
    distExists: true,
    present,
    missing,
    lite: files.includes('codebuddy-lite-wb.mjs'),
    lazy: files.includes('lazy'),
    lazyHeadless: files.includes('lazy-headless'),
    files: files.slice(0, 12),
  };
}

function inspectEnv() {
  const cred = loadToken();
  const keys = ['CODEBUDDY_FORCE_LITE_WB_BUNDLE'];
  const out = {};
  for (const k of keys) {
    const v = String(process.env[k] ?? '');
    out[k] = v ? `已设置（值 ${v}）` : '未设置';
  }
  out['凭据'] = cred.token
    ? `已配置（${cred.source === 'env' ? `环境变量 ${cred.key}` : '凭据文件'}，指纹 ${cred.fingerprint}）`
    : `未配置（${cred.problem}）`;
  out['凭据文件'] = cred.fileExists ? cred.filePath : `不存在（${cred.filePath}）`;
  // 附加环境变量（如 CODEBUDDY_INTERNET_ENVIRONMENT）会随凭据注入子进程；
  // 漏了它最典型的表现是「token 没错却认证失败」，所以要显式列出来。
  for (const [k, v] of Object.entries(cred.env ?? {})) out[k] = v;
  return out;
}

/** 命令表里有没有 login：这是「能不能自助登录」的直接证据。 */
async function inspectCommands() {
  const r = await run(process.execPath, [CLI, '--help'], 40_000);
  const text = r.stdout + r.stderr;
  const hasLogin = /^\s+(login|logout|auth)\b/m.test(text);
  const commands = text
    .split(/\r?\n/)
    .filter((l) => /^\s{2}[a-z][\w-]*\s{2,}/.test(l))
    .map((l) => l.trim().split(/\s{2,}/)[0])
    .slice(0, 30);
  return { hasLogin, commands, ok: r.code === 0 };
}

async function probeAuth() {
  const r = await run(
    process.execPath,
    [CLI, '-p', 'ping', '--output-format', 'json'],
    60_000,
  );
  const combined = `${r.stdout}\n${r.stderr}`;
  const authRequired = /Authentication required|Please use \/login/i.test(combined);
  return {
    authRequired,
    exitCode: r.code,
    head: combined.replace(/^.*setProxy.*$/gim, '').trim().slice(0, 240),
  };
}

export async function diagnose({ quiet = false } = {}) {
  const bundles = inspectBundles();
  const env = inspectEnv();
  const cmds = await inspectCommands();
  const auth = await probeAuth();
  const cdp = await httpGet(`http://127.0.0.1:${CDP_PORT}/json/version`);

  const hasInjectedCred = /^已配置/.test(env['凭据'] ?? '');
  const cliUsable = !auth.authRequired || hasInjectedCred;

  // 结论只给一条，避免"可能/也许"这类没法行动的措辞。
  let verdict;
  let next;
  if (cliUsable) {
    verdict = 'CLI 可用';
    next = '无需额外动作，可直接跑 npm run verify:wb';
  } else if (!bundles.missing.length && !cmds.hasLogin) {
    verdict = 'CLI 缺认证入口';
    next = '注入 CODEBUDDY_AUTH_TOKEN / CODEBUDDY_API_KEY，或改走 CDP';
  } else if (hasInjectedCred) {
    // 有凭据仍被拒：问题在凭据本身，不在安装包。别让人再去配一遍。
    verdict = '凭据已配置但未被接受（可能已过期、被吊销或不是这一家的 token）';
    next = '换一把凭据：npm run wb:set-token，再 npm run wb:check；或改走 CDP';
  } else if (bundles.missing.length) {
    verdict = '当前没有可用凭据（安装包也只有 lite 构建，无交互界面）';
    next = '配一把凭据：npm run wb:set-token；或改走 CDP：双击 wb-debug-restart.cmd';
  } else {
    verdict = 'CLI 未认证';
    next = '注入凭据，或改走 CDP';
  }

  const report = {
    cliPath: CLI,
    distDir: DIST,
    bundles,
    commands: cmds,
    env,
    auth,
    cdp: { listening: cdp.ok, detail: cdp.ok ? cdp.body.slice(0, 80) : cdp.error },
    verdict,
    next,
  };

  if (quiet) return report;

  const line = (k, v) => console.log(`  ${String(k).padEnd(22)} ${v}`);
  console.log('\nWorkBuddy 成员诊断');
  console.log('='.repeat(58));
  console.log('\n[1] 构建产物（决定能否开交互界面）');
  line('dist 目录', bundles.distExists ? '存在' : '缺失');
  line('codebuddy.js', bundles.present.includes('codebuddy.js') ? '有' : '缺 ← TUI 界面');
  line('codebuddy-headless.js', bundles.present.includes('codebuddy-headless.js') ? '有' : '缺');
  line('lite-wb 构建', bundles.lite ? '有（仅非交互）' : '缺');
  line('lazy / lazy-headless', `${bundles.lazy ? '有' : '缺'} / ${bundles.lazyHeadless ? '有' : '缺'}`);

  console.log('\n[2] 认证据点');
  for (const [k, v] of Object.entries(env)) line(k, v);

  console.log('\n[3] 命令表');
  line('存在 login 子命令', cmds.hasLogin ? '是' : '否 ← 自助登录不可用');
  line('可用命令数', String(cmds.commands.length));

  console.log('\n[4] 真实探活（-p，可能有毫秒级成本）');
  line('需要认证', auth.authRequired ? '是' : '否');
  line('退出码', String(auth.exitCode));
  if (auth.head) console.log(`  输出：${auth.head.split(/\r?\n/)[0].slice(0, 110)}`);

  console.log('\n[5] CDP 端口');
  line(`${CDP_PORT}`, cdp.ok ? '在监听（可直接接手校准）' : `未监听（${cdp.error ?? ''}）`);

  console.log('\n' + '='.repeat(58));
  console.log(`结论：${verdict}`);
  console.log(`建议：${next}\n`);
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const asJson = process.argv.includes('--json');
  diagnose({ quiet: asJson }).then((r) => {
    if (asJson) console.log(JSON.stringify(r, null, 2));
  });
}
