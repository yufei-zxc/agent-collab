/**
 * 内嵌资产回退 —— 单文件分发用。
 *
 * 打包时 scripts/build-single.mjs 把默认配置 / 选择器 / 面板页注入
 * globalThis.__COLLAB_ASSETS__；运行时**优先读磁盘**（校准、改配置立即生效），
 * 读不到才回退内嵌副本。源码模式下这张表是空的，行为与从前完全一致。
 *
 * 键名约定：'config/collab.json'、'doubao-selectors.json'、
 * 'workbuddy-selectors.json'、'panel/index.html'。
 */
import { readFileSync } from 'node:fs';

/** 取内嵌资产原文（字符串）；没有则 null。 */
export function embeddedAsset(name) {
  const v = globalThis.__COLLAB_ASSETS__?.[name];
  return typeof v === 'string' ? v : null;
}

/** 读文本资产：磁盘优先，缺失回退内嵌；两者都没有时抛原始错误。 */
export function readTextAsset(path, name) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    const emb = embeddedAsset(name);
    if (emb != null) return emb;
    throw error;
  }
}