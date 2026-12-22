/**
 * 房间持久化。
 *
 * 事件日志是唯一事实源，所以落盘只追加、不重写：
 * 一旦历史可被改写，回放就不再可信，审计也就失去意义。
 */
import { mkdirSync, appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class RoomStore {
  constructor(rootDir) {
    this.rootDir = rootDir;
  }

  dirOf(roomId) {
    return join(this.rootDir, roomId);
  }

  /** 建房间：写 meta + 首批事件。已存在就报错，避免覆盖别人的历史。 */
  create(roomId, meta, events) {
    const dir = this.dirOf(roomId);
    if (existsSync(dir)) throw new Error(`房间已存在：${roomId}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    this.append(roomId, events);
    return dir;
  }

  append(roomId, events) {
    if (!events?.length) return;
    const dir = this.dirOf(roomId);
    const lines = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    appendFileSync(join(dir, 'events.jsonl'), lines, 'utf8');
  }

  load(roomId) {
    const dir = this.dirOf(roomId);
    const metaPath = join(dir, 'meta.json');
    const eventsPath = join(dir, 'events.jsonl');
    if (!existsSync(metaPath)) throw new Error(`房间不存在：${roomId}`);
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    const raw = existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8') : '';
    const events = raw.split('\n').filter(Boolean).map((line, i) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`events.jsonl 第 ${i + 1} 行不是合法 JSON`);
      }
    });
    return { meta, events };
  }
}
