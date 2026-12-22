/**
 * debateBridge —— 复用 dsh-debate 的 core 跑一场讨论，拿回终稿。
 *
 * 原则：**不重写任何编排逻辑**。这里只做三件事：
 *   1. 用 createRequire 加载插件内置的 dist（CJS）；
 *   2. 组装 config（mock=true，无需任何密钥）；
 *   3. 依次调 start / runUntilConverged / status / getPlan，把结果投影成纯数据。
 *
 * core 的 workspace 指向 agent-collab 自己的 sessions 目录，因此会话落盘自包含，
 * 不会污染 dsh-debate 插件目录，也不依赖任何带时间戳的工作区。
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { homedir } from 'node:os';

const require = createRequire(import.meta.url);

/** 默认指向本机已注册的 dsh-debate 插件；换机器用环境变量 DSH_DEBATE_PLUGIN 覆盖。 */
export const DEFAULT_DEBATE_PLUGIN =
  process.env.DSH_DEBATE_PLUGIN ?? join(homedir(), '.dsh', 'plugins-src', 'dsh-debate');

let _core = null;
let _pluginRoot = null;

/**
 * 懒加载 core。返回 {core, TEAM_TEMPLATES, buildDiscussionOverrides}。
 * @param {string} [pluginRoot]
 */
export function loadDebateCore(pluginRoot = DEFAULT_DEBATE_PLUGIN) {
  if (_core && _pluginRoot === pluginRoot) return _core;
  const barrel = require(join(pluginRoot, 'dist', 'index.js'));
  const templates = require(join(pluginRoot, 'dist', 'core', 'templates.js'));
  const team = require(join(pluginRoot, 'dist', 'core', 'team.js'));
  _pluginRoot = pluginRoot;
  _core = {
    core: barrel,
    TEAM_TEMPLATES: templates.TEAM_TEMPLATES,
    findTemplate: templates.findTemplate,
    buildDiscussionOverrides: team.buildDiscussionOverrides,
  };
  return _core;
}

/** 列出内置讨论模板（供上层展示/选择）。 */
export function listTemplates(pluginRoot) {
  const { TEAM_TEMPLATES } = loadDebateCore(pluginRoot);
  return TEAM_TEMPLATES.map((t) => ({
    id: t.id,
    name: t.name,
    summary: t.summary,
    members: t.members.map((m) => ({ name: m.name, persona: m.persona, model: m.model ?? null })),
  }));
}

/**
 * 内置 mock 讨论（仅 core 缺失时的退化路径）。
 * 终稿是占位清单，供 planToTasks 解析；transcript 单轮、明确标注来源。
 */
function builtinMockDiscussion(opts) {
  const objective = opts.objective ?? '(未给目标)';
  const plan = [
    '# 讨论终稿（内置 mock 退化：dsh-debate core 不可用）',
    '',
    `- [ ] 整理「${objective}」的方案要点清单`,
    `- [ ] 列出「${objective}」的风险与短板`,
  ].join('\n');
  return {
    ok: true,
    sessionId: `builtin-mock-${Date.now()}`,
    rounds: 1,
    decision: { category: 'converged' },
    stopReason: 'builtin-mock',
    plan,
    planVersion: 1,
    transcript: [{
      role: 'moderator', speakerId: 'builtin-mock', act: 'summary', verdict: 'converged',
      excerpt: '内置 mock 退化：core 不可用，直接生成占位终稿，非真实模型讨论。',
    }],
    members: [],
    fallback: 'builtin-mock',
  };
}

/**
 * 跑一场讨论（默认 mock，无需密钥）。
 *
 * @param {object} opts
 * @param {string} opts.objective 讨论目标
 * @param {string} [opts.templateId] 内置模板 id
 * @param {Array} [opts.members] 自定义成员（给了就忽略 templateId）
 * @param {number} [opts.maxRounds]
 * @param {string} opts.workspace agent-collab 的会话根目录
 * @param {string} [opts.pluginRoot]
 * @returns {Promise<{ok: boolean, sessionId?: string, rounds?: number, decision?: object,
 *   plan?: string, transcript?: Array, error?: string}>}
 */
export async function runDiscussion(opts) {
  let coreBundle;
  try {
    coreBundle = loadDebateCore(opts.pluginRoot);
  } catch (error) {
    // 单文件分发到没装 dsh-debate 的机器：core 缺失时退化为内置 mock 终稿，
    // 明确标注 fallback，不假装是真讨论。allowBuiltinMock:false 可关闭退化。
    if (opts.allowBuiltinMock === false) {
      return { ok: false, error: `dsh-debate core 不可用：${error.message}` };
    }
    return builtinMockDiscussion(opts);
  }
  const { core, buildDiscussionOverrides } = coreBundle;
  const pluginRoot = opts.pluginRoot ?? DEFAULT_DEBATE_PLUGIN;
  const configPath = join(pluginRoot, 'config', 'default.config.json');

  const base = core.loadConfig({ cwd: pluginRoot, configPath });
  if (base.code !== 0 || !base.data) {
    return { ok: false, error: `读取基础配置失败：${base.message ?? base.code}` };
  }

  const overrides = {
    objective: opts.objective,
    workspace: opts.workspace,
    mock: true, // P1 全链路不依赖任何真实密钥
  };
  if (opts.maxRounds !== undefined) overrides.maxRounds = opts.maxRounds;

  const discussion = buildDiscussionOverrides(
    { templateId: opts.templateId, members: opts.members, maxRounds: opts.maxRounds },
    base.data,
  );
  if (discussion.error) return { ok: false, error: discussion.error };
  Object.assign(overrides, discussion.overrides);

  const loaded = core.loadConfig({ cwd: pluginRoot, configPath, overrides });
  if (loaded.code !== 0 || !loaded.data) {
    return { ok: false, error: `组装会话配置失败：${loaded.message ?? loaded.code}` };
  }

  const orchestrator = new core.DebateOrchestrator({ workspace: opts.workspace });
  const started = await orchestrator.start(loaded.data);
  if (started.code !== 0 || !started.data) {
    return { ok: false, error: `创建会话失败：${started.message ?? started.code}` };
  }
  const sessionId = started.data.sessionId;

  const run = await orchestrator.runUntilConverged({ sessionId });
  const state = orchestrator.status(sessionId);
  const plan = orchestrator.getPlan(sessionId);

  return {
    ok: run.code === 0,
    sessionId,
    rounds: state.data?.currentRound ?? null,
    decision: state.data?.lastDecision ?? null,
    stopReason: state.data?.stopReason ?? null,
    plan: plan.data?.content ?? '',
    planVersion: plan.data?.version ?? null,
    transcript: (state.data?.transcript ?? []).map((a) => ({
      role: a.role,
      speakerId: a.speakerId,
      act: a.act,
      verdict: a.verdict,
      excerpt: String(a.content ?? '').slice(0, 300),
    })),
    members: (loaded.data.members ?? []).map((m) => ({ id: m.id, name: m.name, moderator: Boolean(m.moderator) })),
    error: run.code === 0 ? undefined : (run.message ?? `运行返回 ${run.code}`),
  };
}
