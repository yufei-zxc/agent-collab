/**
 * V3.0 P2-10：事件信封统一（只追加字段，不改写历史 JSONL）。
 * 各管理器继续写自己的 JSONL；每条事件带上可关联字段，按 traceId 串起任务/求助/编队/子任务。
 */
import { randomUUID } from 'node:crypto';

export const EVENT_PAYLOAD_VERSION = 1;

/**
 * 给旧审计事件追加统一信封字段，同时保留原有 action/at 等字段以兼容旧读取方。
 * @param {string} eventType
 * @param {object} fields
 */
export function makeEventEnvelope(eventType, fields = {}) {
  const timestamp = fields.timestamp ?? fields.at ?? new Date().toISOString();
  const taskId = fields.taskId ?? fields.parentTaskId ?? null;
  const traceId = fields.traceId ?? fields.parentTaskId ?? fields.rootTaskId ?? taskId ?? null;
  let aggregateType = fields.aggregateType ?? null;
  let aggregateId = fields.aggregateId ?? null;
  if (!aggregateType || !aggregateId) {
    if (fields.taskId) { aggregateType = aggregateType ?? 'task'; aggregateId = aggregateId ?? fields.taskId; }
    else if (fields.subtaskId) { aggregateType = aggregateType ?? 'dynamic_subtask'; aggregateId = aggregateId ?? fields.subtaskId; }
    else if (fields.formationId) { aggregateType = aggregateType ?? 'dynamic_formation'; aggregateId = aggregateId ?? fields.formationId; }
    else if (fields.requestId) { aggregateType = aggregateType ?? 'help_request'; aggregateId = aggregateId ?? fields.requestId; }
    else if (fields.invitationId) { aggregateType = aggregateType ?? 'invitation'; aggregateId = aggregateId ?? fields.invitationId; }
  }
  return {
    ...fields,
    eventId: fields.eventId ?? `evt-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
    traceId,
    taskId,
    attemptId: fields.attemptId ?? null,
    aggregateType,
    aggregateId,
    eventType: eventType ?? fields.eventType ?? fields.action ?? 'event',
    actor: fields.actor ?? fields.by ?? fields.requesterId ?? 'system',
    timestamp,
    payloadVersion: fields.payloadVersion ?? EVENT_PAYLOAD_VERSION,
    at: fields.at ?? timestamp,
  };
}