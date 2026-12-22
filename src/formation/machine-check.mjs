/**
 * V2 阶段 5：机器验收执行器 —— 真正运行预定义测试命令，不信任「已完成」自述。
 *
 * 安全边界：
 *  - 不经过 shell（spawn shell:false），命令与参数分开传，避免命令注入拼接；
 *  - 只允许白名单命令（node/npm/pnpm/npx/git/python/eslint/tsc 等）；
 *  - cwd 必须落在 workspaceRoot 目录之内；
 *  - 每条命令有超时，超时强制结束；输出只保留尾部片段。
 */
import { spawn } from 'node:child_process';
import { resolve, sep, basename, dirname, join, isAbsolute } from 'node:path';
import { existsSync, realpathSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

const IS_WIN = process.platform === 'win32';
const norm = (p) => (IS_WIN ? p.toLowerCase() : p);
const under = (child, parent) => { const c = norm(child); const p = norm(parent); return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep); };

/** 受信任的可执行文件根目录：node 自身目录 + 系统标准目录（WorkBuddy P0-5：防止把任意 exe 改名成 node.exe 绕过白名单） */
function trustedRoots() {
  const nodeDir = dirname(process.execPath);
  const roots = [nodeDir];
  try {
    const realNodeDir = dirname(realpathSync(process.execPath));
    if (realNodeDir !== nodeDir) roots.push(realNodeDir);
  } catch { /* ignore */ }
  if (IS_WIN) {
    if (process.env.ProgramFiles) roots.push(process.env.ProgramFiles);
    if (process.env['ProgramFiles(x86)']) roots.push(process.env['ProgramFiles(x86)']);
    if (process.env.SystemRoot) roots.push(join(process.env.SystemRoot, 'System32'));
    if (process.env.LOCALAPPDATA) roots.push(join(process.env.LOCALAPPDATA, 'Programs'));
  } else {
    // Linux/macOS 上 npm/npx 通常是 bin/npm → ../lib/node_modules/npm/bin/npm-cli.js 符号链接
    for (const d of [...roots]) roots.push(resolve(d, '..', 'lib', 'node_modules'));
    roots.push('/usr/bin', '/usr/local/bin', '/bin', '/opt/homebrew/bin', '/opt/local/bin', '/usr/share/nodejs');
  }
  return [...new Set(roots.map((r) => { try { return realpathSync(r); } catch { return resolve(r); } }))];
}

const EVAL_ARGS = {
  node: /^(-e|--eval|-p|--print)(=|$)/i,
  nodejs: /^(-e|--eval|-p|--print)(=|$)/i,
  python: /^(-c|-)(=|$)/,
  python3: /^(-c|-)(=|$)/,
  eslint: /^--eval$/i,
};
function hasEvalArgs(cmdBase, args) {
  const re = EVAL_ARGS[cmdBase];
  return re ? args.some((a) => re.test(String(a))) : false;
}

/** 把白名单命令解析成真实可执行文件绝对路径；解析不到返回 null */
function resolveCommandPath(command) {
  const hasSep = /[\\/]/.test(command) || isAbsolute(command);
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : [''];
  if (hasSep) {
    for (const ext of exts) { const p = resolve(command + ext); if (existsSync(p)) return p; }
    return null;
  }
  const dirs = [dirname(process.execPath), ...String(process.env.PATH ?? '').split(IS_WIN ? ';' : ':').filter(Boolean)];
  for (const d of dirs) for (const ext of exts) { const p = join(d, command + ext); if (existsSync(p)) return p; }
  return null;
}

export const DEFAULT_ALLOWED_COMMANDS = ['node', 'npm', 'pnpm', 'npx', 'yarn', 'git', 'python', 'python3', 'eslint', 'tsc', 'vitest', 'jest'];

const MAX_OUTPUT_BYTES = 64 * 1024;
const tail = (s) => (s.length > 4000 ? s.slice(-4000) : s);

