/**
 * 验收器 —— 机器校验产物，不信「我做好了」这类口头回报。
 *
 * 判据全部来自任务自带的 acceptance，不给执行成员留解释空间。
 * 每条检查独立记录，失败时能直接看出是「没产出」「产出太短」还是「内容不符」。
 */
import { statSync, readFileSync, existsSync } from 'node:fs';
import { defaultRegistry } from '../core/pluginRegistry.mjs';

/**
 * @param {object} task normalizeTask 的产物
 * @param {{registry?: import('../core/pluginRegistry.mjs').PluginRegistry}} [opts]
 * @returns {{ok: boolean, checks: Array<{name: string, ok: boolean, detail: string}>}}
 */
export function verify(task, opts = {}) {
  const checks = [];
  const push = (name, ok, detail) => checks.push({ name, ok, detail });
  const acc = task.acceptance ?? {};
  const path = task.outputPath;

  if (!existsSync(path)) {
    push('产物存在', false, `未找到 ${path}`);
    return { ok: false, checks, blocked: false, blockedReason: null, reportMissing: false, verdict: '产物不存在' };
  }

  let stat;
  try {
    stat = statSync(path);
  } catch (error) {
    push('产物可读', false, `stat 失败：${error.message}`);
    return { ok: false, checks, blocked: false, blockedReason: null, reportMissing: false, verdict: '产物不可读' };
  }
  if (!stat.isFile()) {
    push('产物是文件', false, `${path} 不是普通文件`);
    return { ok: false, checks, blocked: false, blockedReason: null, reportMissing: false, verdict: '产物类型不符' };
  }
  push('产物存在', true, `${stat.size} 字节`);

  const minBytes = Number.isFinite(acc.minBytes) ? acc.minBytes : 1;
  push('体积达标', stat.size >= minBytes, `${stat.size} >= ${minBytes} 字节`);

  let text = '';
  try {
    text = readFileSync(path, acc.encoding ?? 'utf8');
  } catch (error) {
    push('内容可解码', false, `${acc.encoding ?? 'utf8'} 解码失败：${error.message}`);
    return { ok: false, checks, blocked: false, blockedReason: null, reportMissing: false, verdict: '内容不可解码' };
  }

  for (const needle of acc.mustContain ?? []) {
    push(`包含「${truncate(needle)}」`, text.includes(needle),
      text.includes(needle) ? '已命中' : '未命中');
  }

  for (const pattern of acc.mustMatch ?? []) {
    let ok = false;
    let detail = '';
    try {
      ok = new RegExp(pattern, 'm').test(text);
      detail = ok ? `匹配 /${pattern}/` : `不匹配 /${pattern}/`;
    } catch (error) {
      detail = `正则非法：${error.message}`;
    }
    push(`匹配 /${truncate(pattern)}/`, ok, detail);
  }

  for (const needle of acc.mustNotContain ?? []) {
    const hit = text.includes(needle);
    push(`不含「${truncate(needle)}」`, !hit, hit ? '出现了禁止内容' : '未出现');
  }

  const requiredKeys = acc.requiredKeys ?? [];
  if (requiredKeys.length) {
    try {
      const parsed = JSON.parse(text);
      for (const key of requiredKeys) {
        push(`JSON 键 ${key}`, Object.hasOwn(parsed, key),
          Object.hasOwn(parsed, key) ? '存在' : '缺失');
      }
    } catch (error) {
      push('JSON 可解析', false, error.message);
    }
  }

  // 可选 VerifierPlugin 插槽扩展：仅在任务 acceptance.verifiers 显式声明时执行，故障隔离
  const registry = opts.registry ?? defaultRegistry;
  const pluginIds = Array.isArray(acc.verifiers) ? acc.verifiers : [];
  for (const vid of pluginIds) {
    const plugin = registry?.getVerifier?.(String(vid));
    if (!plugin) {
      push(`扩展校验器 ${vid}`, false, `未注册的校验器插件：${vid}`);
      continue;
    }
    try {
      const extra = plugin.verify(task, { text, path, baseChecks: checks.slice() });
      for (const item of (Array.isArray(extra) ? extra : [])) {
        if (item && typeof item.name === 'string') {
          push(item.name, Boolean(item.ok), String(item.detail ?? ''));
        }
      }
    } catch (error) {
      push(`扩展校验器 ${vid}`, false, `插件异常：${error?.message ?? String(error)}`);
    }
  }

  const ok = checks.every((c) => c.ok);
  const failed = checks.filter((c) => !c.ok).map((c) => c.name);

  // 以下两项是「回报轨道」，刻意不进 checks —— 进了就会改变 ok，等于偷偷动了验收判定。
  const blocked = detectBlocked(text);
  const reportMissing = !hasReportSection(text);

  return {
    ok,
    checks,
    verdict: ok ? '验收通过' : `验收不通过：${failed.join('、')}`,
    blocked: blocked.blocked,
    blockedReason: blocked.reason,
    reportMissing,
  };
}

/**
 * BLOCKED 声明：成员主动说「我卡住了」。
 * 大小写不敏感，允许行首空白。原因取冒号后那行的原文；
 * 冒号后为空时取下一非空行；都没有则给一句兜底，避免 reason 为空看不出所以然。
 */
export const BLOCKED_RE = /^[ \t]*BLOCKED:[ \t]*(.*)$/im;

export function detectBlocked(text) {
  if (typeof text !== 'string' || !text) return { blocked: false, reason: null };
  const m = BLOCKED_RE.exec(text);
  if (!m) return { blocked: false, reason: null };
  let reason = (m[1] ?? '').trim();
  if (!reason) {
    const after = text.slice(m.index + m[0].length).split(/\r?\n/);
    reason = (after.find((l) => l.trim()) ?? '').trim();
  }
  return { blocked: true, reason: reason || '成员声明阻塞（未写原因）' };
}

/** 产物是否带「## 回报」一节。缺失只记 warning，不影响验收。 */
export const REPORT_SECTION_RE = /^[ \t]*#{1,6}[ \t]*回报[ \t]*$/m;

export function hasReportSection(text) {
  return typeof text === 'string' && REPORT_SECTION_RE.test(text);
}

function truncate(s, n = 24) {
  const str = String(s);
  return str.length > n ? str.slice(0, n) + '…' : str;
}
