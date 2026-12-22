/**
 * V2 阶段 2：formation-snapshot —— 单次任务配置快照（与长期模板彻底分离）
 *
 * 落盘：
 *   sessions/{sessionId}/formation.json          当前任务使用的编队快照（独立副本，已固化角色职责/权限/成员当时状态）
 *   sessions/{sessionId}/formation-history.json  快照变更历史（换人/换职位/换模板时必须生成新版本并在此留痕）
 *
 * 约定：修改 config/teams.json 的模板不会改动任何已有快照 —— 快照里角色与成员信息是深拷贝。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

const SESSION_ID_PATTERN = /^[\p{L}\p{N}_-]{1,80}$/u;

export class SnapshotError extends Error {
  constructor(message, { status = 400, field = null } = {}) {
    super(message);
    this.name = 'SnapshotError';
    this.status = status;
    this.field = field;
  }
}

const clone = (v) => JSON.parse(JSON.stringify(v));
const MAX_HISTORY = 50;
/** 快照结构版本：v2 增加 schemaVersion / metadata；旧快照缺少字段仍按 v1 兼容读取 */
export const SNAPSHOT_SCHEMA_VERSION = 2;

function sessionDirOf(sessionsRoot, sessionId) {
  const id = String(sessionId ?? '').trim();
  if (!SESSION_ID_PATTERN.test(id)) throw new SnapshotError('非法会话 id（只允许字母/数字/中文/_-，1–80 位）', { field: 'sessionId' });
  const root = resolve(sessionsRoot);
  const dir = resolve(root, id);
  if (dir !== root && !dir.startsWith(root + sep)) throw new SnapshotError('会话路径越界', { field: 'sessionId' });
  return dir;
}

function writeJsonAtomic(file, data) {
  mkdirSync(resolve(file, '..'), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, file);
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** 把模板 + 当前职位/成员固化成独立快照对象（纯函数，便于测试） */
export function buildFormationSnapshot({ team, roles = [], agents = [], label = '', reason = 'created', revision = 1, previous = null, metadata = {} }) {
  const roleMap = new Map((roles ?? []).map((r) => [r.id, r]));
  const agentMap = new Map((agents ?? []).map((a) => [a.id, a]));
  const slots = (team?.slots ?? []).map((slot) => {
    const baseRole = roleMap.get(slot.roleId) ?? null;
    const roleSnap = baseRole
      ? {
          id: baseRole.id, name: baseRole.name, description: baseRole.description ?? '',
          responsibilities: slot.roleOverrides?.responsibilities || baseRole.responsibilities || '',
          whenToUse: slot.roleOverrides?.whenToUse || baseRole.whenToUse || '',
          whenNotToUse: slot.roleOverrides?.whenNotToUse || baseRole.whenNotToUse || '',
          requiredCapabilities: [...(baseRole.requiredCapabilities ?? [])],
          forbiddenActions: [...(baseRole.forbiddenActions ?? [])],
          permissions: { ...(baseRole.permissions ?? {}) },
          preset: Boolean(baseRole.preset),
        }
      : { id: slot.roleId, name: slot.roleId, missing: true, permissions: {}, requiredCapabilities: [], forbiddenActions: [] };
    const agent = slot.memberId ? agentMap.get(slot.memberId) ?? null : null;
    const memberSnap = slot.memberId
      ? {
          id: slot.memberId,
          name: agent?.name ?? slot.memberId,
          kind: agent?.kind ?? null,
          status: agent?.status ?? 'unknown',
          statusLabel: agent?.statusLabel ?? null,
          capabilities: { ...(agent?.capabilities ?? {}) },
          strengths: agent?.strengths ?? null,
          weaknesses: agent?.weaknesses ?? null,
          missing: !agent,
        }
      : null;
    return {
      slotId: slot.slotId,
      roleId: slot.roleId,
      roleName: roleSnap.name,
      title: slot.title ?? null,
      isCaptain: Boolean(slot.isCaptain),
      memberId: slot.memberId ?? null,
      role: roleSnap,
      member: memberSnap,
    };
  });
  const captainSlot = slots.find((s) => s.isCaptain) ?? null;
  const permissionsByRole = {};
  for (const s of slots) if (!permissionsByRole[s.roleId]) permissionsByRole[s.roleId] = clone(s.role.permissions ?? {});
  const metaIn = metadata && typeof metadata === 'object' ? metadata : {};
  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    snapshotId: `fmt-${Date.now().toString(36)}${randomUUID().slice(0, 4)}`,
    metadata: {
      source: String(metaIn.source ?? 'team').trim().slice(0, 40) || 'team',
      teamStatus: team?.status ?? null,
      teamOrigin: team?.origin === 'smart' ? 'smart' : 'manual',
      createdBy: String(metaIn.createdBy ?? 'panel').trim().slice(0, 80) || 'panel',
    },
    formationId: team?.id ?? null,
    formationName: team?.name ?? null,
    formationVersion: team?.version ?? null,
    revision,
    label: String(label ?? '').trim().slice(0, 80) || null,
    reason: String(reason ?? 'created').slice(0, 80),
    previousSnapshotId: previous?.snapshotId ?? null,
    createdAt: new Date().toISOString(),
    captainSlotId: captainSlot?.slotId ?? null,
    slots,
    permissions: { byRole: permissionsByRole, allowMultiPosition: Boolean(team?.rules?.allowMultiPosition) },
    collaborationRules: clone(team?.rules ?? { allowMultiPosition: false }),
  };
}

