/**
 * 快聊规则集：高频交换想法的轻量会。
 *
 * 引擎逻辑与直聊完全一致（按座位一人一段、passes 遍后散），差别只在两处：
 *  - 派单走 inline-capture 快通道（发言不建 workbench 任务、无产物文件、无机器验收），
 *    由 server 按形式选 QuickAgent 实现，规则集本身不感知通道；
 *  - 提示词更短：每人每轮 1–3 句、只给增量判断，不复述。
 *
 * 复用 direct 的 create/rehydrate/apply/validate/checkEnd/advance，避免两套轮转逻辑漂移。
 * 只覆盖身份 branding、rulesetId、结束原因与精简规则文案。
 */
import { direct, resolvePasses } from './direct.mjs';

const QUICK_SPEAK_HINT_CHARS = 120;

export const quick = {
  ...direct,
  id: 'quick',
  name: '快聊',
  lightPrompt: true,

  create(args) {
    const { events } = direct.create(args);
    // 把 room.created 里的 rulesetId 改成 quick（direct.create 写死 direct）
    return {
      events: events.map((e) => (e.type === 'room.created'
        ? { ...e, payload: { ...e.payload, rulesetId: 'quick', config: { ...e.payload.config, speakHintChars: QUICK_SPEAK_HINT_CHARS } } }
        : e)),
    };
  },

  checkEnd(state) {
    const end = direct.checkEnd(state);
    return end.over ? { ...end, reason: 'quickComplete' } : end;
  },

  phaseName(phase) {
    return { talk: '快聊发言', 'talk.end': '本遍结束' }[phase] ?? phase;
  },

  lightRule(view) {
    const passes = resolvePasses(view?.room?.config ?? { passes: 1 });
    const base = `快聊：按座位一人一段，1–3 句只给增量判断，不复述、不客套，约 ${QUICK_SPEAK_HINT_CHARS} 字。`;
    return passes > 1 ? `${base}共 ${passes} 遍，这是第 ${view?.room?.round ?? 1} 遍。` : base;
  },

  publicBrief(view) {
    const passes = resolvePasses(view?.room?.config ?? { passes: 1 });
    const lines = [
      `快聊：按座位一人一段，每人 1–3 句；不投票、不总结。控制在 ${QUICK_SPEAK_HINT_CHARS} 字左右。`,
      '先给判断，再给一句关键理由；只补增量，不复述别人、不客套；要反驳就点明反驳哪一点。',
    ];
    if (passes > 1) lines.push(`共 ${passes} 遍，这是第 ${view?.room?.round ?? 1} 遍，只补缺口。`);
    return lines.join('\n');
  },

  turnBrief() {
    return [
      '说 1–3 句（会直接公开）：结论一句 + 最多一条理由；要反驳就点明是哪一句。',
      '形状：{"action":"speak","content":"你的发言"}',
    ].join('\n');
  },
};