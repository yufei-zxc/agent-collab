/**
 * V2 阶段 4：多 Agent 协作模式注册表（任务书第九章）
 * 仅作协议常量与校验，不引入隐式自动派活：任何模式下的求助都必须经 TaskEngine 的
 * 幂等键 / 求助层级 / 次数上限 / 环路阻断 / 人工审批门禁。
 */
export const COLLAB_MODES = Object.freeze({
  A: { id: 'A', name: '中途求助', description: '队长执行中遇到缺口，向工作台求助指定成员并等待结果后继续。' },
  B: { id: 'B', name: '聊天后派活', description: '用户与队长聊清目标后，由队长把完整任务派给成员执行。' },
  C: { id: 'C', name: '先会议再执行', description: '多成员先给独立观点与会议结论，人工确认后再生成执行任务。' },
  D: { id: 'D', name: '开发-审查-返工', description: '执行者产出后交独立审查者/测试者，不通过生成返工任务并复审。' },
});

export function isValidMode(mode) {
  return Boolean(mode && COLLAB_MODES[String(mode).toUpperCase()]);
}

export function listCollabModes() {
  return Object.values(COLLAB_MODES).map((m) => ({ ...m }));
}