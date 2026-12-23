/**
 * 会议厅统一导出。
 *
 * 引擎、规则集、runner、持久化都在这里收口，外部只从这里 import，
 * 避免调用方直接依赖内部文件路径。
 */
export {
  EVENT_TYPES,
  RoomEventError,
  makeEvent,
  isVisibleTo,
  assertReplayable,
} from './events.mjs';

export {
  RoomEngineError,
  emptyState,
  createRoom,
  submitAction,
  replay,
  viewFor,
} from './engine.mjs';

export { buildPrompt, parseAction, lastActionObject } from './prompt.mjs';
export { RoomStore } from './store.mjs';
export { RoomRunner, ScriptedAgent, FunctionAgent } from './runner.mjs';
export { roundtable } from './rulesets/roundtable.mjs';
export { direct } from './rulesets/direct.mjs';
export { quick } from './rulesets/quick.mjs';
export { werewolf } from './rulesets/werewolf.mjs';
export { ROOM_FORMATS, getRoomFormat, creatableFormats } from './formats.mjs';
export {
  WorkbenchHttpClient,
  WorkbenchError,
  DEFAULT_BASE_URL,
  DEFAULT_TURN_TIMEOUT_MS,
  GUI_BUSY_RETRY_MS,
  JOB_POLL_MS,
} from './workbenchClient.mjs';
export { WorkbenchTaskAgent, JsonlTurnLedger } from './taskAgent.mjs';
export { InvokeRoomAgent } from './invokeAgent.mjs';
export { QuickAgent } from './quickAgent.mjs';
export { resolveRoomConversation } from './conversationResolve.mjs';
export { ManualAgent } from './manualAgent.mjs';
export { parseMembers, makeRoomId, buildParticipants, DEFAULT_MAX_STEPS, MANUAL_DRIVER_IDS, MANUAL_FORMAT_IDS, isManualDriver } from './liveConfig.mjs';

export const RULESETS = {
  roundtable: null,
  direct: null,
  quick: null,
  werewolf: null,
};

import { roundtable as _roundtable } from './rulesets/roundtable.mjs';
import { direct as _direct } from './rulesets/direct.mjs';
import { quick as _quick } from './rulesets/quick.mjs';
import { werewolf as _werewolf } from './rulesets/werewolf.mjs';
RULESETS.roundtable = _roundtable;
RULESETS.direct = _direct;
RULESETS.quick = _quick;
RULESETS.werewolf = _werewolf;

/**
 * 可复现的伪随机数（mulberry32）。
 * 引擎不碰 Math.random，所以同一 seed 必须得到同一局——
 * 否则「回放两次状态一致」这条验收就无从谈起。
 */
export function seededRandom(seed) {
  let a = Number(seed) >>> 0;
  return function random() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
