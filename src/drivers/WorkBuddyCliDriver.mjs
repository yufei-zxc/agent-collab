/**
 * WorkBuddyCliDriver —— 用 WorkBuddy 桌面端**内置的 codebuddy CLI** 执行本地任务。
 *
 * 为什么不用 CDP（WorkBuddyDriver 那条路）：
 *   2026-12-04 实测发现桌面版把完整的 CLI 打在安装包里
 *   （resources/app.asar.unpacked/cli/bin/codebuddy，v2.176.0），
 *   支持 `-p/--print`、`--output-format json`、`--permission-mode`、`--add-dir`。
 *   有了它就不必开调试端口、不必校准选择器、不占用真人桌面：
 *   `-p` 是同步语义，一次调用一个产物，天然适合「派单→验收」。
 *
 * 与 CDP 版的对应关系：
 *   CDP 版的安全闸门是「选择器未校准不许派单」；
 *   这里的安全闸门是「CLI 未登录不许派单」——同样是**宁可不动，也不误动**。
 *   未登录时 health() 直接失败，路由会把成员淘汰，任务不会派出去。
 *
 * 契约实现方式：
 *   assign()      → spawn 子进程后立即返回句柄（不等完成）
 *   readResult()  → 子进程未退出返回 running；退出后按退出码 + 产物判定
 *   abort()       → 杀进程树（Windows 用 taskkill /T）
 */
import { spawn as nodeSpawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { MemberBase } from './MemberDriver.mjs';
import { buildPrompt, inspectArtifact } from './driverUtils.mjs';
import { DEFAULT_CREDENTIALS_PATH, describeSource, loadToken } from './credentials.mjs';

/** WorkBuddy 桌面版内置 CLI 的默认位置。换机器：环境变量 WORKBUDDY_CLI_PATH > 配置 cliPath > 此默认值。 */
export const DEFAULT_CLI_PATH =
  process.env.WORKBUDDY_CLI_PATH
  ?? join(homedir(), 'AppData', 'Local', 'Programs', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');

const AUTH_PATTERN = /Authentication required|Please use \/login|not logged in|未登录/i;

/** 可以直接注入的凭据环境变量（CLI 内部优先读 AUTH_TOKEN，其次 API_KEY）。 */
const AUTH_ENV_KEYS = ['CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_API_KEY'];

/**
 * 未认证时的解释文案。教训背景（2026-12-04 实测）：
 * 这个安装包的 `cli/dist/` 只有 `codebuddy-lite-wb.mjs` 一个构建，
 * `lazy/`、`lazy-headless/`、`codebuddy.js` 全部缺失，命令表里也没有 login 子命令。
 * 所以裸跑 `codebuddy` 会直接 `Cannot find module '../dist/codebuddy'` 崩掉，
 * 不存在可以输入 `/login` 的交互界面。指向「去 /login」是错的，只会让人白折腾。
 */
const AUTH_HINT =
  '该 CLI 未认证。注意：此安装包只有 lite 构建，没有交互界面，也没有 /login 可输。' +
  '两条出路：①注入 CODEBUDDY_AUTH_TOKEN 或 CODEBUDDY_API_KEY；②改用 CDP 成员 workbuddy-ui';

/** 连凭据都没有时的文案。跟「有凭据但被拒」区分开，否则用户会反复检查同一个环境变量。 */
const NO_CRED_HINT =
  '缺凭据，未派单。此安装包只有 lite 构建、没有交互界面（也没有 /login），' +
  '所以无法自助登录。配一个即可：npm run wb:set-token（或设 CODEBUDDY_AUTH_TOKEN / CODEBUDDY_API_KEY），' +
  '或改走 CDP 成员 workbuddy-ui';

/**
 * 解析 `--output-format json` 的输出。
 *
 * 不做「一定是某个 schema」的假设：CLI 版本会变，且可能在 JSON 前后夹日志行。
 * 策略是「整体解析 → 逐行从后往前解析 → 退化成正文本」，并把原文留给调用方落盘，
 * 这样解析失败时能直接看原始输出，而不是只看到一句「解析失败」。
 */
export function parseCliOutput(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw) return { ok: false, reason: '空输出', text: '', json: null, raw };

  const tryParse = (s) => {
    try {
      const v = JSON.parse(s);
      return v && typeof v === 'object' ? v : null;
    } catch {
      return null;
    }
  };

  let json = tryParse(raw);
  if (!json) {
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line.startsWith('{') && !line.startsWith('[')) continue;
      const v = tryParse(line);
      if (v) { json = v; break; }
    }
  }

  if (!json) {
    return { ok: false, reason: '输出不是 JSON', text: raw, json: null, raw };
  }
  return { ok: true, reason: null, text: extractText(json), json, raw };
}

