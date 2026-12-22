/**
 * OpenAICompatibleDriver —— 零依赖通用 OpenAI 兼容模型驱动。
 *
 * 适用范围：DeepSeek / Ollama / OpenRouter / vLLM / LM Studio 及任何兼容
 * `/v1/models` 与 `/v1/chat/completions` 的 HTTP 接口。
 *
 * 设计约束：
 *  - 纯 Node 22 内置 fetch + AbortController，零第三方依赖；
 *  - 属非 GUI 池（pool = 'cli'），不占用真人桌面锁，可并行执行；
 *  - apiKey 允许为空（Ollama / 本地推理服务），非空时才附带 Authorization Bearer 头；
 *  - apiKey 永不出现在 detail / message / meta / driverMeta / 错误文本中（只输出 sha256 前 8 位指纹）；
 *  - health() 只做轻量 GET /models 探活，零 Token 消耗。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MemberBase } from './MemberDriver.mjs';
import { fingerprint } from './credentials.mjs';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 5_000;
const DEFAULT_API_KEY_ENV = 'OPENAI_API_KEY';

/**
 * 规范化基础 URL 并拼接路径（避免重复 `/v1`）。
 * 例：
 *  - `http://127.0.0.1:11434`           → `http://127.0.0.1:11434/v1/models`
 *  - `http://127.0.0.1:11434/v1/`       → `http://127.0.0.1:11434/v1/models`
 *  - `https://openrouter.ai/api/v1`     → `https://openrouter.ai/api/v1/models`
 *  - `https://open.bigmodel.cn/api/paas/v4` → `https://open.bigmodel.cn/api/paas/v4/models`
 */
