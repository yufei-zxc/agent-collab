/**
 * 消息渲染：哨兵与各通道共用。
 *
 * 一条私信要能让人不打开电脑就做决定：先说发生了什么，再说能回什么词，最后说去哪儿看。
 */
export const ASK_OPTIONS = {
  approve: ['批准', '驳回'],
  rerun: ['重跑', '放弃'],
  reject: ['打回'],
  notify: ['知道了'],
};

/** 300 字内的正文。 */
export function renderText(m) {
  if (!m || typeof m !== 'object') return '';
  const opts = (m.options?.length ? m.options : ASK_OPTIONS.notify).join(' / ');
  const lines = [
    m.headline ?? m.step ?? '工作台有动静',
    `回什么：${opts}`,
    m.howToAct ?? '',
  ].filter(Boolean);
  const text = lines.join('\n');
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}