/** 从多种可能的形状里取正文。CLI 各版本字段名不一致，这里一次兜住。 */
export function extractText(node, depth = 0) {
  if (node == null || depth > 6) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) {
    return node.map((n) => extractText(n, depth + 1)).filter(Boolean).join('\n').trim();
  }
  if (typeof node !== 'object') return '';

  for (const key of ['result', 'text', 'content', 'message', 'output', 'response']) {
    if (key in node) {
      const got = extractText(node[key], depth + 1);
      if (got) return got;
    }
  }
  if (Array.isArray(node.messages)) return extractText(node.messages, depth + 1);
  return '';
}

/** Windows 上只杀父进程会留孤儿（CLI 会起沙箱子进程），所以杀整棵树。 */
function killTree(child, pid) {
  const target = pid ?? child?.pid;
  if (!target) return false;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(target), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGKILL');
    }
    return true;
  } catch {
    try { child.kill?.('SIGKILL'); } catch { /* 已经退出 */ }
    return false;
  }
}

export class WorkBuddyCliDriver extends MemberBase {
  /**
   * @param {object} [spec]
   * @param {string} [spec.cliPath] CLI 脚本路径
   * @param {string} [spec.nodePath] 用哪个 node 跑（默认当前进程）
   * @param {string} [spec.permissionMode] acceptEdits | bypassPermissions | dontAsk | default
   * @param {string} [spec.model] 指定模型 id
   * @param {string[]} [spec.extraArgs] 追加参数，如 ['--allowedTools','Read,Write,Edit']
   * @param {number} [spec.timeoutMs] 单任务硬超时
   * @param {number} [spec.healthTtlMs] 探活缓存时长（探活要花一次极小的模型调用）
   * @param {Function} [spec.spawn] 注入用，测试里替换掉真实子进程
   * @param {Function} [spec.kill] 注入用，测试里替换掉 taskkill（避免误杀真实 pid）
   */
  constructor(spec = {}) {
    super({
      id: spec.id ?? 'workbuddy',
      kind: 'workbuddy-cli',
      capabilities: spec.capabilities ?? {
        'file-write': 0.95, 'local-exec': 0.9, 'doc-gen': 0.92, 'analysis': 0.9,
      },
      permissionLevel: spec.permissionLevel ?? 'write',
      // 比豆包（3）便宜：不占用真人桌面，但一次任务一个模型会话
      cost: spec.cost ?? 2,
    });
    this.cliPath = spec.cliPath ?? DEFAULT_CLI_PATH;
    this.nodePath = spec.nodePath ?? process.execPath;
    this.permissionMode = spec.permissionMode ?? 'acceptEdits';
    this.model = spec.model ?? null;
    this.extraArgs = Array.isArray(spec.extraArgs) ? spec.extraArgs : [];
    this.timeoutMs = Number(spec.timeoutMs) > 0 ? Number(spec.timeoutMs) : 20 * 60 * 1000;
    this.healthTtlMs = Number(spec.healthTtlMs) > 0 ? Number(spec.healthTtlMs) : 5 * 60 * 1000;
    this.probePrompt = spec.probePrompt ?? '只回复两个字：就绪';
    this.extraEnv = {
      // 实测：这台机器设了 HTTP_PROXY 时，CLI 的 SetupGalileo → axios setProxy 会抛
      // `TypeError: Right-hand side of 'instanceof' is not callable`。关掉遥测可跳过该初始化。
      CODEBUDDY_CODE_ENABLE_TELEMETRY: '0',
      ...(spec.env ?? {}),
    };
    this.spawnFn = typeof spec.spawn === 'function' ? spec.spawn : nodeSpawn;
    this.killFn = typeof spec.kill === 'function' ? spec.kill : killTree;
    this.credentialsPath = spec.credentialsPath ?? DEFAULT_CREDENTIALS_PATH;
    this._healthCache = null;
    this._seq = 0;
  }

