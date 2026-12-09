import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BACKLOG_DB_ENV,
  createBacklogReader,
  defaultBacklogDbPath,
  resolveBacklogDbPath,
} from './backlog-source.ts';
import { BACKLOG_TABLE, foldBacklog, renderBacklog } from '../backlog-view.ts';

const tmpDirs: string[] = [];

function tmpDb(name = 'backlog.db'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-backlog-view-'));
  tmpDirs.push(dir);
  return path.join(dir, name);
}

function makeDb(dbPath: string, rows: Array<[string, string, string]>): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE ${BACKLOG_TABLE} (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  const insert = db.prepare(
    `INSERT INTO ${BACKLOG_TABLE} (id, title, status, note, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)`,
  );
  let i = 0;
  for (const [id, title, status] of rows) {
    const ts = `2026-11-16T00:0${i}:00.000Z`;
    insert.run(id, title, status, ts, ts);
    i += 1;
  }
  db.close();
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('库路径', () => {
  it('默认落在 ~/.dsh/backlog/backlog.db', () => {
    expect(defaultBacklogDbPath('/home/user')).toBe('/home/user/.dsh/backlog/backlog.db');
  });

  it('DSH_BACKLOG_DB 优先，空白不算', () => {
    expect(resolveBacklogDbPath({ [BACKLOG_DB_ENV]: '/tmp/x.db' }, '/home/user')).toBe('/tmp/x.db');
    expect(resolveBacklogDbPath({ [BACKLOG_DB_ENV]: '  ' }, '/home/user')).toBe(
      '/home/user/.dsh/backlog/backlog.db',
    );
  });
});

describe('createBacklogReader', () => {
  it('库文件不在报 missing，且不顺手建库', () => {
    const dbPath = tmpDb();
    const warn = vi.fn();
    const read = createBacklogReader(dbPath, { warn } as never);
    expect(read()).toEqual({ ok: false, reason: 'missing' });
    expect(fs.existsSync(dbPath)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    // 只报一次，别每读一次刷一行日志
    read();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('空库（表在、没行）报 ok + 空数组', () => {
    const dbPath = tmpDb();
    makeDb(dbPath, []);
    expect(createBacklogReader(dbPath)()).toEqual({ ok: true, rows: [] });
  });

  it('三条工单按创建时间升序读出，渲染只列未完成的两条', () => {
    const dbPath = tmpDb();
    makeDb(dbPath, [
      ['bl-a', '换 key', '待办'],
      ['bl-b', '拆仓库', '调研中'],
      ['bl-c', '写测试', '已完成'],
    ]);
    const result = createBacklogReader(dbPath)();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const items = foldBacklog(result.rows);
    expect(items.map((i) => i.id)).toEqual(['bl-a', 'bl-b', 'bl-c']);
    const out = renderBacklog(items);
    expect(out.split('\n')[0]).toBe('🗂 工单池 2 条');
    expect(out).toContain('[待办] 换 key（bl-a）');
    expect(out).toContain('[调研中] 拆仓库（bl-b）');
    // 已完成不上屏，只留一句数字
    expect(out).not.toContain('[已完成]');
    expect(out).toContain('另有 1 条已完成');
  });

  it('只读打开：读完库文件没被改，写不进去', () => {
    const dbPath = tmpDb();
    makeDb(dbPath, [['bl-a', '换 key', '待办']]);
    const before = fs.statSync(dbPath).mtimeMs;
    const read = createBacklogReader(dbPath);
    expect(read().ok).toBe(true);
    expect(fs.statSync(dbPath).mtimeMs).toBe(before);
  });

  it('表没建报 unreadable，不冒充空库', () => {
    const dbPath = tmpDb();
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE other (id TEXT)');
    db.close();
    expect(createBacklogReader(dbPath)()).toEqual({ ok: false, reason: 'unreadable' });
  });
});
