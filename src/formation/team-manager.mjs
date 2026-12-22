/**
 * V2 阶段 2：TeamManager —— 长期模板与草稿的存储（config/teams.json）
 *
 * 结构：{ version:1, teams:[{ id, name, description, status:'draft'|'template', version, slots, rules, history, createdAt, updatedAt }] }
 *  - 每次保存 version+1，并把上一版快照压进 history（最多 30 条）→ 「历史版本」可追溯；
 *  - 复制编队 = 新 id、version 1、status draft；
 *  - 更换队长 = 只保留指定槽 isCaptain:true；
 *  - 人物与职位只存 ID（memberId / roleId），不复制能力/职责文本；快照阶段再固化成副本，模板改动不影响历史任务。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { TEAM_STATUS } from './formation-validator.mjs';

export const HISTORY_LIMIT = 30;
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,39}$/;

export class TeamError extends Error {
  constructor(message, { status = 400, field = null, code = null } = {}) {
    super(message);
    this.name = 'TeamError';
    this.status = status;
    this.field = field;
    this.code = code;
  }
}

const clone = (v) => JSON.parse(JSON.stringify(v));
const clampText = (v, max) => String(v ?? '').trim().slice(0, max);

function genTeamId() {
  return `team-${Date.now().toString(36)}${randomUUID().slice(0, 4)}`;
}

function normalizeSlot(raw, idx, used) {
  const roleId = clampText(raw?.roleId, 60);
  if (!roleId) throw new TeamError(`第 ${idx + 1} 个职位槽缺少职位（roleId）`, { field: 'slots' });
  let slotId = clampText(raw?.slotId, 60);
  if (!slotId) {
    slotId = `slot-${roleId}-${idx + 1}`;
  }
  let n = 1;
  while (used.has(slotId)) slotId = `${slotId}-${++n}`;
  used.add(slotId);
  const memberId = raw?.memberId ? clampText(raw.memberId, 80) : null;
  const out = {
    slotId,
    roleId,
    memberId,
    isCaptain: Boolean(raw?.isCaptain),
    title: clampText(raw?.title, 60) || null,
  };
  if (raw?.roleOverrides && typeof raw.roleOverrides === 'object') {
    const ov = {};
    for (const k of ['responsibilities', 'whenToUse', 'whenNotToUse']) {
      const v = clampText(raw.roleOverrides[k], 800);
      if (v) ov[k] = v;
    }
    if (Object.keys(ov).length) out.roleOverrides = ov;
  }
  return out;
}

export function normalizeTeam(input = {}, prev = null) {
  let id = clampText(input.id ?? prev?.id ?? '', 40).toLowerCase();
  if (!id) id = genTeamId();
  if (!ID_PATTERN.test(id)) throw new TeamError('编队 id 只能用小写字母/数字/-/_，2–40 位', { field: 'id' });
  const name = clampText(input.name ?? prev?.name ?? '', 60);
  if (!name) throw new TeamError('编队名称必填', { field: 'name' });
  if (!Array.isArray(input.slots)) throw new TeamError('slots 必须是数组', { field: 'slots' });
  const used = new Set();
  const slots = input.slots.map((s, i) => normalizeSlot(s, i, used));
  // 队长唯一：多个 isCaptain 只保留第一个，由校验层给出错误（不在此吞掉）
  const status = input.status === TEAM_STATUS.TEMPLATE ? TEAM_STATUS.TEMPLATE : TEAM_STATUS.DRAFT;
  // P3-07：记录草稿来源（手动 / 智能推荐填入），只是可选元数据，不影响同一 Team 数据模型与存储
  const origin = input.origin === 'smart' ? 'smart' : input.origin === 'manual' ? 'manual' : (prev?.origin === 'smart' ? 'smart' : 'manual');
  const rules = {
    allowMultiPosition: Boolean(input.rules?.allowMultiPosition),
  };
  return {
    id,
    name,
    description: clampText(input.description ?? prev?.description ?? '', 400),
    status,
    origin,
    version: prev ? (prev.version ?? 1) + 1 : 1,
    slots,
    rules,
    history: prev ? clone(prev.history ?? []) : [],
    createdAt: prev?.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export class TeamManager {
  constructor(path) {
    this.path = path;
    this.teams = [];
    this.#load();
  }

  #load() {
    try {
      if (!existsSync(this.path)) return;
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      if (Array.isArray(raw?.teams)) this.teams = raw.teams.filter((t) => t && typeof t.id === 'string');
    } catch {
      this.teams = [];
    }
  }

  #persist() {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, teams: this.teams }, null, 2), 'utf8');
    renameSync(tmp, this.path);
  }

  list() {
    return clone(this.teams);
  }

  get(id) {
    return clone(this.teams.find((t) => t.id === id) ?? null);
  }

  /**
   * 新建或更新编队。校验由调用方（validateTeam）先行/后行决定是否接受；
   * 这里只保证结构规范、版本递增与历史留档。
   */
  upsert(input = {}) {
    const id = clampText(input.id ?? '', 40).toLowerCase();
    const idx = id ? this.teams.findIndex((t) => t.id === id) : -1;
    const prev = idx >= 0 ? this.teams[idx] : null;
    const team = normalizeTeam(input, prev);
    if (prev) {
      // 留档上一版，历史最多 HISTORY_LIMIT 条
      team.history.push({
        version: prev.version ?? 1,
        savedAt: prev.updatedAt ?? null,
        name: prev.name,
        description: prev.description ?? '',
        status: prev.status,
        slots: clone(prev.slots ?? []),
        rules: clone(prev.rules ?? { allowMultiPosition: false }),
      });
      if (team.history.length > HISTORY_LIMIT) team.history = team.history.slice(-HISTORY_LIMIT);
      this.teams[idx] = team;
    } else {
      if (this.teams.some((t) => t.id === team.id)) throw new TeamError(`编队 id 已存在：${team.id}`, { field: 'id', status: 409 });
      this.teams.push(team);
    }
    this.#persist();
    return clone(team);
  }

  cloneTeam(srcId, { name } = {}) {
    const src = this.teams.find((t) => t.id === srcId);
    if (!src) throw new TeamError(`编队不存在：${srcId ?? '(空)'}`, { field: 'srcId', status: 404 });
    let id = genTeamId();
    while (this.teams.some((t) => t.id === id)) id = genTeamId();
    const copy = normalizeTeam({
      id,
      name: clampText(name, 60) || `${src.name}（副本）`,
      description: src.description ?? '',
      status: TEAM_STATUS.DRAFT,
      origin: src.origin === 'smart' ? 'smart' : 'manual',
      slots: clone(src.slots ?? []),
      rules: clone(src.rules ?? {}),
    }, null);
    this.teams.push(copy);
    this.#persist();
    return clone(copy);
  }

  setCaptain(teamId, slotId) {
    const idx = this.teams.findIndex((t) => t.id === teamId);
    if (idx < 0) throw new TeamError(`编队不存在：${teamId ?? '(空)'}`, { field: 'teamId', status: 404 });
    const prev = this.teams[idx];
    if (!prev.slots.some((s) => s.slotId === slotId)) throw new TeamError(`职位槽不存在：${slotId ?? '(空)'}`, { field: 'slotId', status: 404 });
    const next = normalizeTeam({
      ...prev,
      status: prev.status,
      slots: prev.slots.map((s) => ({ ...s, isCaptain: s.slotId === slotId })),
    }, prev);
    next.history.push({
      version: prev.version ?? 1,
      savedAt: prev.updatedAt ?? null,
      name: prev.name,
      description: prev.description ?? '',
      status: prev.status,
      slots: clone(prev.slots ?? []),
      rules: clone(prev.rules ?? { allowMultiPosition: false }),
      reason: 'captain-changed',
    });
    if (next.history.length > HISTORY_LIMIT) next.history = next.history.slice(-HISTORY_LIMIT);
    this.teams[idx] = next;
    this.#persist();
    return clone(next);
  }

  /** 直接写入一份已规范化的编队（供「先校验、通过才落盘」的调用方使用，不再 bump 版本） */
  put(team) {
    const idx = this.teams.findIndex((t) => t.id === team.id);
    if (idx >= 0) this.teams[idx] = clone(team); else this.teams.push(clone(team));
    this.#persist();
    return clone(team);
  }

  remove(id) {
    const before = this.teams.length;
    this.teams = this.teams.filter((t) => t.id !== id);
    if (this.teams.length === before) return false;
    this.#persist();
    return true;
  }
}