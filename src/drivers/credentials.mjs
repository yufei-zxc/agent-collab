/**
 * CodeBuddy 凭据解析。
 *
 * 为什么单独一层：CLI 只认两个环境变量和一个文件（`~/.credentials.json`），
 * 而本机没有登录态、也没有交互界面可以登录。所以凭据必须由外部提供。
 * 这里有三个约束：
 *
 *   1. token 绝不能出现在日志、错误信息、账本里 —— 对外只给指纹（sha256 前 8 位）。
 *   2. 优先级要确定：环境变量 > 凭据文件。环境变量是临时覆盖，文件是长期配置。
 *   3. 读不到凭据不是异常，是「不可用」——调用方据此静态判失败，不必白起一个子进程。
 *
 * 凭据文件格式（两种都支持，忽略空行与 # 注释）：
 *   <直接一行 token>
 *   或
 *   CODEBUDDY_AUTH_TOKEN=<token>
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** CLI 内部按这个顺序找 token（`resolveToken()` 实测：AUTH_TOKEN 优先于 API_KEY）。 */
export const TOKEN_ENV_KEYS = ['CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_API_KEY'];

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 默认凭据文件位置：项目内 `.credentials/`，已在 .gitignore 里排除。 */
export const DEFAULT_CREDENTIALS_PATH = join(PROJECT_ROOT, '.credentials', 'codebuddy-token');

/**
 * token 指纹。用于在日志里区分「用的是哪一个」，同时不泄露内容。
 * 取 sha256 前 8 位足够区分同一个人换过的几把 key。
 */
export function fingerprint(token) {
  if (!token) return null;
  return createHash('sha256').update(String(token)).digest('hex').slice(0, 8);
}

/**
 * 粗判 token 形态。只做「明显不对」的拦截，不猜厂商格式——
 * 格式会变，猜错了会把好 token 拒掉，这种失败比放过去更烦人。
 */
export function inspectToken(raw) {
  const token = String(raw ?? '').trim().replace(/^Bearer\s+/i, '');
  if (!token) return { ok: false, reason: '空 token' };
  if (/\s/.test(token)) return { ok: false, reason: 'token 中含有空白字符（多半是复制时带进了换行）' };
  if (token.length < 16) return { ok: false, reason: `token 太短（${token.length} 字符），几乎肯定不完整` };
  if (/^(your|xxx|placeholder|test)/i.test(token)) return { ok: false, reason: '看起来是占位符，不是真 token' };
  return { ok: true, token };
}

/** 解析凭据文件内容。
 *
 * 支持混写，键值对会作为额外的子进程环境变量一并注入：
 *   CODEBUDDY_API_KEY=sk-xxx
 *   CODEBUDDY_INTERNET_ENVIRONMENT=internal
 *   或直接一行裸 token
 *
 * 为什么要支持 KEY=value：官方文档明确要求中国版必须设
 * `CODEBUDDY_INTERNET_ENVIRONMENT=internal`，否则会连错端点、表现为认证失败。
 * 官方原话是「用户最常遗漏的配置项」——所以它必须和 token 存在一起，
 * 而不是指望用户记得另设一个环境变量。
 */
export function parseCredentialsFile(text) {
  const env = {};
  let token = null;
  let key = null;

  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const m = /^([A-Z][A-Z0-9_]*)\s*=\s*(.+)$/.exec(trimmed);
    if (m) {
      const [, k, v] = m;
      env[k] = v.trim();
      if (TOKEN_ENV_KEYS.includes(k) && !token) {
        token = env[k];
        key = k;
      }
      continue;
    }
    // 裸 token 行：只取第一条，后面的裸行忽略（避免粘贴了多份）
    if (!token) token = trimmed;
  }

  if (!token) return null;
  // token 单独返回，不重复留在 env 里，注入时由 driver 统一处理
  for (const k of TOKEN_ENV_KEYS) delete env[k];
  return { token, key, env };
}

/**
 * 按优先级解析 token。永不抛异常——凭据缺失是常态，不是故障。
 *
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.file]
 * @returns {{token: string|null, source: string|null, key: string|null,
 *            fingerprint: string|null, filePath: string, fileExists: boolean,
 *            mode: number|null, problem: string|null}}
 */
export function loadToken({ env = process.env, file = DEFAULT_CREDENTIALS_PATH } = {}) {
  const filePath = file;
  const base = {
    token: null, source: null, key: null, fingerprint: null,
    env: {}, filePath, fileExists: false, mode: null, problem: null,
  };

  // 1) 环境变量优先：便于临时覆盖、便于 CI。
  for (const key of TOKEN_ENV_KEYS) {
    const inspected = inspectToken(env?.[key]);
    if (inspected.ok) {
      return {
        ...base,
        token: inspected.token,
        source: 'env',
        key,
        fingerprint: fingerprint(inspected.token),
        fileExists: existsSync(filePath),
      };
    }
  }

  // 2) 凭据文件。
  if (!existsSync(filePath)) {
    return { ...base, problem: `未配置凭据：${TOKEN_ENV_KEYS.join(' / ')} 均为空，且 ${filePath} 不存在` };
  }

  let text;
  let mode = null;
  try {
    text = readFileSync(filePath, 'utf8');
    mode = statSync(filePath).mode & 0o777;
  } catch (error) {
    return { ...base, fileExists: true, problem: `凭据文件读不出来：${error.message}` };
  }

  const parsed = parseCredentialsFile(text);
  if (!parsed) return { ...base, fileExists: true, mode, problem: `凭据文件是空的：${filePath}` };

  const inspected = inspectToken(parsed.token);
  if (!inspected.ok) {
    return { ...base, fileExists: true, mode, problem: `凭据文件里的 token 不可用：${inspected.reason}` };
  }

  return {
    ...base,
    token: inspected.token,
    source: 'file',
    key: parsed.key,
    env: parsed.env,
    fingerprint: fingerprint(inspected.token),
    fileExists: true,
    mode,
  };
}

/** 给人看的来源描述，不含 token 本身。 */
export function describeSource(cred) {
  if (!cred?.token) return '无凭据';
  const where = cred.source === 'env' ? `环境变量 ${cred.key}` : `凭据文件 ${cred.filePath}`;
  return `${where}（指纹 ${cred.fingerprint}）`;
}

/** Windows 上 chmod 语义有限，但仍尽力收紧；返回实际权限供调用方如实展示。 */
export function tightenPermissions(filePath) {
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* 尽力而为：Windows 上可能只改了只读位 */
  }
  try {
    return statSync(filePath).mode & 0o777;
  } catch {
    return null;
  }
}

export { PROJECT_ROOT };
