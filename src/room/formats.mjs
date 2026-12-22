/**
 * 会议形式注册表。
 *
 * 「形式」就是房间用哪套规则集，加上前端渲染建房表单需要的那点元数据。
 * 放在规则集旁边而不是页面里，是因为一份形式要同时被三个地方读：
 * 建房弹窗（有哪些选项、表单字段怎么变）、服务端（人数/字段校验）、接口文档。
 * 页面写 if/else 的话，以后加第四种形式要改三处，必定漏。
 */
import { roundtable } from './rulesets/roundtable.mjs';
import { direct } from './rulesets/direct.mjs';
import { quick } from './rulesets/quick.mjs';
import { werewolf } from './rulesets/werewolf.mjs';
import { defaultRegistry } from '../core/pluginRegistry.mjs';

/**
 * 字段类型只有两种：int（数字输入）与 seat（选人，渲染成下拉）。
 * label 是给人看的，hint 是补一句「这个值会影响什么」。
 */
export const ROOM_FORMATS = [
  {
    id: roundtable.id,
    name: roundtable.name,
    tagline: '有主席、有讨论轮、有人收尾',
    desc: '围着一个议题轮流说几轮，最后由一位成员写成可执行的收尾。适合要结论的难题。',
    minPlayers: roundtable.minPlayers,
    maxPlayers: roundtable.maxPlayers,
    manualSeat: true,
    chair: true,
    requiresTitle: true,
    panelCreate: true,
    fields: [
      { key: 'rounds', label: '讨论轮数', type: 'int', min: 1, max: 5, step: 1, default: 1, hint: '每人每轮发言一次' },
      { key: 'reviewRounds', label: '总结轮数', type: 'int', min: 1, max: 3, step: 1, default: 1, hint: '每轮由收尾人一人说' },
    ],
  },
  {
    id: direct.id,
    name: direct.name,
    tagline: '一人一段，说完就散',
    desc: '没有主席、不总结、不投票。按座位直接给结论，一遍说完就结束。适合快速对齐、互通信息。',
    minPlayers: direct.minPlayers,
    maxPlayers: direct.maxPlayers,
    manualSeat: true,
    chair: false,
    requiresTitle: false,
    panelCreate: true,
    fields: [
      { key: 'passes', label: '每人发言遍数', type: 'int', min: 1, max: 3, step: 1, default: 1, hint: '多遍只用来补缺口，不重述' },
    ],
  },
  {
    id: quick.id,
    name: quick.name,
    tagline: '发言走快通道，高频互聊',
    desc: '和直聊一样一人一段，但发言不建任务：直接把精简提示打进成员对话、抓回复落账，无产物文件、无机器验收。适合高频交换想法。单轮约 10–30 秒（GUI 响应下限），不是秒级。',
    minPlayers: quick.minPlayers,
    maxPlayers: quick.maxPlayers,
    manualSeat: true,
    chair: false,
    requiresTitle: false,
    panelCreate: true,
    fields: [
      { key: 'passes', label: '每人发言遍数', type: 'int', min: 1, max: 3, step: 1, default: 1, hint: '多遍只用来补缺口，不重述' },
    ],
  },
  {
    id: werewolf.id,
    name: werewolf.name,
    tagline: '6 人局，夜间私密动作',
    desc: '带身份的局：狼人、预言家、女巫、村民，天黑闭眼、天亮投票。每个席位要有独立的人来坐，面板建房暂不开放。',
    minPlayers: 6,
    maxPlayers: werewolf.maxPlayers,
    manualSeat: false,
    chair: false,
    requiresTitle: false,
    panelCreate: false,
    // 面板不能建房时，卡片上要写清楚现在从哪开——不然这个选项就是死的
    cliNote: '命令行启动：node scripts/room-live.mjs --live --ruleset werewolf --members "p1:driver,p2:driver,…"（6 个席位，每个都要独立的执行者）',
    fields: [],
  },
];

const BUILTIN_RULESET_MAP = { roundtable, direct, quick, werewolf };

/** 将内置会议规则集注册到 Core PluginRegistry（RulesetPlugin 插槽）。 */
export function registerBuiltinRulesets(registry = defaultRegistry) {
  for (const meta of ROOM_FORMATS) {
    const rs = BUILTIN_RULESET_MAP[meta.id];
    if (rs && !registry.getRuleset(meta.id)) {
      registry.registerRuleset({ id: meta.id, ruleset: rs, formatMeta: meta });
    }
  }
  return registry;
}

registerBuiltinRulesets(defaultRegistry);

export function getRoomFormat(id, registry = defaultRegistry) {
  const fromPlugin = registry?.getRuleset?.(id)?.formatMeta;
  if (fromPlugin) return fromPlugin;
  return ROOM_FORMATS.find((f) => f.id === id) ?? null;
}

export function getRulesetById(id, registry = defaultRegistry) {
  const fromPlugin = registry?.getRuleset?.(id)?.ruleset;
  if (fromPlugin) return fromPlugin;
  return BUILTIN_RULESET_MAP[id] ?? null;
}

/** 面板能直接建房的形式（狼人杀不在内：要 6 个独立席位与夜间私密动作）。 */
export function creatableFormats(registry = defaultRegistry) {
  const all = registry?.listRoomFormats?.();
  return (all?.length ? all : ROOM_FORMATS).filter((f) => f.panelCreate);
}
