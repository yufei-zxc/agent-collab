/**
 * driver 公共小工具 —— 从 DoubaoDriver 里抽出来的纯函数，供各 driver 复用。
 *
 * 抽出来的原因：这些是「怎么把任务翻译成自然语言指令」「怎么判断产物」「怎么判断在干活」，
 * 与具体客户端无关。放在此处可以让新 driver 不必抄一遍。
 * 豆包那份（DoubaoDriver.mjs 内联版本）暂不动：它是 P0 时期验证过的，等 WorkBuddy driver
 * 稳定后再统一，避免同一批改动同时动两个已测文件。
 */
import { existsSync, statSync } from 'node:fs';

/** 把任务翻译成客户端能照做的指令：产物路径与验收条件必须写死，减少歧义。 */
export function buildPrompt(task) {
  const lines = [
    task.brief,
    '',
    '【产物要求】',
    `- 必须把结果写入这个绝对路径：${task.outputPath}`,
    '- 不要只回复文字说明，必须真实创建该文件',
    '- 完成后不需要额外的解释，文件内容要可直接使用',
  ];
  const acc = task.acceptance ?? {};
  if (acc.minBytes > 1) lines.push(`- 文件不少于 ${acc.minBytes} 字节`);
  if (acc.mustContain?.length) lines.push(`- 内容需包含：${acc.mustContain.join('、')}`);
  if (acc.mustMatch) lines.push(`- 内容需匹配正则：${acc.mustMatch}`);
  lines.push(...REPORT_PROMPT_LINES);
  return lines.join('\n');
}

/**
 * 回报约定 —— 追加在所有 brief 末尾。
 *
 * 为什么：GUI 成员干完只往会话目录丢产物，没有任何主动汇报轨道。
 * 成功看不出结论，卡住只能整体失败，分不清「它不确定」还是「它做坏了」。
 *  - 「## 回报」给人一个固定的落脚点；缺了只记 warning，不影响验收判定。
 *  - 「BLOCKED:」给成员一个说「我卡住了」的正规出口，被判为阻塞而非失败。
 */
export const REPORT_PROMPT_LINES = [
  '',
  '【回报要求】',
  '- 产物最后加一节 `## 回报`，里面两行：`结论：<一句话>` 和 `遗留：<没有就写 无>`',
  '- 如果你不确定或做不下去，在产物里写一行 `BLOCKED: <卡住的原因>`，不要硬凑一个结果',
];

/** 产物检查：存在 + 是文件 + 大小。不读内容，内容由 verifier 判定。 */
export function inspectArtifact(path) {
  if (!path || !existsSync(path)) return { exists: false, size: 0 };
  try {
    const st = statSync(path);
    return { exists: st.isFile(), size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false, size: 0 };
  }
}

/** 页面文案里是否出现「正在干活」的标记。 */
export function isWorking(text, markers = []) {
  if (!text) return false;
  return markers.some((m) => m && text.includes(m));
}

/** 页面文案里是否出现「已结束」的标记（用于压过误判的 working）。 */
export function isDone(text, markers = []) {
  if (!text) return false;
  return markers.some((m) => m && text.includes(m));
}

/** 读选择器文件并做最小校验，返回 { sel, calibrated }。 */
export function checkSelectors(sel) {
  const missing = [];
  if (sel?._status !== 'calibrated') missing.push('_status 不是 calibrated');
  if (!sel?.ui?.composer) missing.push('ui.composer 为空');
  // 有的客户端空输入时发送按钮不在 DOM 里，只能按键提交，因此二者满足其一即可
  if (!sel?.ui?.sendButton && !sel?.ui?.sendKey) missing.push('ui.sendButton 与 ui.sendKey 至少填一个');
  if (!sel?.endpoint) missing.push('endpoint 为空');
  return { ok: missing.length === 0, missing };
}