export function resolveEndpointUrl(baseUrl, segment) {
  const raw = String(baseUrl ?? '').trim();
  if (!raw) return { ok: false, error: '未配置 baseUrl' };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: `无效的 baseUrl：${raw}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `不支持的协议：${parsed.protocol}（仅支持 http/https）` };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const seg = String(segment ?? '').replace(/^\/+/, '');
  const hasVersionSuffix = /\/v\d+$/i.test(cleanPath);
  const fullPath = hasVersionSuffix ? `${cleanPath}/${seg}` : `${cleanPath}/v1/${seg}`;
  parsed.pathname = fullPath;
  parsed.search = '';
  parsed.hash = '';
  return { ok: true, url: parsed.toString() };
}

/** 从 error 文本中抹除可能回显的 apiKey（避免上游异常透出密钥）。 */
function redactSecret(text, secret) {
  const s = String(text ?? '');
  if (!secret) return s;
  return s.split(secret).join('[REDACTED]');
}

/** 提取 Chat Completions 响应正文（兼容字符串与多段 content 数组）。 */
function extractMessageText(json) {
  const msg = json?.choices?.[0]?.message;
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .filter(Boolean)
      .join('');
  }
  return '';
}

/** 提取上游错误消息，限制长度以防日志膨胀。 */
async function readErrorMessage(res, apiKey) {
  let raw = '';
  try { raw = await res.text(); } catch { raw = ''; }
  let msg = '';
  try {
    const parsed = JSON.parse(raw);
    msg = parsed?.error?.message ?? parsed?.message ?? '';
  } catch {
    msg = raw;
  }
  const cleaned = redactSecret(String(msg || res.statusText || '').trim(), apiKey);
  return cleaned.slice(0, 300);
}

/** 把任务翻译成适合纯 LLM Chat API 的 messages（由驱动负责把返回正文落盘到 outputPath）。 */
function buildChatMessages(task, systemPrompt) {
  const messages = [];
  if (systemPrompt && String(systemPrompt).trim()) {
    messages.push({ role: 'system', content: String(systemPrompt).trim() });
  } else {
    messages.push({
      role: 'system',
      content: '你是多 Agent 协作工作台的执行成员。请直接输出最终交付内容本身，不要附带「已写入文件」等寒暄说明。',
    });
  }

  const lines = [];
  if (task?.title) lines.push(`任务标题：${task.title}`);
  if (task?.brief) lines.push(String(task.brief));

  const acc = task?.acceptance ?? {};
  const reqs = [];
  if (Number.isFinite(acc.minBytes) && acc.minBytes > 1) reqs.push(`输出内容不少于 ${acc.minBytes} 字节`);
  if (acc.mustContain?.length) reqs.push(`必须包含：${acc.mustContain.join('、')}`);
  if (acc.mustNotContain?.length) reqs.push(`禁止包含：${acc.mustNotContain.join('、')}`);
  if (acc.mustMatch) reqs.push(`必须匹配正则：${acc.mustMatch}`);
  if (acc.requiredKeys?.length) reqs.push(`必须输出合法 JSON 对象，且包含键：${acc.requiredKeys.join('、')}`);
  if (reqs.length) {
    lines.push('', '【验收要求】', ...reqs.map((r) => `- ${r}`));
  }

  messages.push({ role: 'user', content: lines.join('\n') });
  return messages;
}

export class OpenAICompatibleDriver extends MemberBase {
  /**
   * @param {object} spec
   * @param {string} spec.id
   * @param {string} [spec.kind]
   * @param {string} [spec.baseUrl]   兼容接口根地址（如 http://127.0.0.1:11434 或 https://api.deepseek.com/v1）
   * @param {string} [spec.endpoint]  baseUrl 的别名
   * @param {string} [spec.apiKey]    直接传入密钥（本地服务如 Ollama 可留空）
   * @param {string} [spec.apiKeyEnv] 读取密钥的环境变量名（默认 OPENAI_API_KEY）
   * @param {string} [spec.model]     模型名
   * @param {number} [spec.timeoutMs] 单次推理超时（默认 60000ms）
   * @param {number} [spec.healthTimeoutMs] 探活超时（默认 5000ms）
   * @param {string} [spec.systemPrompt]    可选系统提示词
   * @param {number} [spec.temperature]     可选采样温度
   * @param {number} [spec.maxTokens]       可选最大输出 token
   * @param {object} [spec.headers]         可选额外 HTTP 请求头
   * @param {object} [spec.env]             可选局部环境变量表（优先级高于 process.env）
   * @param {typeof fetch} [spec.fetch]     测试接缝：自定义 fetch
   */
  constructor(spec) {
    super({
      id: spec.id,
      kind: spec.kind ?? 'openai-compatible',
      capabilities: spec.capabilities ?? ['text', 'file-write'],
      permissionLevel: spec.permissionLevel ?? 'write',
      cost: spec.cost,
    });
    // HTTP 模型调用不占真人桌面，归入 CLI/非 GUI 池
    this.pool = 'cli';
    this.env = spec.env && typeof spec.env === 'object' ? { ...spec.env } : {};
    this.baseUrl = String(spec.baseUrl ?? spec.endpoint ?? this.#envGet('OPENAI_BASE_URL') ?? '').trim();
    this.apiKeyEnv = String(spec.apiKeyEnv ?? DEFAULT_API_KEY_ENV).trim() || DEFAULT_API_KEY_ENV;
    this._literalApiKey = typeof spec.apiKey === 'string' ? spec.apiKey.trim() : '';
    this.model = String(spec.model ?? this.#envGet('OPENAI_MODEL') ?? '').trim();
    this.timeoutMs = Number.isFinite(Number(spec.timeoutMs)) && Number(spec.timeoutMs) > 0
      ? Number(spec.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
    this.healthTimeoutMs = Number.isFinite(Number(spec.healthTimeoutMs)) && Number(spec.healthTimeoutMs) > 0
      ? Number(spec.healthTimeoutMs)
      : DEFAULT_HEALTH_TIMEOUT_MS;
    this.systemPrompt = typeof spec.systemPrompt === 'string' ? spec.systemPrompt : '';
    this.temperature = Number.isFinite(Number(spec.temperature)) ? Number(spec.temperature) : undefined;
    this.maxTokens = Number.isFinite(Number(spec.maxTokens)) && Number(spec.maxTokens) > 0
      ? Math.floor(Number(spec.maxTokens))
      : undefined;
    this.extraHeaders = spec.headers && typeof spec.headers === 'object' ? { ...spec.headers } : {};
    this._fetch = typeof spec.fetch === 'function' ? spec.fetch : globalThis.fetch;
    this.calls = { health: 0, assign: 0, readResult: 0, abort: 0 };
  }

  #envGet(name) {
    if (!name) return '';
    if (typeof this.env[name] === 'string' && this.env[name].trim()) return this.env[name].trim();
    const v = process.env[name];
    return typeof v === 'string' ? v.trim() : '';
  }

  #resolveApiKey() {
    if (this._literalApiKey) return this._literalApiKey;
    return this.#envGet(this.apiKeyEnv);
  }

  #buildHeaders(apiKey) {
    const headers = { 'content-type': 'application/json' };
    for (const [k, v] of Object.entries(this.extraHeaders)) {
      if (v == null) continue;
      headers[k] = String(v);
    }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    return headers;
  }

  #buildModelsHeaders(apiKey) {
    const headers = { accept: 'application/json' };
    for (const [k, v] of Object.entries(this.extraHeaders)) {
      if (v == null) continue;
      headers[k] = String(v);
    }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    return headers;
  }

  /**
   * 轻量探活（零 Token）：校验 baseUrl + model，并以短超时请求 GET /models。
   */
  async health() {
    this.calls.health++;
    const resolved = resolveEndpointUrl(this.baseUrl, 'models');
    if (!resolved.ok) {
      return { ok: false, detail: `配置无效：${resolved.error}`, meta: { code: 'invalid-config' } };
    }
    if (!this.model) {
      return { ok: false, detail: '配置无效：未配置 model', meta: { code: 'invalid-config', endpoint: resolved.url } };
    }

    const apiKey = this.#resolveApiKey();
    const keyFp = fingerprint(apiKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('health timeout', 'TimeoutError')), this.healthTimeoutMs);

    try {
      const res = await this._fetch(resolved.url, {
        method: 'GET',
        headers: this.#buildModelsHeaders(apiKey),
        signal: controller.signal,
      });

      if (res.status === 401 || res.status === 403) {
        const reason = await readErrorMessage(res, apiKey);
        const fpHint = keyFp ? `，指纹 ${keyFp}` : '，未提供 apiKey';
        return {
          ok: false,
          detail: `鉴权失败（HTTP ${res.status}${fpHint}）${reason ? `：${reason}` : ''}`,
          meta: { code: 'auth-failed', status: res.status, keyFingerprint: keyFp, endpoint: resolved.url },
        };
      }
      if (!res.ok) {
        const reason = await readErrorMessage(res, apiKey);
        return {
          ok: false,
          detail: `模型端点异常（HTTP ${res.status}）${reason ? `：${reason}` : ''}`,
          meta: { code: `http-${res.status}`, status: res.status, keyFingerprint: keyFp, endpoint: resolved.url },
        };
      }

      let modelCount = null;
      let modelListed = null;
      try {
        const data = await res.json();
        if (Array.isArray(data?.data)) {
          modelCount = data.data.length;
          modelListed = data.data.some((m) => m?.id === this.model);
        }
      } catch {
        // 某些兼容实现 /models 返回非标准 JSON，只要 2xx 即视为连通
      }

      const detailParts = [`model=${this.model}`];
      if (modelCount !== null) detailParts.push(`${modelCount} 个模型`);
      if (modelListed === false) detailParts.push('未在列表命中');
      return {
        ok: true,
        detail: `openai-compatible 就绪（${detailParts.join('，')}）`,
        meta: { model: this.model, modelCount, modelListed, keyFingerprint: keyFp, endpoint: resolved.url },
      };
    } catch (error) {
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const rawMsg = redactSecret(error?.message ?? String(error), apiKey);
      return {
        ok: false,
        detail: isTimeout
          ? `探活超时（${this.healthTimeoutMs}ms）`
          : `无法连接模型端点：${rawMsg}`,
        meta: { code: isTimeout ? 'timeout' : 'network-error', keyFingerprint: keyFp, endpoint: resolved.url },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 派单：立即返回句柄，异步调用 POST /chat/completions 并把回复写入 task.outputPath。
   */
  async assign(task) {
    this.calls.assign++;
    const resolved = resolveEndpointUrl(this.baseUrl, 'chat/completions');
    if (!resolved.ok) {
      const err = new Error(`配置无效：${resolved.error}`);
      err.code = 'invalid-config';
      throw err;
    }
    if (!this.model) {
      const err = new Error('配置无效：未配置 model');
      err.code = 'invalid-config';
      throw err;
    }

    const handle = {
      handleId: `oai-${randomUUID().slice(0, 8)}`,
      taskId: task.taskId,
      driverId: this.id,
      assignedAt: Date.now(),
    };

    const controller = new AbortController();
    const job = {
      handle,
      task,
      controller,
      aborted: false,
      timedOut: false,
      result: null,
      timer: null,
    };
    this._jobs.set(handle.handleId, job);

    job.timer = setTimeout(() => {
      job.timedOut = true;
      controller.abort(new DOMException('request timeout', 'TimeoutError'));
    }, this.timeoutMs);

    // 异步执行，assign 本身不阻塞
    this.#runCompletion(job, resolved.url).catch((error) => {
      if (job.result) return;
      const apiKey = this.#resolveApiKey();
      job.result = {
        status: 'failed',
        message: `调用异常：${redactSecret(error?.message ?? String(error), apiKey)}`,
        elapsedMs: Date.now() - handle.assignedAt,
        driverMeta: { code: 'unexpected-error', model: this.model, endpoint: resolved.url },
      };
    });

    return handle;
  }

  async #runCompletion(job, chatUrl) {
    const apiKey = this.#resolveApiKey();
    const keyFp = fingerprint(apiKey);
    const body = {
      model: this.model,
      messages: buildChatMessages(job.task, this.systemPrompt),
    };
    if (this.temperature !== undefined) body.temperature = this.temperature;
    if (this.maxTokens !== undefined) body.max_tokens = this.maxTokens;

    try {
      const res = await this._fetch(chatUrl, {
        method: 'POST',
        headers: this.#buildHeaders(apiKey),
        body: JSON.stringify(body),
        signal: job.controller.signal,
      });

      const elapsedMs = Date.now() - job.handle.assignedAt;

      if (job.aborted) {
        job.result = { status: 'failed', message: '已被中止', aborted: true, elapsedMs };
        return;
      }

      if (!res.ok) {
        const reason = await readErrorMessage(res, apiKey);
        const isAuth = res.status === 401 || res.status === 403;
        const fpHint = isAuth ? (keyFp ? `，指纹 ${keyFp}` : '，未提供 apiKey') : '';
        job.result = {
          status: 'failed',
          message: `${isAuth ? '鉴权失败' : '模型接口错误'}（HTTP ${res.status}${fpHint}）${reason ? `：${reason}` : ''}`,
          elapsedMs,
          driverMeta: {
            code: isAuth ? 'auth-failed' : `http-${res.status}`,
            status: res.status,
            model: this.model,
            endpoint: chatUrl,
            keyFingerprint: keyFp,
          },
        };
        return;
      }

      const json = await res.json();
      if (job.aborted) {
        job.result = { status: 'failed', message: '已被中止', aborted: true, elapsedMs };
        return;
      }

      const content = extractMessageText(json);
      if (!content.trim()) {
        job.result = {
          status: 'failed',
          message: '模型返回空内容',
          elapsedMs,
          driverMeta: { code: 'empty-response', model: this.model, endpoint: chatUrl, usage: json?.usage ?? null },
        };
        return;
      }

      let artifactPath = null;
      if (job.task?.outputPath) {
        mkdirSync(dirname(job.task.outputPath), { recursive: true });
        writeFileSync(job.task.outputPath, content, 'utf8');
        artifactPath = job.task.outputPath;
      }

      job.result = {
        status: 'done',
        message: artifactPath ? `已生成 ${artifactPath}` : '已完成',
        artifactPath,
        responseText: content.slice(0, 4000),
        elapsedMs,
        driverMeta: {
          model: json?.model ?? this.model,
          endpoint: chatUrl,
          usage: json?.usage ?? null,
          finishReason: json?.choices?.[0]?.finish_reason ?? null,
          keyFingerprint: keyFp,
        },
      };
    } catch (error) {
      const elapsedMs = Date.now() - job.handle.assignedAt;
      if (job.aborted) {
        job.result = { status: 'failed', message: '已被中止', aborted: true, elapsedMs };
        return;
      }
      if (job.timedOut || error?.name === 'TimeoutError') {
        job.result = {
          status: 'failed',
          message: `请求超时（${this.timeoutMs}ms）`,
          timeout: true,
          elapsedMs,
          driverMeta: { code: 'timeout', model: this.model, endpoint: chatUrl, keyFingerprint: keyFp },
        };
        return;
      }
      job.result = {
        status: 'failed',
        message: `请求失败：${redactSecret(error?.message ?? String(error), apiKey)}`,
        elapsedMs,
        driverMeta: { code: 'network-error', model: this.model, endpoint: chatUrl, keyFingerprint: keyFp },
      };
    } finally {
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
    }
  }

  async readResult(handle) {
    this.calls.readResult++;
    const job = this._jobs.get(handle?.handleId);
    if (!job) {
      return { status: 'failed', message: `未知句柄 ${handle?.handleId}` };
    }
    if (job.result) return job.result;
    if (job.aborted) {
      return { status: 'failed', message: '已被中止', aborted: true, elapsedMs: Date.now() - job.handle.assignedAt };
    }
    return { status: 'running', elapsedMs: Date.now() - job.handle.assignedAt };
  }

  async abort(handle) {
    this.calls.abort++;
    const job = this._jobs.get(handle?.handleId);
    if (!job) return { ok: false, detail: '未知句柄' };
    job.aborted = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    try {
      job.controller.abort(new DOMException('aborted', 'AbortError'));
    } catch { /* ignore */ }
    if (!job.result) {
      job.result = {
        status: 'failed',
        message: '已被中止',
        aborted: true,
        elapsedMs: Date.now() - job.handle.assignedAt,
      };
    }
    return { ok: true, detail: '已中止' };
  }

  /**
   * 快聊快通道：单次轻量 chat completion，直接返回文本。
   */
  async inlineCapture({ prompt, timeoutMs } = {}) {
    const resolved = resolveEndpointUrl(this.baseUrl, 'chat/completions');
    if (!resolved.ok) return { ok: false, reason: resolved.error };
    if (!this.model) return { ok: false, reason: '未配置 model' };
    const apiKey = this.#resolveApiKey();
    const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : this.timeoutMs;
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('inline timeout', 'TimeoutError')), limit);
    try {
      const body = {
        model: this.model,
        messages: [
          ...(this.systemPrompt ? [{ role: 'system', content: this.systemPrompt }] : []),
          { role: 'user', content: String(prompt ?? '') },
        ],
      };
      if (this.temperature !== undefined) body.temperature = this.temperature;
      if (this.maxTokens !== undefined) body.max_tokens = this.maxTokens;
      const res = await this._fetch(resolved.url, {
        method: 'POST',
        headers: this.#buildHeaders(apiKey),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const reason = await readErrorMessage(res, apiKey);
        return { ok: false, elapsedMs: Date.now() - started, reason: `HTTP ${res.status}${reason ? `：${reason}` : ''}` };
      }
      const json = await res.json();
      const text = extractMessageText(json);
      return { ok: true, text, elapsedMs: Date.now() - started };
    } catch (error) {
      return {
        ok: false,
        elapsedMs: Date.now() - started,
        reason: redactSecret(error?.message ?? String(error), apiKey),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