/** P2-6：按字节保留尾部输出（Buffer 分块累积，避免按字符切片截断多字节字符与 O(n²) 拼接） */
function createTailBuffer(maxBytes) {
  let chunks = [];
  let total = 0;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (!buf.length) return;
      if (buf.length >= maxBytes) { chunks = [Buffer.from(buf.subarray(buf.length - maxBytes))]; total = maxBytes; return; }
      chunks.push(Buffer.from(buf)); total += buf.length;
      while (total > maxBytes) {
        const first = chunks[0];
        const drop = total - maxBytes;
        if (first.length <= drop) { chunks.shift(); total -= first.length; }
        else { chunks[0] = first.subarray(drop); total -= drop; }
      }
    },
    toString() {
      const all = Buffer.concat(chunks, total);
      let start = 0;
      while (start < all.length && (all[start] & 0xc0) === 0x80) start += 1; // 丢弃被截断的 UTF-8 续字节
      return all.subarray(start).toString('utf8');
    },
  };
}

export function normalizeCheck(check) {
  if (typeof check === 'string') {
    // 字符串形式按空白切分（不支持引号/管道，只用于简单命令；复杂参数请用 { command, args }）
    const parts = check.trim().split(/\s+/).filter(Boolean);
    return { name: check, command: parts[0] ?? '', args: parts.slice(1), cwd: null, timeoutMs: null };
  }
  if (check && typeof check === 'object') {
    return {
      name: String(check.name ?? check.command ?? 'check').slice(0, 120),
      command: String(check.command ?? check.cmd ?? '').trim(),
      args: Array.isArray(check.args) ? check.args.map(String) : [],
      cwd: check.cwd ? String(check.cwd) : null,
      timeoutMs: Number(check.timeoutMs) > 0 ? Number(check.timeoutMs) : null,
    };
  }
  return { name: 'invalid', command: '', args: [], cwd: null, timeoutMs: null };
}

function normalizeLockedFiles(input) {
  const out = [];
  if (!input) return out;
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object' || !item.path || typeof item.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(item.sha256)) {
        throw Object.assign(new Error('lockedFiles 每项必须是 { path, sha256(64位hex) }'), { code: 'BAD_LOCKED_FILES' });
      }
      out.push({ path: String(item.path), sha256: item.sha256.toLowerCase() });
    }
  } else if (typeof input === 'object') {
    for (const [p, h] of Object.entries(input)) {
      if (typeof h !== 'string' || !/^[0-9a-fA-F]{64}$/.test(h)) {
        throw Object.assign(new Error(`lockedFiles[${p}] 的 sha256 非法`), { code: 'BAD_LOCKED_FILES' });
      }
      out.push({ path: String(p), sha256: h.toLowerCase() });
    }
  } else {
    throw Object.assign(new Error('lockedFiles 需为数组或 { 路径: sha256 } 对象'), { code: 'BAD_LOCKED_FILES' });
  }
  return out;
}

/** 验收脚本/夹具哈希锁定：执行前后都必须与锁定值一致，且不得经符号链接/联接点逃出工作区 */
function verifyLockedFiles(locks, workspaceRootReal) {
  for (const lock of locks) {
    const raw = resolve(workspaceRootReal, lock.path);
    let real;
    try { real = realpathSync(raw); } catch {
      return { ok: false, code: 'CHECK_LOCKED_FILE_MISSING', message: `锁定文件不存在：${lock.path}`, path: lock.path };
    }
    if (!under(real, workspaceRootReal)) {
      return { ok: false, code: 'CHECK_LOCKED_FILE_OUTSIDE_WORKSPACE', message: `锁定文件逃出工作区：${lock.path}`, path: lock.path, realPath: real };
    }
    let st;
    try { st = statSync(real); } catch {
      return { ok: false, code: 'CHECK_LOCKED_FILE_MISSING', message: `锁定文件无法读取：${lock.path}`, path: lock.path };
    }
    if (!st.isFile()) {
      return { ok: false, code: 'CHECK_LOCKED_FILE_NOT_FILE', message: `锁定路径不是文件：${lock.path}`, path: lock.path };
    }
    const actual = createHash('sha256').update(readFileSync(real)).digest('hex');
    if (actual !== lock.sha256) {
      return { ok: false, code: 'CHECK_LOCKED_FILE_TAMPERED', message: `锁定文件哈希不匹配（可能被改写）：${lock.path}`, path: lock.path, expected: lock.sha256, actual };
    }
  }
  return { ok: true };
}

