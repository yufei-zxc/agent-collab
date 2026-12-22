/**
 * 配置 schema 校验 —— 未知键直接报错带行号（借鉴 Tokonomy policy.yaml 的纪律）。
 *
 * 只校验「键白名单 + 结构」，不校验值域（值域归各 driver 自己兜底）。
 * capabilities / env 是自由键表（能力名、环境变量名不可枚举），内部跳过。
 * 测试接缝（connect / spawn / kill）是函数值，JSON 里不可能合法出现，故不入白名单。
 *
 * 行号来自对原始文本的轻量扫描（keyLocations），不引第三方 JSON parser。
 */

const DRIVER_KEYS = [
  '$comment', 'id', 'kind', 'enabled', 'cost', 'capabilities', 'permissionLevel',
  'latencyMs', 'faultMode', 'persona',                 // mock
  'selectorsPath', 'autoGrantPermission', 'endpoint',  // doubao / workbuddy-ui
  'cliPath', 'nodePath', 'permissionMode', 'model', 'extraArgs', 'timeoutMs',
  'healthTtlMs', 'probePrompt', 'env',                  // workbuddy-cli
  'baseUrl', 'apiKey', 'apiKeyEnv', 'healthTimeoutMs',  // openai-compatible
  'systemPrompt', 'temperature', 'maxTokens', 'headers',
];

const SCHEMA = {
  _keys: ['$comment', 'version', 'sessionsRoot', 'routePolicy', 'scheduler', 'panel', 'notify', 'drivers'],
  routePolicy: {
    _keys: ['$comment', 'maxConcurrent', 'weights'],
    weights: { _keys: ['fit', 'availability', 'cost'] },
  },
  // 调度：parallel=false 时逐条串行；cliMax/guiMax 是分池并发上限
  scheduler: { _keys: ['$comment', 'parallel', 'cliMax', 'guiMax'] },
  panel: { _keys: ['$comment', 'port', 'host', 'enabled'] },
  notify: {
    _keys: ['$comment', 'channels'],
    channels: { _arr: { _keys: ['$comment', 'type', 'enabled', 'path', 'mentionOnApproval', 'timeoutMs', 'cliPath', 'chatId', 'userId', 'approverOpenIds', 'pollIntervalMs', 'configDir'] } },
  },
  drivers: {
    _arr: {
      _keys: DRIVER_KEYS,
      capabilities: { _free: true },
      env: { _free: true },
      headers: { _free: true },
    },
  },
};

/**
 * 扫描原始 JSON 文本，记录每个键路径首次出现的行号（1 起）。
 * 路径形如 `routePolicy.weights.fit`、`drivers[0].id`。
 * @param {string} raw
 * @returns {Map<string, number>}
 */
export function keyLocations(raw) {
  const loc = new Map();
  const stack = []; // {kind:'obj'|'arr', path, idx, pendingKey}
  let i = 0;
  let line = 1;
  const top = () => stack[stack.length - 1];
  const childPath = (c) => (c.kind === 'obj'
    ? (c.path ? `${c.path}.${c.pendingKey}` : c.pendingKey)
    : `${c.path}[${c.idx}]`);

  while (i < raw.length) {
    const c = raw[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === '"') {
      const startLine = line;
      let j = i + 1;
      let out = '';
      while (j < raw.length) {
        const ch = raw[j];
        if (ch === '\\') { out += raw[j + 1] ?? ''; j += 2; continue; }
        if (ch === '"') break;
        if (ch === '\n') line++;
        out += ch;
        j++;
      }
      //  lookahead：字符串后跟冒号才是键
      let k = j + 1;
      while (k < raw.length && /\s/.test(raw[k])) { if (raw[k] === '\n') line++; k++; }
      const t = top();
      if (raw[k] === ':' && t && t.kind === 'obj') {
        const path = t.path ? `${t.path}.${out}` : out;
        if (!loc.has(path)) loc.set(path, startLine);
        t.pendingKey = out;
      }
      i = j + 1;
      continue;
    }
    if (c === '{' || c === '[') {
      const t = top();
      stack.push({ kind: c === '{' ? 'obj' : 'arr', path: t ? childPath(t) : '', idx: 0, pendingKey: null });
      if (t && t.kind === 'obj') t.pendingKey = null;
      i++;
      continue;
    }
    if (c === '}' || c === ']') { stack.pop(); i++; continue; }
    if (c === ',') { const t = top(); if (t && t.kind === 'arr') t.idx++; i++; continue; }
    i++;
  }
  return loc;
}

/**
 * 校验配置对象，返回未知键错误列表（不抛异常，调用方决定怎么报）。
 * @param {object} raw 已 JSON.parse 的配置
 * @param {string} [rawText] 原始文本，用于行号
 * @returns {Array<{path: string, line: number|null, message: string}>}
 */
export function validateConfig(raw, rawText = '') {
  const loc = rawText ? keyLocations(rawText) : new Map();
  const errors = [];
  const walk = (node, schema, path) => {
    if (!schema || schema._free) return;
    if (Array.isArray(node)) {
      if (schema._arr) node.forEach((el, i) => walk(el, schema._arr, `${path}[${i}]`));
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const key of Object.keys(node)) {
      const p = path ? `${path}.${key}` : key;
      if (!schema._keys.includes(key)) {
        errors.push({ path: p, line: loc.get(p) ?? null, message: '未知键' });
        continue;
      }
      walk(node[key], schema[key], p);
    }
  };
  walk(raw, SCHEMA, '');
  return errors;
}

/** 报错文案：带行号，一次列全。 */
export function formatConfigErrors(errors) {
  return errors.map((e) => `  行 ${e.line ?? '?'}: 未知键 ${e.path}`).join('\n');
}