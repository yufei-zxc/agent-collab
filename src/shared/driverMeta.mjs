/**
 * 成员元数据共享定义 —— 统一 GUI 类型集合与默认展示名，避免多处硬编码分叉。
 */

/** 占用真人桌面的 GUI 附着成员 kind 集合。workbuddy-cli / mock 不占桌面。 */
export const GUI_KINDS = new Set(['doubao', 'workbuddy', 'qwenwork', 'dsh']);

/** 成员默认中文展示名（工牌未覆盖时的静态兜底；未知 id 原样返回）。 */
export const DRIVER_LABELS = {
  doubao: '豆包',
  'workbuddy-ui': 'WorkBuddy',
  'qwenwork-ui': '千问办公',
  dsh: 'DSH',
  manual: '本人',
  'mock-planner': 'x1',
  'mock-writer': 'x2',
};

/** 判断成员是否属于 GUI 桌面池。显式 pool 优先，其次按 GUI_KINDS 判断。 */
export function isGuiDriver(driver) {
  if (!driver) return false;
  if (driver.pool === 'gui') return true;
  if (driver.pool === 'cli') return false;
  return GUI_KINDS.has(driver.kind);
}

/** 取成员展示名：优先工牌/驱动自带 displayName/name，其次静态映射，最后原样返回 id。 */
export function driverLabel(driverId, meta = null) {
  const custom = meta?.name ?? meta?.displayName;
  if (typeof custom === 'string' && custom.trim()) return custom.trim();
  return DRIVER_LABELS[driverId] ?? driverId ?? '未知成员';
}