function runOne(check, { defaultCwd, timeoutMs, allowed, workspaceReal }) {
  const started = Date.now();
  return new Promise((resolveP) => {
    const cmdBase = basename(check.command).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
    if (!check.command) {
      resolveP({ name: check.name, command: check.command, cwd: defaultCwd, ok: false, exitCode: null, timedOut: false, durationMs: 0, stdoutTail: '', stderrTail: '命令为空', blocked: true, reason: 'CHECK_EMPTY_COMMAND' });
      return;
    }
    if (!allowed.includes(cmdBase)) {
      resolveP({ name: check.name, command: check.command, cwd: defaultCwd, ok: false, exitCode: null, timedOut: false, durationMs: 0, stdoutTail: '', stderrTail: `命令 ${cmdBase} 不在白名单内`, blocked: true, reason: 'CHECK_COMMAND_NOT_ALLOWED' });
      return;
    }
    if (hasEvalArgs(cmdBase, check.args)) {
      resolveP({ name: check.name, command: check.command, cwd: defaultCwd, ok: false, exitCode: null, timedOut: false, durationMs: 0, stdoutTail: '', stderrTail: `${cmdBase} 的内联执行参数（-e/-c/--eval）不在机器验收允许范围内`, blocked: true, reason: 'CHECK_EVAL_ARG_BLOCKED' });
      return;
    }
    const exePath = resolveCommandPath(check.command);
    if (!exePath) {
      resolveP({ name: check.name, command: check.command, cwd: defaultCwd, ok: false, exitCode: null, timedOut: false, durationMs: 0, stdoutTail: '', stderrTail: `找不到可执行文件：${check.command}`, blocked: true, reason: 'CHECK_COMMAND_NOT_FOUND' });
      return;
    }
    let realExe = exePath;
    try { realExe = realpathSync(exePath); } catch { /* 用原路径 */ }
    let spawnCmd = realExe;
    let spawnArgs = check.args;
    if (IS_WIN && /\.(cmd|bat)$/i.test(realExe)) {
      // P1-4：Windows 的 npm/npx 是 .cmd 包装脚本，无 shell 不能直接 spawn。
      // 改为定位其旁边的 node CLI 入口，用 node 直接跑（仍不走 shell）。
      const dir = dirname(realExe);
      const entryMap = {
        npm: [join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')],
        npx: [join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js')],
        pnpm: [join(dir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')],
        yarn: [join(dir, 'node_modules', 'yarn', 'bin', 'yarn.js'), join(dir, 'node_modules', 'yarn', 'bin', 'yarn.cjs')],
      };
      const entry = (entryMap[cmdBase] ?? []).find((p) => existsSync(p));
      if (!entry) {
        resolveP({ name: check.name, command: check.command, cwd: defaultCwd, ok: false, exitCode: null, timedOut: false, durationMs: 0, stdoutTail: '', stderrTail: `${cmdBase} 是 .cmd 包装脚本且找不到对应 node CLI 入口；请改用 node 直接跑测试入口`, blocked: true, reason: 'CHECK_SCRIPT_UNSUPPORTED' });
        return;
      }
      spawnCmd = process.execPath;
      spawnArgs = [entry, ...check.args];
    }
    const roots = trustedRoots();
    if (!roots.some((r) => under(realExe, r))) {
      resolveP({ name: check.name, command: check.command, cwd: defaultCwd, ok: false, exitCode: null, timedOut: false, durationMs: 0, stdoutTail: '', stderrTail: `可执行文件不在受信任目录：${realExe}`, blocked: true, reason: 'CHECK_COMMAND_UNTRUSTED_PATH' });
      return;
    }
    let curCwd;
    try { curCwd = realpathSync(check.cwd ?? defaultCwd); } catch {
      resolveP({ name: check.name, command: check.command, cwd: check.cwd ?? defaultCwd, ok: false, exitCode: null, timedOut: false, durationMs: Date.now() - started, stdoutTail: '', stderrTail: '执行前 cwd 已不存在', blocked: true, reason: 'CHECK_CWD_CHANGED' });
      return;
    }
    if (norm(curCwd) !== norm(check.cwd ?? defaultCwd) || !under(curCwd, workspaceReal)) {
      resolveP({ name: check.name, command: check.command, cwd: check.cwd ?? defaultCwd, ok: false, exitCode: null, timedOut: false, durationMs: Date.now() - started, stdoutTail: '', stderrTail: `执行前 cwd 真实路径发生变化或逃出工作区：${curCwd}`, blocked: true, reason: 'CHECK_CWD_CHANGED' });
      return;
    }
    let child;
    try {
      child = spawn(spawnCmd, spawnArgs, { cwd: curCwd, shell: false, windowsHide: true });
    } catch (e) {
      resolveP({ name: check.name, command: check.command, cwd: check.cwd ?? defaultCwd, ok: false, exitCode: null, timedOut: false, durationMs: Date.now() - started, stdoutTail: '', stderrTail: `启动失败：${e.message}`, blocked: true, reason: 'CHECK_SPAWN_FAILED' });
      return;
    }
    // P2-6：按 Buffer 累积并在字节层面保留尾部，避免多字节字符被切断与大输出 O(n²) 拼接
    const outBuf = createTailBuffer(MAX_OUTPUT_BYTES);
    const errBuf = createTailBuffer(MAX_OUTPUT_BYTES);
    child.stdout?.on('data', (d) => outBuf.push(d));
    child.stderr?.on('data', (d) => errBuf.push(d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        // P1-8：超时杀进程树（Windows 用 taskkill /T，其它平台杀子进程）
        if (IS_WIN && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
        else child.kill('SIGKILL');
      } catch { /* ignore */ }
    }, Math.min(check.timeoutMs ?? timeoutMs, 600000));
    timer.unref?.();
    child.on('error', (e) => {
      clearTimeout(timer);
      resolveP({ name: check.name, command: check.command, cwd: check.cwd ?? defaultCwd, ok: false, exitCode: null, timedOut, durationMs: Date.now() - started, stdoutTail: tail(outBuf.toString()), stderrTail: tail(errBuf.toString() || e.message), blocked: true, reason: 'CHECK_SPAWN_FAILED' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveP({ name: check.name, command: [check.command, ...check.args].join(' '), cwd: check.cwd ?? defaultCwd, ok: !timedOut && code === 0, exitCode: code, timedOut, durationMs: Date.now() - started, stdoutTail: tail(outBuf.toString()), stderrTail: tail(errBuf.toString()), ...(timedOut ? { reason: 'CHECK_TIMEOUT' } : {}) });
    });
  });
}

/**
 * @param {Array<string|object>} checks
 * @param {{cwd?: string, workspaceRoot?: string, timeoutMs?: number, allowed?: string[], stopOnFirstFailure?: boolean, lockedFiles?: Array<{path:string,sha256:string}>|Record<string,string>}} opts
 */
export async function runMachineChecks(checks = [], opts = {}) {
  const rawRoot = String(opts.workspaceRoot ?? process.cwd());
  let workspaceRoot;
  try { workspaceRoot = realpathSync(rawRoot); } catch { workspaceRoot = resolve(rawRoot); }
  const rawCwd = opts.cwd !== undefined && opts.cwd !== null ? String(opts.cwd) : workspaceRoot;
  const ranAt = new Date().toISOString();
  let defaultCwd;
  try {
    defaultCwd = realpathSync(resolve(rawCwd));
    if (!statSync(defaultCwd).isDirectory()) throw new Error('not dir');
  } catch {
    return { ok: false, error: { code: 'CHECK_CWD_NOT_FOUND', message: `cwd 不存在或不可访问：${rawCwd}` }, results: [], ranAt };
  }
  if (!under(defaultCwd, workspaceRoot)) {
    return { ok: false, error: { code: 'CHECK_CWD_OUTSIDE_WORKSPACE', message: `cwd 不在允许范围内：${defaultCwd}（工作区 ${workspaceRoot}）` }, results: [], ranAt };
  }
  let lockedFiles;
  try { lockedFiles = normalizeLockedFiles(opts.lockedFiles); } catch (e) {
    return { ok: false, error: { code: e.code || 'BAD_LOCKED_FILES', message: e.message }, results: [], ranAt };
  }
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 60000;
  const allowed = (opts.allowed ?? DEFAULT_ALLOWED_COMMANDS).map((c) => String(c).toLowerCase());
  if (Array.isArray(checks) && checks.length > 50) {
    return { ok: false, error: { code: 'CHECK_TOO_MANY', message: '一次最多 50 条验收命令' }, results: [], ranAt };
  }
  // 预检：锁定文件执行前必须完整且哈希一致
  let lockCheck = verifyLockedFiles(lockedFiles, workspaceRoot);
  if (!lockCheck.ok) {
    return { ok: false, error: { code: lockCheck.code, message: lockCheck.message, path: lockCheck.path, expected: lockCheck.expected, actual: lockCheck.actual }, results: [], ranAt };
  }
  const results = [];
  for (const raw of checks ?? []) {
    const check = normalizeCheck(raw);
    let c;
    if (check.cwd) {
      try {
        c = realpathSync(resolve(defaultCwd, check.cwd));
      } catch {
        results.push({ name: check.name, command: check.command, ok: false, exitCode: null, timedOut: false, durationMs: 0, stdoutTail: '', stderrTail: 'cwd 不存在或不可访问', blocked: true, reason: 'CHECK_CWD_NOT_FOUND' });
        if (opts.stopOnFirstFailure) break;
        continue;
      }
      if (!under(c, workspaceRoot)) {
        results.push({ name: check.name, command: check.command, ok: false, exitCode: null, timedOut: false, durationMs: 0, stdoutTail: '', stderrTail: 'cwd 越界（真实路径不在工作区内）', blocked: true, reason: 'CHECK_CWD_OUTSIDE_WORKSPACE' });
        if (opts.stopOnFirstFailure) break;
        continue;
      }
      check.cwd = c;
    } else check.cwd = defaultCwd;
    // 每条命令执行前再验一次锁定文件，缩小「执行者先改脚本再跑验收」窗口
    lockCheck = verifyLockedFiles(lockedFiles, workspaceRoot);
    if (!lockCheck.ok) {
      return { ok: false, error: { code: lockCheck.code, message: lockCheck.message, path: lockCheck.path, expected: lockCheck.expected, actual: lockCheck.actual }, results, ranAt };
    }
    const r = await runOne(check, { defaultCwd, timeoutMs, allowed, workspaceReal: workspaceRoot });
    results.push(r);
    if (!r.ok && opts.stopOnFirstFailure) break;
  }
  // 收尾再验一次：防止验收过程中脚本/夹具被改写
  lockCheck = verifyLockedFiles(lockedFiles, workspaceRoot);
  if (!lockCheck.ok) {
    return {
      ok: false, error: { code: lockCheck.code === 'CHECK_LOCKED_FILE_TAMPERED' ? 'CHECK_LOCKED_FILE_CHANGED' : lockCheck.code, message: `验收执行期间锁定文件发生变化：${lockCheck.message}`, path: lockCheck.path, expected: lockCheck.expected, actual: lockCheck.actual },
      results, ranAt,
    };
  }
  const ok = results.length > 0 && results.every((r) => r.ok) && lockCheck.ok;
  return { ok, results, ranAt, summary: `${results.filter((r) => r.ok).length}/${results.length} 项通过` };
}