  /** 每次起来都重新解析，这样刚写入的凭据不需要重启任何东西就生效。 */
  #credentials() {
    return loadToken({ env: process.env, file: this.credentialsPath });
  }

  /** CLI 子进程的命令行。抽成方法，测试可直接断言参数拼装是否正确。 */
  buildArgs(prompt) {
    const args = [this.cliPath, '-p', prompt, '--output-format', 'json'];
    if (this.permissionMode) args.push('--permission-mode', this.permissionMode);
    if (this.model) args.push('--model', this.model);
    args.push(...this.extraArgs);
    return args;
  }

  #assertCli() {
    if (!existsSync(this.cliPath)) {
      const err = new Error(`CLI 不存在：${this.cliPath}（配置里改 drivers[].cliPath）`);
      err.code = 'cli_missing';
      throw err;
    }
  }

  /** 起一个 CLI 子进程，收集输出。不等待完成。 */
  #run(prompt, { cwd, timeoutMs }) {
    this.#assertCli();
    const args = this.buildArgs(prompt);
    const cred = this.#credentials();
    const env = { ...process.env, ...this.extraEnv, ...(cred.env ?? {}) };
    if (cred.token) {
      // 按来源键原样注入，不强行改写成 AUTH_TOKEN：
      // 官方把 API Key（个人开发者）和 AUTH_TOKEN（CI 的 OAuth token）当作两种场景，
      // 混用可能被拒。来源不明（裸 token 行）时按个人开发者场景走 API_KEY。
      env[cred.key ?? 'CODEBUDDY_API_KEY'] = cred.token;
    }
    const child = this.spawnFn(this.nodePath, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    const job = {
      child,
      pid: child.pid,
      stdout: [],
      stderr: [],
      exitCode: null,
      signal: null,
      spawnError: null,
      startedAt: Date.now(),
      deadline: Date.now() + timeoutMs,
      aborted: false,
    };
    child.stdout?.on('data', (d) => job.stdout.push(Buffer.from(d)));
    child.stderr?.on('data', (d) => job.stderr.push(Buffer.from(d)));
    child.on?.('error', (e) => { job.spawnError = e; job.exitCode = -1; });
    child.on?.('close', (code, signal) => {
      job.exitCode = code ?? -1;
      job.signal = signal ?? null;
      job.exitedAt = Date.now();
    });
    return job;
  }

  /**
   * 探活。先做零成本的静态检查，再花一次极小的模型调用确认登录态，
   * 结果按 healthTtlMs 缓存——否则每轮路由都会打一次模型。
   */
  async health() {
    try {
      this.#assertCli();
    } catch (error) {
      return { ok: false, detail: error.message, meta: { code: error.code } };
    }

    const now = Date.now();
    if (this._healthCache && now - this._healthCache.at < this.healthTtlMs) {
      return { ...this._healthCache.value, cached: true };
    }

    const value = await this.#probeAuth();
    this._healthCache = { at: now, value };
    return value;
  }

  async #probeAuth() {
    // 没凭据就不必起子进程：结果注定是 Authentication required，白花 1~2 秒。
    // 这也让「刚配好凭据」不需要重启任何东西就生效——每次探活都重新读。
    const cred = this.#credentials();
    if (!cred.token) {
      return {
        ok: false,
        detail: `${NO_CRED_HINT}。${cred.problem}`,
        meta: { code: 'no_credentials', credentialsPath: cred.filePath },
      };
    }

    let job;
    try {
      job = this.#run(this.probePrompt, { cwd: process.cwd(), timeoutMs: 90_000 });
    } catch (error) {
      return { ok: false, detail: error.message, meta: { code: error.code ?? 'spawn_failed' } };
    }

    const done = await this.#awaitExit(job, 90_000);
    const stdout = Buffer.concat(job.stdout).toString('utf8');
    const stderr = Buffer.concat(job.stderr).toString('utf8');
    const combined = `${stdout}\n${stderr}`;

    if (job.spawnError) {
      return { ok: false, detail: `无法启动 CLI：${job.spawnError.message}`, meta: { code: 'spawn_failed' } };
    }
    if (AUTH_PATTERN.test(combined)) {
      // 判断「有没有凭据」要看 cred，不能只看 process.env——
      // 凭据常常来自文件，只看 env 会把「文件里的 token 被拒」误报成「没配凭据」。
      const injectedEnvKeys = AUTH_ENV_KEYS.filter((k) => String(process.env[k] ?? '').trim());
      const detail = cred.token
        ? `凭据无效（来源：${describeSource(cred)}）：可能已过期、被吊销，或不是 WorkBuddy 这一家的 token`
        : AUTH_HINT;
      return {
        ok: false,
        detail,
        meta: {
          code: 'auth_required',
          envKeys: injectedEnvKeys,
          source: cred.source,
          credential: cred.fingerprint,
        },
      };
    }
    if (!done) {
      return { ok: false, detail: '探活超时（90s 无响应）', meta: { code: 'timeout' } };
    }
    if (job.exitCode !== 0) {
      return {
        ok: false,
        detail: `CLI 退出码 ${job.exitCode}：${(stderr || stdout).trim().slice(-200) || '无输出'}`,
        meta: { code: 'exit_nonzero' },
      };
    }
    return {
      ok: true,
      detail: 'WorkBuddy CLI 可驱动',
      meta: { cli: this.cliPath, model: this.model ?? '默认', credential: cred.fingerprint },
    };
  }

  /** 对外暴露凭据状态（只有来源与指纹，绝不含 token 本身）。 */
  credentialsInfo() {
    const cred = this.#credentials();
    return {
      configured: Boolean(cred.token),
      source: describeSource(cred),
      fingerprint: cred.fingerprint,
      filePath: cred.filePath,
      fileExists: cred.fileExists,
      problem: cred.problem,
    };
  }

  /** 轮询等待子进程退出（仅探活用；派单走 readResult）。 */
  async #awaitExit(job, timeoutMs) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (job.exitCode !== null || job.spawnError) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    this.killFn(job.child, job.pid);
    return false;
  }

  async assign(task) {
    if (!task?.outputPath) throw new Error('任务缺少 outputPath，拒绝派单');
    const workspace = dirname(task.outputPath);
    mkdirSync(workspace, { recursive: true });

    const prompt = [
      '你在无交互的自动执行环境里运行：没有人能回答追问，不要提问，直接做完。',
      buildPrompt(task),
      `- 只允许写入 ${task.outputPath}，不要修改其它已有文件`,
      `- 工作目录：${workspace}`,
    ].join('\n');

    const args = this.buildArgs(prompt);
    // --add-dir 必须在 buildArgs 之后追加：它依赖任务产物目录，复用同一份参数拼装
    args.push('--add-dir', workspace);

    this.#assertCli();

    // 没有凭据就别起进程：必定 Authentication required，且会让账本里多一条无意义的失败。
    const cred = this.#credentials();
    if (!cred.token) {
      const error = new Error(NO_CRED_HINT);
      error.code = 'no_credentials';
      throw error;
    }

    const child = this.spawnFn(this.nodePath, args, {
      cwd: workspace,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...this.extraEnv,
        ...(cred.env ?? {}),
        [cred.key ?? 'CODEBUDDY_API_KEY']: cred.token,
      },
    });
    const handleId = `wbcli-${++this._seq}-${Date.now().toString(36)}`;
    const job = {
      child,
      pid: child.pid,
      stdout: [],
      stderr: [],
      exitCode: null,
      signal: null,
      spawnError: null,
      startedAt: Date.now(),
      deadline: Date.now() + (task.deadlineMs ?? this.timeoutMs),
      aborted: false,
      task,
      args,
    };
    child.stdout?.on('data', (d) => job.stdout.push(Buffer.from(d)));
    child.stderr?.on('data', (d) => job.stderr.push(Buffer.from(d)));
    child.on?.('error', (e) => { job.spawnError = e; job.exitCode = -1; });
    child.on?.('close', (code, signal) => {
      job.exitCode = code ?? -1;
      job.signal = signal ?? null;
      job.exitedAt = Date.now();
    });

    const handle = { handleId, taskId: task.taskId, driverId: this.id, assignedAt: job.startedAt, pid: job.pid };
    this._jobs.set(handleId, job);
    return handle;
  }

  async readResult(handle) {
    const job = this._jobs.get(handle?.handleId);
    if (!job) return { status: 'failed', message: `未知句柄 ${handle?.handleId}` };
    if (job.aborted) return { status: 'failed', message: '已被中止', aborted: true };

    const elapsedMs = Date.now() - job.startedAt;
    const artifact = inspectArtifact(job.task.outputPath);

    // 还在跑
    if (job.exitCode === null) {
      if (Date.now() > job.deadline) {
        this.killFn(job.child, job.pid);
        job.aborted = true;
        return {
          status: 'failed',
          message: `超时（${Math.round(elapsedMs / 1000)}s）已终止`,
          timeout: true,
          elapsedMs,
          artifactExists: artifact.exists,
        };
      }
      return { status: 'running', elapsedMs, artifactExists: artifact.exists, pid: job.pid };
    }

    // 已退出：解析输出，落一份原始输出便于事后排查
    const stdout = Buffer.concat(job.stdout).toString('utf8');
    const stderr = Buffer.concat(job.stderr).toString('utf8');
    const parsed = parseCliOutput(stdout);
    const rawPath = this.#dumpRaw(job.task, { stdout, stderr, parsed, exitCode: job.exitCode });

    if (job.spawnError) {
      return { status: 'failed', message: `子进程启动失败：${job.spawnError.message}`, elapsedMs };
    }
    if (job.exitCode !== 0) {
      const auth = AUTH_PATTERN.test(`${stdout}\n${stderr}`);
      return {
        status: 'failed',
        message: auth ? AUTH_HINT : `CLI 退出码 ${job.exitCode}：${(stderr || stdout).trim().slice(-240) || '无输出'}`,
        exitCode: job.exitCode,
        elapsedMs,
        rawPath,
        artifactExists: artifact.exists,
      };
    }

    // 退出码 0：交付「完成」+ 产物是否存在两个事实，内容对不对由 verifier 判，
    // 这里不替它下结论，避免「agent 说做完了」被当成「做对了」。
    return {
      status: 'done',
      message: artifact.exists
        ? `产物已落盘（${artifact.size} 字节）`
        : 'CLI 正常退出但产物不存在（交给验收判定）',
      text: parsed.ok ? parsed.text.slice(0, 4000) : undefined,
      parseOk: parsed.ok,
      parseReason: parsed.reason,
      artifactPath: artifact.exists ? job.task.outputPath : null,
      artifactExists: artifact.exists,
      elapsedMs,
      rawPath,
    };
  }

  /** 原始输出落盘：`<产物目录>/.driver/<taskId>.<时间>.log`。失败时这是唯一线索。 */
  #dumpRaw(task, payload) {
    try {
      const dir = join(dirname(task.outputPath), '.driver');
      mkdirSync(dir, { recursive: true });
      const name = `${String(task.taskId).replace(/[^\w.-]/g, '_')}.${Date.now()}.log`;
      const path = join(dir, name);
      writeFileSync(path, [
        `# taskId: ${task.taskId}`,
        `# outputPath: ${task.outputPath}`,
        `# exitCode: ${payload.exitCode}`,
        `# parseOk: ${payload.parsed.ok} ${payload.parsed.reason ?? ''}`,
        '',
        '## stdout',
        payload.stdout,
        '',
        '## stderr',
        payload.stderr,
      ].join('\n'), 'utf8');
      return path;
    } catch {
      return null; // 落盘失败不应影响任务判定
    }
  }

  async abort(handle) {
    const job = this._jobs.get(handle?.handleId);
    if (!job) return { ok: false, detail: '未知句柄' };
    if (job.exitCode !== null) return { ok: true, detail: '已自行退出，无需中止' };
    job.aborted = true;
    const killed = this.killFn(job.child, job.pid);
    return { ok: true, detail: killed ? `已终止进程树 ${job.pid}` : `终止失败（${job.pid} 可能已退出）` };
  }
}
