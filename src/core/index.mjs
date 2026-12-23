/**
 * agent-collab 轻量微核（Core）统一出口：
 *  - EventBus        ：进程内统一事件通信总线
 *  - PluginRegistry  ：4 类最小插件插槽（driver / ruleset / notify / verifier）
 *  - AgentCard / AgentDirectory ：只读身份工牌与自动发现（与实际执行权限严格分离）
 */
export { EventBus } from './eventBus.mjs';
export { PluginRegistry, PluginRegistryError, PLUGIN_SLOTS, defaultRegistry } from './pluginRegistry.mjs';
export {
  AGENT_CARD_SCHEMA_VERSION,
  FORBIDDEN_CARD_FIELDS,
  sanitizeAgentCard,
  buildAgentCardFromDriver,
  discoverLocalAgentCards,
  fetchRemoteAgentCard,
  AgentDirectory,
} from './agentCard.mjs';
export { LOCK_STATE, ResourceLockManager, resolveResourceKey, resolveAutoOutputPath, invokeAgent } from './invoke.mjs';
