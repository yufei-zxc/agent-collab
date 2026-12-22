/**
 * config schema 校验测试：未知键报错带行号、自由键表跳过、真实配置必须过。
 * 跑法：node tests/config-schema.mjs
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig, keyLocations, formatConfigErrors } from '../src/configSchema.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let fail = 0;
const ok = (cond, name) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`); }
};

const rawText = [
  '{',                                                              // 1
  '  "version": 2,',                                                // 2
  '  "bogusRoot": 1,',                                              // 3
  '  "routePolicy": { "weights": { "fit": 0.6, "bogusW": 1 } },',     // 4
  '  "drivers": [',                                                 // 5
  '    { "id": "m", "kind": "mock", "bogusDrv": true, "capabilities": { "any-cap": 0.5 } }', // 6
  '  ],',                                                           // 7
  '  "notify": { "channels": [ { "type": "json", "bogusCh": 1 } ] }', // 8
  '}',                                                              // 9
].join('\n');
const raw = JSON.parse(rawText);
const errs = validateConfig(raw, rawText);
const byPath = Object.fromEntries(errs.map((e) => [e.path, e]));

console.log('\n[1] 未知键报错与行号');
ok(errs.length === 4, `四个未知键全报（实际 ${errs.length}）`);
ok(byPath['bogusRoot']?.line === 3, 'bogusRoot 行号 3');
ok(byPath['routePolicy.weights.bogusW']?.line === 4, '嵌套 weights 未知键行号 4');
ok(byPath['drivers[0].bogusDrv']?.line === 6, '数组元素未知键行号 6');
ok(byPath['notify.channels[0].bogusCh']?.line === 8, '通道未知键行号 8');
ok(/行 3: 未知键 bogusRoot/.test(formatConfigErrors(errs)), '报错文案带行号');

console.log('\n[2] 合法结构不误报');
ok(!byPath['drivers[0].capabilities.any-cap'], 'capabilities 自由键不报');
const clean = {
  version: 2,
  sessionsRoot: '../sessions',
  routePolicy: { maxConcurrent: 1, weights: { fit: 0.6, availability: 0.25, cost: 0.15 } },
  panel: { port: 7788, host: '127.0.0.1' },
  notify: { channels: [{ type: 'json' }, { type: 'wecom', enabled: false, mentionOnApproval: [], timeoutMs: 8000 }] },
  drivers: [
    { id: 'm', kind: 'mock', enabled: false, cost: 1, latencyMs: 200, persona: 'x', capabilities: { text: 0.9 }, $comment: 'ok' },
    { id: 'c', kind: 'workbuddy-cli', cliPath: 'x', nodePath: 'y', permissionMode: 'acceptEdits', model: null, extraArgs: [], timeoutMs: 1, healthTtlMs: 1, probePrompt: 'p', env: { ANY_VAR: '1' } },
    { id: 'u', kind: 'workbuddy', endpoint: 'http://127.0.0.1:9223', selectorsPath: 's' },
    { id: 'd', kind: 'doubao', autoGrantPermission: true, selectorsPath: 's', permissionLevel: 'write' },
  ],
  $comment: 'root comment',
};
ok(validateConfig(clean, JSON.stringify(clean, null, 2)).length === 0, '全合法键集零误报（含禁用/注释/自由 env）');

console.log('\n[3] 真实配置必须过');
const realConfigPath = join(ROOT, 'config', 'collab.json');
if (existsSync(realConfigPath)) {
  const realText = readFileSync(realConfigPath, 'utf8');
  const realErrs = validateConfig(JSON.parse(realText), realText);
  ok(realErrs.length === 0, `config/collab.json 零未知键（实际 ${realErrs.length}）`);
} else {
  console.log('  - 跳过：当前仓库无 config/collab.json（脱敏发布库）');
}

console.log('\n[4] keyLocations 路径与行号');
const loc = keyLocations(rawText);
ok(loc.get('drivers[0].id') === 6, 'drivers[0].id 行 6');
ok(loc.get('version') === 2, '根键 version 行 2');
ok(loc.get('routePolicy.weights.fit') === 4, '深层键行 4');

console.log(`\n${'='.repeat(50)}`);
if (fail) { console.log(`失败 ${fail} 项 / 通过 ${pass} 项`); process.exit(1); }
console.log(`全部通过：${pass} 项`);