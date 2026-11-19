/**
 * 工单读数来源：只读打开 dsh-backlog 的 sqlite，拿 backlog 表的行。
 *
 * 和 reminders-source.ts 同一个角色：dsh-backlog 只把工单落在自己的库文件里，
 * 没有进程内出口，所以这里只读打开那个文件，读完就关。
 *
 * 三条硬规矩（照 reminders-source 抄）：
 *   - 不建表、不写、不迁移：PRAGMA query_only 打开后立刻置上；库文件不在就直接
 *     报 missing，绝不让 sqlite 顺手新建一个空库；
 *   - 不缓存：每次调用现开现读现关，dsh-backlog 刚写完的行下一次就看得见；
 *   - 不兜底：读不出来报 unreadable，由 /backlog 说「读不出来」，
 *     不许拿空数组冒充「工单池是空的」。
 *
 * dsh-backlog 的库表结构归它自己（src/store.ts 的 SCHEMA），这里只认列名。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BACKLOG_TABLE,
  type BacklogReadResult,
  type BacklogReader,
  type BacklogRow,
} from '../backlog-view.ts';
import type { Logger } from '../types.ts';

/** 库路径的环境变量覆盖（优先级最高） */
export const BACKLOG_DB_ENV = 'DSH_BACKLOG_DB';

/** 默认库：`~/.dsh/backlog/backlog.db`，和 dsh-backlog 插件的落点一致 */
export function defaultBacklogDbPath(home: string = os.homedir()): string {
  return path.join(home, '.dsh', 'backlog', 'backlog.db');
}

/** 只读查询：列名对齐 dsh-backlog 的建表语句，只取渲染要用的字段 */
const SELECT_ALL = `SELECT id, title, status, note, created_at, updated_at
  FROM ${BACKLOG_TABLE}
  ORDER BY created_at ASC, id ASC`;

/** 库路径：环境变量优先，其次默认位置 */
export function resolveBacklogDbPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const override = String(env[BACKLOG_DB_ENV] ?? '').trim();
  return override || defaultBacklogDbPath(home);
}

/**
 * 造一条惰性读工单函数。
 *
 * 库文件不在 → { ok:false, reason:'missing' }（命令层说「工单库还没建」）；
 * 表没建 / 打开失败 / 查询抛错 → { ok:false, reason:'unreadable' }。
 * 日志只报一次，别让每条 /backlog 都刷一行。
 */
export function createBacklogReader(
  dbPath: string = resolveBacklogDbPath(),
  logger?: Logger,
): BacklogReader {
  let warnedMissing = false;
  let warnedFailed = false;
  const warnOnce = (missing: boolean, message: string): void => {
    if (missing) {
      if (warnedMissing) return;
      warnedMissing = true;
    } else {
      if (warnedFailed) return;
      warnedFailed = true;
    }
    logger?.warn?.(`im-qqbot: ${message}`);
  };

  return (): BacklogReadResult => {
    if (!fs.existsSync(dbPath)) {
      warnOnce(true, `工单库不在：${dbPath}（/backlog 读不出来）`);
      return { ok: false, reason: 'missing' };
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath);
      // 只读语义交给 sqlite 自己兜：查询之外的语句一律报错
      db.exec('PRAGMA query_only = ON');
      db.exec('PRAGMA busy_timeout = 5000');
      const rows = db.prepare(SELECT_ALL).all() as unknown as BacklogRow[];
      return Array.isArray(rows) ? { ok: true, rows } : { ok: false, reason: 'unreadable' };
    } catch (error) {
      warnOnce(false, `读工单库 ${dbPath} 失败：${String((error as Error)?.message ?? error)}`);
      return { ok: false, reason: 'unreadable' };
    } finally {
      try {
        db?.close();
      } catch {
        /* 关不掉就算了，下次新开 */
      }
    }
  };
}