/** 创建（或生成新修订版）任务快照并落盘；返回 { snapshot, revision, history } */
export function createFormationSnapshot({ sessionsRoot, sessionId, team, roles, agents, label = '', reason = 'created', metadata = {} }) {
  const dir = sessionDirOf(sessionsRoot, sessionId);
  const file = join(dir, 'formation.json');
  const historyFile = join(dir, 'formation-history.json');
  const existing = readJson(file, null);
  const history = readJson(historyFile, []);
  const list = Array.isArray(history) ? history : [];
  const revision = existing ? (Number(existing.revision) || 1) + 1 : 1;
  if (existing) {
    list.push({
      at: new Date().toISOString(),
      action: 'superseded',
      revision: existing.revision ?? 1,
      snapshotId: existing.snapshotId ?? null,
      formationId: existing.formationId ?? null,
      formationVersion: existing.formationVersion ?? null,
      reason: String(reason ?? 'created').slice(0, 80),
      snapshot: existing,
    });
  }
  const snapshot = buildFormationSnapshot({ team, roles, agents, label, reason, revision, previous: existing, metadata });
  writeJsonAtomic(file, snapshot);
  list.push({ at: snapshot.createdAt, action: 'created', revision, snapshotId: snapshot.snapshotId, schemaVersion: snapshot.schemaVersion, formationId: snapshot.formationId, formationVersion: snapshot.formationVersion, label: snapshot.label, reason: snapshot.reason });
  while (list.length > MAX_HISTORY) list.shift();
  writeJsonAtomic(historyFile, list);
  return { snapshot, revision, history: list };
}

export function readFormationSnapshot(sessionsRoot, sessionId) {
  const dir = sessionDirOf(sessionsRoot, sessionId);
  return readJson(join(dir, 'formation.json'), null);
}

export function readFormationHistory(sessionsRoot, sessionId) {
  const dir = sessionDirOf(sessionsRoot, sessionId);
  const raw = readJson(join(dir, 'formation-history.json'), []);
  return Array.isArray(raw) ? raw : [];
}

/** 编队记录页用：列出所有已有快照的会话（新→旧） */
export function listFormationSnapshots(sessionsRoot, limit = 60) {
  const root = resolve(sessionsRoot);
  if (!existsSync(root)) return [];
  const out = [];
  for (const name of readdirSync(root)) {
    if (!SESSION_ID_PATTERN.test(name)) continue;
    const snap = readJson(join(root, name, 'formation.json'), null);
    if (snap && snap.snapshotId) {
      out.push({
        sessionId: name,
        schemaVersion: snap.schemaVersion ?? 1,
        snapshotId: snap.snapshotId,
        formationId: snap.formationId ?? null,
        formationName: snap.formationName ?? null,
        formationVersion: snap.formationVersion ?? null,
        origin: snap.metadata?.teamOrigin ?? 'manual',
        revision: snap.revision ?? 1,
        label: snap.label ?? null,
        createdAt: snap.createdAt ?? null,
        captainSlotId: snap.captainSlotId ?? null,
        slots: Array.isArray(snap.slots) ? snap.slots.map((s) => ({ slotId: s.slotId, roleId: s.roleId, roleName: s.roleName, memberId: s.memberId, memberName: s.member?.name ?? null, isCaptain: Boolean(s.isCaptain) })) : [],
      });
    }
  }
  out.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  return out.slice(0, Math.max(1, Math.min(Number(limit) || 60, 200)));
}